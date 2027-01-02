import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { makeFakeStatsDo } from './helpers/fake-cache-do.mjs';

// 安全加固回归（审计 H2/M1/M2/M4/M3 + L6，契约 v6 §6）：
// readJson 64KB 上限 → 413、hitRateLimit 计数/超限/无 KV fail-open、/api/visit 同源校验与限流、
// /api/img 与 /api/proxy 逐跳白名单、管理员登录失败锁定、/api/admin/session 不泄露 configured。

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'security-hardening-test-'));

let httpLib;
let rateLib;
let visitRoute;
let proxyLib;
let proxyRoute;
let adminRoute;
let signLib;
let storeLib;

const PROXY_SECRET = 'test-proxy-secret-for-hmac';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const VISITOR_ID = '11111111-2222-3333-4444-555555555555';

const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function makeKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value, options) { store.set(key, String(value)); if (options) store.set('__opts:' + key, JSON.stringify(options)); },
    async delete(key) { store.delete(key); },
  };
}

function makeEnv(overrides = {}) {
  return {
    PROXY_SECRET,
    KV: makeKv(),
    STATS: { idFromName: () => ({}), get: () => ({ fetch: async () => new Response('{"ok":true}') }) },
    ...overrides,
  };
}

function makeCtx() {
  const tasks = [];
  return { tasks, waitUntil(promise) { tasks.push(promise); } };
}

function jsonResponse(payload, headers = {}, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

async function withStubFetch(handler, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input && input.url ? input.url : input);
    const headers = new Headers((init && init.headers) || undefined);
    const call = { url, method: (init && init.method) || 'GET', headers, init };
    calls.push(call);
    return handler(call, calls);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

before(async () => {
  const esbuild = await import(path.join(root, 'node_modules/esbuild/lib/main.js'));
  const entries = {
    'http': 'src/lib/http.ts',
    'ratelimit': 'src/lib/ratelimit.ts',
    'visit-route': 'src/routes/visit.ts',
    'proxy-lib': 'src/lib/proxy.ts',
    'proxy-route': 'src/routes/proxy.ts',
    'admin-route': 'src/routes/admin.ts',
    'sign': 'src/lib/sign.ts',
    'store': 'src/store.ts',
  };
  await Promise.all(Object.entries(entries).map(([name, entry]) =>
    esbuild.build({
      entryPoints: [path.join(root, entry)],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'esm',
      packages: 'bundle',
      outfile: path.join(tmp, name + '.mjs'),
      logLevel: 'silent',
    }),
  ));
  const load = (name) => import(pathToFileURL(path.join(tmp, name + '.mjs')).href);
  httpLib = await load('http');
  rateLib = await load('ratelimit');
  visitRoute = await load('visit-route');
  proxyLib = await load('proxy-lib');
  proxyRoute = await load('proxy-route');
  adminRoute = await load('admin-route');
  signLib = await load('sign');
  storeLib = await load('store');
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});


// ===== 1. readJson 64KB 上限（审计 M4） ===== //

test('readJson：content-length 超 64KB 直接 413 payload_too_large（不读请求体）', async () => {
  const huge = 'x'.repeat(70 * 1024);
  const request = new Request('https://site.example/api/visit', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(huge.length) },
    body: JSON.stringify({ id: VISITOR_ID }),
  });
  await assert.rejects(httpLib.readJson(request), (err) => {
    assert.equal(err.status, 413);
    assert.equal(err.code, 'payload_too_large');
    assert.match(err.message, /请求体过大/);
    return true;
  });
});

test('readJson：没有 content-length 也按实际读取字节截断 → 413（流式大包）', async () => {
  const chunk = new Uint8Array(40 * 1024).fill(0x61); // 40KB 的 'a'
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(chunk); controller.enqueue(chunk); controller.close(); },
  });
  const request = new Request('https://site.example/api/visit', { method: 'POST', body: stream, duplex: 'half' });
  assert.equal(request.headers.get('content-length'), null, '该用例必须走无 content-length 的计数截断分支');
  await assert.rejects(httpLib.readJson(request), (err) => {
    assert.equal(err.status, 413);
    assert.equal(err.code, 'payload_too_large');
    return true;
  });
});

test('readJson：小于 64KB 的 JSON 正常解析；空体返回 {}；坏 JSON → 400 bad_json', async () => {
  const ok = new Request('https://site.example/api/x', { method: 'POST', body: JSON.stringify({ a: 1 }) });
  assert.deepEqual(await httpLib.readJson(ok), { a: 1 });
  const empty = new Request('https://site.example/api/x', { method: 'POST', body: '' });
  assert.deepEqual(await httpLib.readJson(empty), {});
  const bad = new Request('https://site.example/api/x', { method: 'POST', body: '{oops' });
  await assert.rejects(httpLib.readJson(bad), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.code, 'bad_json');
    return true;
  });
  assert.equal(httpLib.JSON_BODY_MAX_BYTES, 64 * 1024);
});

test('readTextPrefix：只读前 2KB 并截断（不抛错），供 captureTaskInput 采样', async () => {
  const body = 'y'.repeat(5000);
  const request = new Request('https://site.example/api/x', { method: 'POST', body });
  const prefix = await httpLib.readTextPrefix(request);
  assert.equal(prefix.length, httpLib.CAPTURE_INPUT_MAX_BYTES);
  assert.equal(httpLib.CAPTURE_INPUT_MAX_BYTES, 2048);
  const small = new Request('https://site.example/api/x', { method: 'POST', body: 'short' });
  assert.equal(await httpLib.readTextPrefix(small), 'short');
});

test('isCrossSiteTelemetryRequest：跨站 / 异源 / 非法 Origin 一律判为跨站，同源与缺 Origin 放行', () => {
  const url = new URL('https://site.example/api/visit');
  const make = (headers) => new Request('https://site.example/api/visit', { method: 'POST', headers });
  assert.equal(httpLib.isCrossSiteTelemetryRequest(make({ origin: 'https://site.example' }), url), false);
  assert.equal(httpLib.isCrossSiteTelemetryRequest(make({}), url), false);
  assert.equal(httpLib.isCrossSiteTelemetryRequest(make({ 'sec-fetch-site': 'same-origin' }), url), false);
  assert.equal(httpLib.isCrossSiteTelemetryRequest(make({ 'sec-fetch-site': 'cross-site' }), url), true);
  assert.equal(httpLib.isCrossSiteTelemetryRequest(make({ origin: 'https://evil.example' }), url), true);
  assert.equal(httpLib.isCrossSiteTelemetryRequest(make({ origin: 'not a url' }), url), true);
  // 协议不同但 host 相同：Cloudflare/本地 http↔https 差异的兜底比较
  assert.equal(httpLib.isCrossSiteTelemetryRequest(make({ origin: 'http://site.example' }), url), false);
});


// ===== 2. hitRateLimit / clientIpHash ===== //

test('hitRateLimit：固定窗口计数，第 N+1 次拒绝并给出 retryAfter', async () => {
  const env = makeEnv();
  const first = await rateLib.hitRateLimit(env, 'unit-bucket', 3, 60);
  assert.deepEqual({ ok: first.ok, remaining: first.remaining, retryAfter: first.retryAfter }, { ok: true, remaining: 2, retryAfter: 0 });
  assert.equal((await rateLib.hitRateLimit(env, 'unit-bucket', 3, 60)).remaining, 1);
  assert.equal((await rateLib.hitRateLimit(env, 'unit-bucket', 3, 60)).remaining, 0);
  const blocked = await rateLib.hitRateLimit(env, 'unit-bucket', 3, 60);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.remaining, 0);
  assert.ok(blocked.retryAfter >= 1 && blocked.retryAfter <= 60, 'retryAfter 应在 1..60 秒之间: ' + blocked.retryAfter);
  // KV 键空间 rl:<bucket>:<windowStart>，并写了 TTL（窗口结束自然过期）
  const key = [...env.KV.store.keys()].find((item) => item.startsWith('rl:unit-bucket:'));
  assert.ok(key, '必须写 rl:<bucket>:<windowStart> 计数键');
  assert.equal(env.KV.store.get(key), '3', '被拒绝的请求不再自增（保持窗口上限）');
  const ttl = JSON.parse(env.KV.store.get('__opts:' + key));
  assert.ok(ttl.expirationTtl >= 60, 'expirationTtl 至少 60s');
  // 不同 bucket 互不影响
  assert.equal((await rateLib.hitRateLimit(env, 'other-bucket', 3, 60)).ok, true);
});

test('store：KV 写额度用尽（KV.put 抛错）时，后台保存设置 / 账号仍然成功（写 Durable Object）', async () => {
  const stats = makeFakeStatsDo();
  const brokenKv = {
    async get() { return null; },
    async put() { throw new Error('KV put() limit exceeded for the day'); },
    async delete() { throw new Error('KV delete() limit exceeded for the day'); },
  };
  const env = { PROXY_SECRET, KV: brokenKv, STATS: stats };
  // 1) 设置：KV 写失败不影响保存，且能读回
  const saved = await storeLib.saveSettings(env, { site: { title: '额度用尽也能保存' } });
  assert.equal(saved.site.title, '额度用尽也能保存');
  const readBack = await storeLib.getSettings(env);
  assert.equal(readBack.site.title, '额度用尽也能保存', '保存后应从 DO 读回最新设置');
  // 2) 账号 Cookie：同样走 DO，KV 写失败不影响
  const meta = await storeLib.upsertAccount(env, 'bilibili', 'SESSDATA=abc; bili_jct=1', { mid: 12345, name: '我的账号' }, '我的账号');
  assert.ok(meta && meta.id, '保存账号应成功并生成 id');
  const cookie = await storeLib.getAccountCookie(env, 'bilibili', meta.id);
  assert.ok(cookie.includes('SESSDATA=abc'), 'Cookie 应能从 DO 读回: ' + cookie);
  const accounts = await storeLib.listAccounts(env, 'bilibili');
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].isDefault, true, '首个账号自动成为默认账号');
  // 3) DO 与 KV 都不可用时才抛错（不静默丢数据）
  const nothing = { KV: brokenKv, STATS: { idFromName: () => 'cache', get: () => ({ async fetch() { return new Response('{"ok":false}', { status: 500 }); } }) } };
  await assert.rejects(storeLib.saveSettings(nothing, { site: { title: 'x' } }), /保存失败/);
});

test('hitRateLimit：计数走 Durable Object（不再写 KV，避免打满 KV 每日 1000 次写额度）', async () => {
  const stats = makeFakeStatsDo();
  const env = makeEnv({ STATS: stats });
  assert.equal((await rateLib.hitRateLimit(env, 'do-bucket', 2, 60)).remaining, 1);
  assert.equal((await rateLib.hitRateLimit(env, 'do-bucket', 2, 60)).remaining, 0);
  const blocked = await rateLib.hitRateLimit(env, 'do-bucket', 2, 60);
  assert.equal(blocked.ok, false, '第 3 次必须被限流');
  const keys = [...stats.store.keys()].filter((key) => key.startsWith('rl:do-bucket:'));
  assert.equal(keys.length, 1, '计数应落在 DO 存储的 rl:<bucket>:<windowStart>');
  assert.equal(stats.store.get(keys[0]), '3');
  const kvKeys = [...env.KV.store.keys()].filter((key) => key.startsWith('rl:'));
  assert.deepEqual(kvKeys, [], '有 DO 时不得再写 KV 限流键（KV 写额度只留给设置/账号）');
});

test('hitRateLimit：没有 KV 绑定或 KV 抛错时 fail-open（绝不因限流设施故障阻断业务）', async () => {
  const noKv = { PROXY_SECRET };
  for (let i = 0; i < 5; i++) {
    const result = await rateLib.hitRateLimit(noKv, 'no-kv', 2, 60);
    assert.equal(result.ok, true);
    assert.equal(result.remaining, 2);
  }
  const brokenKv = { KV: { async get() { throw new Error('KV down'); }, async put() { throw new Error('KV down'); }, async delete() {} } };
  for (let i = 0; i < 3; i++) {
    assert.equal((await rateLib.hitRateLimit(brokenKv, 'broken', 1, 60)).ok, true, 'KV 故障时放行');
  }
});

test('clientIpHash：只用 cf-connecting-ip 的 sha256，不落原始 IP，x-forwarded-for 无法伪造', async () => {
  const request = new Request('https://site.example/api/visit', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.1.1.1' },
  });
  const hash = await rateLib.clientIpHash(request);
  assert.equal(hash, sha256Hex('ip:203.0.113.7'));
  assert.equal(hash.includes('203.0.113.7'), false, 'bucket 里只能是哈希');
  const spoofed = new Request('https://site.example/api/visit', { method: 'POST', headers: { 'x-forwarded-for': '9.9.9.9' } });
  assert.equal(await rateLib.clientIpHash(spoofed), sha256Hex('ip:unknown'));
});


// ===== 3. /api/visit 同源校验 + 限流（审计 H2） ===== //

function visitRequest(headers = {}) {
  return new Request('https://site.example/api/visit', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': BROWSER_UA, origin: 'https://site.example', ...headers },
    body: JSON.stringify({ id: VISITOR_ID, event: 'open' }),
  });
}

async function callVisit(request, env) {
  return visitRoute.handleVisitRoutes(request, env, makeCtx(), new URL(request.url));
}

test('/api/visit：跨站 Origin / Sec-Fetch-Site 一律 403 forbidden_origin（不再给伪造 DAU 留口）', async () => {
  const env = makeEnv();
  for (const headers of [
    { origin: 'https://evil.example' },
    { origin: 'null' },
    { 'sec-fetch-site': 'cross-site' },
    { origin: 'https://site.example.evil.com' },
  ]) {
    const res = await callVisit(visitRequest(headers), env);
    assert.equal(res.status, 403, JSON.stringify(headers));
    const body = await res.json();
    assert.equal(body.error.code, 'forbidden_origin');
  }
});

test('/api/visit：同源正常上报 204；方法/参数错误仍是 400/405 原契约', async () => {
  const env = makeEnv();
  const ok = await callVisit(visitRequest(), env);
  assert.equal(ok.status, 204);
  const getRes = await visitRoute.handleVisitRoutes(
    new Request('https://site.example/api/visit'), env, makeCtx(), new URL('https://site.example/api/visit'),
  );
  assert.equal(getRes.status, 405);
  const badId = new Request('https://site.example/api/visit', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': BROWSER_UA, origin: 'https://site.example' },
    body: JSON.stringify({ id: 'short', event: 'open' }),
  });
  assert.equal((await callVisit(badId, env)).status, 400);
  // 非 /api/visit 路径交给其它路由
  assert.equal(await visitRoute.handleVisitRoutes(new Request('https://site.example/api/other'), env, makeCtx(), new URL('https://site.example/api/other')), null);
});

test('/api/visit：同 IP 超过 60 次/分钟 → 429 rate_limited + Retry-After', async () => {
  const env = makeEnv({ KV: makeKv() });
  const batch = 130;
  let firstBlockedAt = 0;
  let allowed = 0;
  for (let i = 1; i <= batch; i += 1) {
    const res = await callVisit(visitRequest({ 'cf-connecting-ip': '203.0.113.9' }), env);
    if (res.status === 204) { allowed += 1; continue; }
    if (res.status === 429) {
      firstBlockedAt = i;
      const body = await res.json();
      assert.equal(body.error.code, 'rate_limited');
      assert.ok(res.headers.get('retry-after'), '必须带 Retry-After');
      break;
    }
    assert.fail('意外的状态码 ' + res.status);
  }
  assert.ok(firstBlockedAt > 0, '必须在某个请求上开始 429');
  assert.ok(firstBlockedAt >= 61, '前 60 次应当放行，第 ' + firstBlockedAt + ' 次才限流');
  assert.equal(allowed, firstBlockedAt - 1);
  assert.ok([...env.KV.store.keys()].some((key) => key.startsWith('rl:visit:')), 'bucket 前缀必须是 visit:<ipHash>');
});

test('/api/visit：bot UA / 管理员访问静默 204，不占限流额度、不写统计', async () => {
  const env = makeEnv();
  const bot = await callVisit(visitRequest({ 'user-agent': 'curl/8.0.1' }), env);
  assert.equal(bot.status, 204);
  const emptyUa = await callVisit(visitRequest({ 'user-agent': '' }), env);
  assert.equal(emptyUa.status, 204);
  assert.equal([...env.KV.store.keys()].some((key) => key.startsWith('rl:visit:')), false, 'bot 不应消耗限流额度');
});


// ===== 4. /api/img 与 /api/proxy 逐跳白名单（审计 M2/M3） ===== //

function imgUrl(target) {
  return 'https://site.example/api/img?url=' + encodeURIComponent(target);
}

async function callImg(target, env) {
  const request = new Request(imgUrl(target), { headers: { 'cf-connecting-ip': '203.0.113.20' } });
  const res = await proxyRoute.handleProxyRoutes(request, env, makeCtx(), new URL(request.url));
  return res;
}

test('/api/img：白名单主机 302 到非白名单主机 → 拒绝（403 host_not_allowed），不跟随', async () => {
  const env = makeEnv();
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://p1.music.126.net/')) {
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/track.jpg' } });
    }
    throw new Error('不得跟随到非白名单主机: ' + call.url);
  }, async (calls) => {
    const res = await callImg('https://p1.music.126.net/abc.jpg', env);
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error.code, 'host_not_allowed');
    assert.equal(calls.length, 1, '只允许打第一跳，绝不能再请求 evil.example');
    assert.equal(res.headers.get('x-content-type-options'), null);
  });
});

test('/api/img：白名单内的重定向仍可跟随（≤3 跳），返回 image/* 才放行', async () => {
  const env = makeEnv();
  let hops = 0;
  await withStubFetch(async (call) => {
    hops += 1;
    if (hops === 1) return new Response(null, { status: 302, headers: { location: 'https://upos-sz-mirror.bilivideo.com/final.jpg' } });
    assert.equal(call.url, 'https://upos-sz-mirror.bilivideo.com/final.jpg');
    return new Response('binary-image', { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }, async (calls) => {
    const res = await callImg('https://p1.music.126.net/abc.jpg', env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(await res.text(), 'binary-image');
    assert.equal(calls.length, 2);
  });
});

test('/api/img：超过 3 跳重定向 → 中止（502 image_failed）；非 image/* 也拒绝', async () => {
  const env = makeEnv();
  await withStubFetch(async () => new Response(null, { status: 302, headers: { location: 'https://upos-sz-mirror.bilivideo.com/loop.jpg' } }), async (calls) => {
    const res = await callImg('https://p1.music.126.net/abc.jpg', env);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, 'image_failed');
    assert.equal(calls.length, proxyLib.PROXY_MAX_REDIRECTS + 1, '最多 1 首跳 + 3 次跟随');
  });
  assert.equal(proxyLib.PROXY_MAX_REDIRECTS, 3);
  const env2 = makeEnv();
  await withStubFetch(async () => new Response('<html>not an image</html>', { status: 200, headers: { 'content-type': 'text/html' } }), async () => {
    const res = await callImg('https://p1.music.126.net/abc.jpg', env2);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, 'image_failed');
  });
});

test('/api/img：非白名单域名首跳就拒绝；每 IP 每分钟 60 次限流 → 429', async () => {
  const env = makeEnv();
  await withStubFetch(async () => new Response('x', { status: 200, headers: { 'content-type': 'image/png' } }), async () => {
    const bad = await callImg('https://evil.example/a.png', env);
    assert.equal(bad.status, 403);
    assert.equal((await bad.json()).error.code, 'host_not_allowed');
  });
  // 用不合法的地址把限流额度先打满（限流在 URL 校验之前，不触发任何上游请求）
  const limitedEnv = makeEnv();
  await withStubFetch(async (call) => { throw new Error('限流场景不应发起上游请求: ' + call.url); }, async () => {
    let blockedAt = 0;
    for (let i = 1; i <= 70; i += 1) {
      const res = await callImg('https://evil.example/a.png', limitedEnv);
      if (res.status === 429) { blockedAt = i; break; }
      assert.equal(res.status, 403, '前 60 次应当走到域名白名单校验（403）');
    }
    assert.ok(blockedAt >= 61, '第 ' + blockedAt + ' 次才限流（IMAGE_RATE_LIMIT=60）');
    assert.ok([...limitedEnv.KV.store.keys()].some((key) => key.startsWith('rl:img:')));
  });
});

test('/api/proxy：上游 302 到非白名单主机 → 502 且只在白名单主机上取过内容', async () => {
  const env = makeEnv();
  const signed = await signLib.signProxyUrl(env, {
    url: 'https://upos-sz-mirror.bilivideo.com/upgcxcode/1.m4s',
    service: 'bilibili', kind: 'video', filename: 'a.m4s', download: true,
  });
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://upos-sz-mirror.bilivideo.com/')) {
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal.m4s' } });
    }
    throw new Error('不得跟随到非白名单主机: ' + call.url);
  }, async (calls) => {
    const request = new Request('https://site.example' + signed);
    const res = await proxyRoute.handleProxyRoutes(request, env, makeCtx(), new URL(request.url));
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, 'upstream_error');
    assert.match(body.error.message, /不在允许列表/);
    assert.equal(res.headers.get('x-upstream-host'), 'evil.example');
    assert.equal(calls.length, 1);
  });
});

test('isAllowedProxyHost：网易云白名单收窄到 music.126.net / music.163.com / interface3.music.163.com', () => {
  assert.equal(proxyLib.isAllowedProxyHost('m801.music.126.net', 'netease'), true);
  assert.equal(proxyLib.isAllowedProxyHost('music.163.com', 'netease'), true);
  assert.equal(proxyLib.isAllowedProxyHost('interface3.music.163.com', 'netease'), true);
  // 整域 163.com / 126.net 已收窄，任意子域不能再当开放代理入口
  assert.equal(proxyLib.isAllowedProxyHost('evil.163.com', 'netease'), false);
  assert.equal(proxyLib.isAllowedProxyHost('evil.126.net', 'netease'), false);
  // music.163.com 的后缀匹配同样覆盖 interface.music.163.com（eapi 走 interface3，Web 走 interface）
  assert.equal(proxyLib.isAllowedProxyHost('interface.music.163.com', 'netease'), true);
  // B 站服务仍按原白名单放行（不受收窄影响）
  assert.equal(proxyLib.isAllowedProxyHost('upos-sz-mirror.bilivideo.com', 'bilibili'), true);
  assert.equal(proxyLib.isAllowedProxyHost('evil.bilivideo.com.evil.com', 'bilibili'), false);
  assert.equal(proxyLib.isAllowedProxyHost('music.163.com', 'bilibili'), false, '平台白名单互不串用');
  // /api/img 的图片白名单保持原样（含 126.net 整域）
  assert.equal(proxyLib.isAllowedImageHost('p3.music.126.net'), true);
  assert.equal(proxyLib.isAllowedImageHost('i0.hdslb.com'), true);
  assert.equal(proxyLib.isAllowedImageHost('evil.example'), false);
});


// ===== 5. 管理员登录失败锁定（审计 M1）+ /api/admin/session 脱敏（L6） ===== //

function loginEnv(overrides = {}) {
  return makeEnv({
    ADMIN_PASSWORD: 'test-admin-pw',
    SESSION_SECRET: 'test-session-secret',
    KV: makeKv(),
    ...overrides,
  });
}

async function callAdmin(env, pathAndQuery, init = {}) {
  const url = new URL('https://site.example' + pathAndQuery);
  const request = new Request(url.toString(), init);
  return adminRoute.handleAdminRoutes(request, env, makeCtx(), url);
}

async function attemptLogin(env, password, ip = '203.0.113.50') {
  return callAdmin(env, '/api/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ password }),
  });
}

test('登录失败按 IP 计数（KV login:fail:<ipHash>），连续 10 次失败后第 11 次直接 429 too_many_attempts', async () => {
  const env = loginEnv();
  // v6 统一使用 lib/ratelimit 的 clientIpHash：sha256('ip:' + cf-connecting-ip)
  const failKey = 'login:fail:' + sha256Hex('ip:203.0.113.50');
  // 真实连续失败 10 次：每次 401 bad_password + 计数自增（每次还有 400ms 的人工延迟）
  for (let i = 1; i <= 10; i += 1) {
    const res = await attemptLogin(env, 'wrong-password');
    assert.equal(res.status, 401, '第 ' + i + ' 次失败应当是 401');
    assert.equal((await res.json()).error.code, 'bad_password');
    const record = JSON.parse(env.KV.store.get(failKey));
    assert.equal(record.count, i);
    assert.ok(record.firstAt > 0);
  }
  // 第 11 次：即使密码正确也必须 429，且不再校验密码
  const blocked = await attemptLogin(env, 'test-admin-pw');
  assert.equal(blocked.status, 429, '锁定期内即便密码正确也必须拒绝');
  const body = await blocked.json();
  assert.equal(body.error.code, 'too_many_attempts');
  assert.ok(blocked.headers.get('retry-after'), '必须带 Retry-After');
  // 换一个 IP 不受影响
  const other = await attemptLogin(env, 'wrong-password', '203.0.113.51');
  assert.equal(other.status, 401);
});

test('登录成功清零失败计数并下发会话 Cookie；窗口过期后旧计数不再拦截', async () => {
  const env = loginEnv();
  // v6 统一使用 lib/ratelimit 的 clientIpHash：sha256('ip:' + cf-connecting-ip)
  const failKey = 'login:fail:' + sha256Hex('ip:203.0.113.50');
  await attemptLogin(env, 'wrong-password');
  assert.ok(env.KV.store.has(failKey));
  const ok = await attemptLogin(env, 'test-admin-pw');
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie') || '';
  assert.ok(cookie.startsWith('bs_admin='), '必须下发 bs_admin 会话 Cookie: ' + cookie);
  assert.match(cookie, /HttpOnly/);
  assert.equal(env.KV.store.has(failKey), false, '登录成功必须清零失败计数');
  // 过期的失败记录（firstAt 早于 15 分钟窗口）不拦人
  env.KV.store.set(failKey, JSON.stringify({ count: 10, firstAt: Date.now() - 16 * 60 * 1000 }));
  assert.equal((await attemptLogin(env, 'test-admin-pw')).status, 200);
});

test('/api/admin/session：未认证只回 { authenticated:false }，不泄露 configured（审计 L6）', async () => {
  const env = loginEnv();
  const res = await callAdmin(env, '/api/admin/session');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { ok: true, data: { authenticated: false } });
  assert.equal('configured' in body.data, false);
  // 未配置管理员密码时同样不暴露 configured
  const bare = await callAdmin(makeEnv(), '/api/admin/session');
  assert.deepEqual(await bare.json(), { ok: true, data: { authenticated: false } });
});
