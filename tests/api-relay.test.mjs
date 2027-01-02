import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { makeFakeStatsDo } from './helpers/fake-cache-do.mjs';

// API 代理节点链（v6 契约 §2/§3）：节点解析 / apiFetch 顺序切换 / 412 不落 direct / infra 兜底 /
// x-api-node / 熔断 KV / 缓存 KV key / POST v2 签名；另迁移原 tests/bili-home.test.mjs 里仍有价值的断言
// （classifyBiliCdnUrl、dl.ts 302、BiliUpstreamError 业务码归类、relay -10403 → region）。
// 家宽节点（home-resolver / HOME_* / settings.bilibili.homeNode）已在 v6 整体删除，这里不再有任何 home 用例。

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-relay-test-'));

const PROXY_SECRET = 'test-proxy-secret-for-hmac';
// relay 节点没配 secret 时 api-relay 的旧派生值（与 relay 端部署一致）。
const RELAY_DERIVE_LABEL = 'betterstudio-bili-relay-v1';
const TARGET = 'https://api.bilibili.com/x/test';

let apiRelay;
let biliRelay;
let biliService;
let biliDirect;
let dlRoute;
let signLib;
let biliRoutes;

function makeKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}

function makeEnv(overrides = {}) {
  return {
    PROXY_SECRET,
    KV: makeKv(),
    // 短缓存 / 限流计数 / 熔断计数都走 DO（cache-store），这里用可断言的内存假 DO。
    STATS: makeFakeStatsDo(),
    ...overrides,
  };
}

/** 把 settings.api（节点表 + 平台路由）写进 KV 后建一个 env。 */
function apiEnv(proxies, routing, extra = {}) {
  const settings = JSON.stringify({ api: { proxies, routing } });
  return makeEnv({ KV: makeKv({ settings }), ...extra });
}

const relayNode = (id, url, extra = {}) => ({ id, name: id.toUpperCase(), type: 'relay', url, secret: 'secret-' + id, enabled: true, ...extra });
const directNode = (id = 'direct', extra = {}) => ({ id, name: 'Cloudflare 直连', type: 'direct', url: '', secret: '', enabled: true, ...extra });

const noCtx = { waitUntil() {} };

const hmacHex = (secret, message) => createHmac('sha256', secret).update(message).digest('hex');
const sha256HexOf = (text) => createHash('sha256').update(text).digest('hex');

function jsonResponse(payload, headers = {}, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** 临时替换 globalThis.fetch，记录每次上游请求（URL / 方法 / 头 / body）。 */
async function withStubFetch(handler, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input && input.url ? input.url : input);
    const headers = new Headers((init && init.headers) || undefined);
    const call = { url, method: (init && init.method) || 'GET', headers, body: init && init.body };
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
    'api-relay': 'src/lib/api-relay.ts',
    'bili-relay': 'src/lib/bili-relay.ts',
    'bilibili-service': 'src/services/bilibili.ts',
    'bili-direct': 'src/lib/bili-direct.ts',
    'dl-route': 'src/routes/dl.ts',
    'sign': 'src/lib/sign.ts',
    'bili-route': 'src/routes/bilibili.ts',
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
  apiRelay = await load('api-relay');
  biliRelay = await load('bili-relay');
  biliService = await load('bilibili-service');
  biliDirect = await load('bili-direct');
  dlRoute = await load('dl-route');
  signLib = await load('sign');
  biliRoutes = await load('bili-route');
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});


// ===== 1. 迁移自 bili-home.test.mjs 的既有断言 ===== //

test('classifyBiliCdnUrl：通用 bilivideo 与 Akamai 镜像 preferred，mcdn / mountaintoys / IPv6 oi 降权', () => {
  const mirror = biliDirect.classifyBiliCdnUrl('https://upos-sz-mirrorali.bilivideo.com/upgcxcode/1/2/1.m4s?os=upos&oi=112233');
  assert.equal(mirror.tier, 'preferred');
  assert.equal(mirror.directEligible, true);
  assert.equal(mirror.os, 'upos');
  assert.equal(mirror.isIpv6Oi, false);

  const akam = biliDirect.classifyBiliCdnUrl('https://upos-hz-mirrorakam.akamaized.net/upgcxcode/1.m4s?os=akam');
  assert.equal(akam.tier, 'preferred');
  assert.equal(akam.directEligible, true);

  const mcdn = biliDirect.classifyBiliCdnUrl('https://sz-edge-01.mcdn.bilivideo.com/upgcxcode/1.m4s');
  assert.equal(mcdn.tier, 'low');
  assert.equal(mcdn.directEligible, true);

  const mtn = biliDirect.classifyBiliCdnUrl('https://upos.edge.mountaintoys.cn/upgcxcode/1.m4s');
  assert.equal(mtn.tier, 'low');
  assert.equal(mtn.directEligible, false);

  // oi 为 IPv6 编码（超过 2^32）
  const ipv6oi = biliDirect.classifyBiliCdnUrl('https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/1.m4s?oi=1061197354464384207');
  assert.equal(ipv6oi.isIpv6Oi, true);
  assert.equal(ipv6oi.tier, 'low');

  // 非 https / 带 userinfo / 非标准端口 拒绝直连
  assert.equal(biliDirect.biliDirectAllowedHost('evil.com'), false);
  assert.equal(biliDirect.biliDirectAllowedHost('upos.bilivideo.com'), true);
  assert.equal(biliDirect.biliDirectAllowedHost('evilbilivideo.com'), false);

  const picked2 = biliDirect.pickPreferredBiliDirectUrl({
    baseUrl: 'https://sh-edge-05.mcdn.bilivideo.com/upgcxcode/1.m4s',
    backupUrls: ['https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/1.m4s'],
  });
  assert.equal(picked2, 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/1.m4s');
});

test('dl.ts：biliDirect=false 时 302 回 /api/proxy；开启后 302 到白名单 B 站 CDN；拒绝非白名单', async () => {
  const cdnUrl = 'https://upos-sz-mirror.bilivideo.com/upgcxcode/1.m4s?trid=abc&oi=123';
  const signed = await signLib.signProxyUrl(makeEnv(), {
    url: cdnUrl, service: 'bilibili', kind: 'video', filename: 'test.m4s', download: true,
  });
  const query = signed.slice('/api/proxy'.length);

  const offEnv = makeEnv({
    KV: makeKv({ settings: JSON.stringify({ bilibili: { biliDirect: false } }) }),
  });
  const offRes = await dlRoute.handleDlRoutes(
    new Request('https://site.example/api/dl' + query), offEnv, noCtx, new URL('https://site.example/api/dl' + query),
  );
  assert.equal(offRes.status, 302);
  assert.equal(offRes.headers.get('location'), '/api/proxy' + query);
  assert.equal(offRes.headers.get('referrer-policy'), 'no-referrer');

  const onEnv = makeEnv({
    KV: makeKv({ settings: JSON.stringify({ bilibili: { biliDirect: true } }) }),
  });
  const onUrl = new URL('https://site.example/api/dl' + query);
  const onRes = await dlRoute.handleDlRoutes(new Request('https://site.example/api/dl' + query), onEnv, noCtx, onUrl);
  assert.equal(onRes.status, 302);
  assert.equal(onRes.headers.get('location'), cdnUrl);
  assert.equal(onRes.headers.get('referrer-policy'), 'no-referrer');

  // 非白名单域名（如 mountaintoys）即便签名有效也拒绝
  const badSigned = await signLib.signProxyUrl(onEnv, {
    url: 'https://x.mountaintoys.cn/a.m4s', service: 'bilibili', kind: 'video', download: true,
  });
  const badQuery = badSigned.slice('/api/proxy'.length);
  const badUrl = new URL('https://site.example/api/dl' + badQuery);
  const badRes = await dlRoute.handleDlRoutes(new Request('https://site.example/api/dl' + badQuery), onEnv, noCtx, badUrl);
  assert.equal(badRes.status, 403);
});

test('BiliUpstreamError 业务码归类：-10403/-688/-689 region、412/-352 risk、-101 auth、-404 bad_param', () => {
  const region = biliService.classifyBiliError(-10403, 200, '抱歉您所在地区不可观看！');
  assert.equal(region.code, 'bilibili_region');
  assert.equal(region.kind, 'region');
  const regionText = biliService.classifyBiliError(0, 200, '仅限中国大陆地区观看');
  assert.equal(regionText.kind, 'region');
  assert.equal(biliService.classifyBiliError(-688, 200, '').kind, 'region');
  assert.equal(biliService.classifyBiliError(-689, 200, '').kind, 'region');
  assert.equal(biliService.classifyBiliError(-352, 200, '').code, 'bilibili_risk');
  assert.equal(biliService.classifyBiliError(-352, 200, '').kind, 'risk');
  assert.equal(biliService.classifyBiliError(0, 412, '').code, 'bilibili_risk');
  assert.equal(biliService.classifyBiliError(-101, 200, '').code, 'bilibili_auth');
  assert.equal(biliService.classifyBiliError(-404, 200, '').kind, 'bad_param');
  // 结构化错误可直接构造并带上归类（路由把 kind / biliCode 写进 x-error-kind / x-biz-code）
  const err = new biliService.BiliUpstreamError(-10403, '抱歉您所在地区不可观看！');
  assert.equal(err.code, 'bilibili_region');
  assert.equal(err.kind, 'region');
  assert.equal(err.status, 502);
});


// ===== 2. isRelayTarget 白名单 ===== //

test('isRelayTarget：白名单含网易云 3 个 host，只认 https 且主机精确匹配', () => {
  // B 站侧原有 8 个 host 保留
  for (const host of ['api.bilibili.com', 'passport.bilibili.com', 'comment.bilibili.com', 'b23.tv', 'bili2233.cn', 'www.bilibili.com', 'api.snm0516.aisee.tv', 'passport.snm0516.aisee.tv']) {
    assert.equal(apiRelay.isRelayTarget('https://' + host + '/x'), true, host + ' 应当允许走中转');
    assert.equal(apiRelay.RELAY_HOSTS.has(host), true, host + ' 必须仍在 RELAY_HOSTS');
  }
  // v6 新增：网易云 API 主机（netease 平台复用同一套 relay 协议）
  for (const host of ['music.163.com', 'interface3.music.163.com', 'interface.music.163.com']) {
    assert.equal(apiRelay.isRelayTarget('https://' + host + '/api/x'), true, host + ' 必须允许走中转');
    assert.equal(apiRelay.RELAY_HOSTS.has(host), true, host + ' 必须在 RELAY_HOSTS 里显式列出');
  }
  // 非白名单 / 非 https / 后缀伪造 / 大小写
  assert.equal(apiRelay.isRelayTarget('https://evil.com/x'), false);
  assert.equal(apiRelay.isRelayTarget('https://api.bilibili.com.evil.com/x'), false);
  assert.equal(apiRelay.isRelayTarget('https://evilbilibili.com/x'), false);
  assert.equal(apiRelay.isRelayTarget('http://api.bilibili.com/x'), false, '明文 http 不走进中转');
  assert.equal(apiRelay.isRelayTarget('https://p3.music.126.net/x'), false, '网易云 CDN 不走中转');
  assert.equal(apiRelay.isRelayTarget('not a url'), false);
  assert.equal(apiRelay.isRelayTarget('https://API.BILIBILI.COM/x'), true, '主机名大小写不敏感');
});


// ===== 3. apiNodes：平台路由解析 ===== //

test('apiNodes：按 routing 顺序解析，跳过禁用 / 缺地址 / 不存在的节点，secret 空时回退旧派生值', async () => {
  const env = apiEnv(
    [
      relayNode('edgeone', 'https://relay1.example', { name: 'EdgeOne 海外中转', secret: '' }),
      relayNode('backup', 'https://relay2.example/', { secret: 'own-secret' }),
      relayNode('off', 'https://off.example', { enabled: false }),
      relayNode('nourl', '', {}) ,
      directNode('direct'),
      relayNode('netease-node', 'https://relay-ne.example', { secret: 'ne-secret' }),
    ],
    {
      bilibili: ['backup', 'nourl', 'off', 'missing-id', 'edgeone', 'direct'],
      netease: ['netease-node', 'direct'],
    },
  );
  const biliNodes = await apiRelay.apiNodes(env, 'bilibili');
  assert.deepEqual(biliNodes.map((node) => node.id), ['backup', 'edgeone', 'direct'], '顺序必须严格按 routing，且过滤禁用/缺地址/不存在的节点');
  assert.equal(biliNodes[0].type, 'relay');
  assert.equal(biliNodes[0].url, 'https://relay2.example', '末尾斜杠要剥掉');
  assert.equal(biliNodes[0].secret, 'own-secret');
  assert.equal(biliNodes[1].secret, hmacHex(PROXY_SECRET, RELAY_DERIVE_LABEL), 'relay 节点 secret 为空 → 回退 HMAC(PROXY_SECRET, betterstudio-bili-relay-v1)');
  assert.equal(biliNodes[2].type, 'direct');
  assert.equal(biliNodes[2].url, '', 'direct 节点不需要地址');
  // 平台路由互不串台
  const neNodes = await apiRelay.apiNodes(env, 'netease');
  assert.deepEqual(neNodes.map((node) => node.id), ['netease-node', 'direct']);
  // 未配置该平台路由 → 兜底为所有启用节点（避免「填了节点但路由为空」时静默直连被风控）
  const emptyEnv = apiEnv([relayNode('edgeone', 'https://relay1.example')], { bilibili: ['edgeone'] });
  assert.deepEqual((await apiRelay.apiNodes(emptyEnv, 'netease')).map((n) => n.id), ['edgeone']);
  // 路由里列出的节点全部不可用（缺地址/禁用）→ 兜底其它启用节点
  const staleRoutingEnv = apiEnv(
    [relayNode('off', '', { enabled: false }), relayNode('backup', 'https://relay2.example')],
    { bilibili: ['off'] },
  );
  assert.deepEqual((await apiRelay.apiNodes(staleRoutingEnv, 'bilibili')).map((n) => n.id), ['backup']);
  // proxies 也为空 → 空数组（apiFetch 直连）
  assert.deepEqual(await apiRelay.apiNodes(apiEnv([], {}), 'netease'), []);
});


// ===== 4. apiFetch：顺序切换 / 412 / 兜底 / x-api-node ===== //

test('apiFetch：非 relay 目标或节点链为空 → 直连一次并标 x-api-node: direct', async () => {
  const env = apiEnv([relayNode('edgeone', 'https://relay1.example')], { bilibili: ['edgeone'] });
  await withStubFetch(async () => jsonResponse({ code: 0 }), async (calls) => {
    // 非白名单目标：即便配了 relay 节点也不经中转
    const other = await apiRelay.apiFetch(env, 'bilibili', 'https://example.com/anything', {}, 1000);
    assert.equal(other.status, 200);
    assert.equal(other.headers.get('x-api-node'), 'direct');
    assert.deepEqual(calls.map((call) => call.url), ['https://example.com/anything']);
    calls.length = 0;
    // netease：没有任何可用节点（proxies 为空）→ 直连
    const ne = await apiRelay.apiFetch(apiEnv([], {}), 'netease', 'https://music.163.com/api/x', {}, 1000);
    assert.equal(ne.headers.get('x-api-node'), 'direct');
    assert.deepEqual(calls.map((call) => call.url), ['https://music.163.com/api/x']);
  });
});

test('apiFetch：首节点 502（relay infra）→ 顺次切到第二个 relay 并返回其响应；签名头正确', async () => {
  const env = apiEnv(
    [relayNode('r1', 'https://relay1.example'), relayNode('r2', 'https://relay2.example')],
    { bilibili: ['r1', 'r2'] },
  );
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://relay1.example')) return new Response('{"error":"upstream fetch failed"}', { status: 502 });
    return jsonResponse({ code: 0, data: { ok: true } });
  }, async (calls) => {
    const res = await apiRelay.apiFetch(env, 'bilibili', TARGET, {}, 1000);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-api-node'), 'r2');
    assert.deepEqual(calls.map((call) => call.url), ['https://relay1.example/api/relay', 'https://relay2.example/api/relay']);
    // 中转头：target + ts + HMAC(secret, ts + '\n' + url)
    const call = calls[1];
    const ts = call.headers.get('x-bili-ts');
    assert.equal(call.headers.get('x-bili-target'), TARGET);
    assert.ok(/^\d+$/.test(ts), 'x-bili-ts 必须是毫秒时间戳: ' + ts);
    assert.equal(call.headers.get('x-bili-sig'), hmacHex('secret-r2', ts + '\n' + TARGET));
    assert.equal(call.method, 'GET');
  });
});

test('apiFetch：412 带 x-bili-relay 不算 infra → 不换节点、不落 direct（换节点由 service 层决定）', async () => {
  const env = apiEnv(
    [relayNode('r1', 'https://relay1.example'), relayNode('r2', 'https://relay2.example')],
    { bilibili: ['r1', 'r2'] },
  );
  await withStubFetch(async () => new Response('risk', { status: 412, headers: { 'x-bili-relay': 'edgeone' } }), async (calls) => {
    const res = await apiRelay.apiFetch(env, 'bilibili', TARGET, {}, 1000);
    assert.equal(res.status, 412);
    assert.equal(res.headers.get('x-api-node'), 'r1', '412 必须原样返回并标出命中节点');
    assert.equal(calls.length, 1, '412 不是 infra，apiFetch 不得自行换节点或回退直连');
    assert.equal(apiRelay.isRelayInfraFailure(res), false, '带 x-bili-relay 的 412 是上游风控，不是中转故障');
    assert.equal(apiRelay.isRelayInfraFailure(new Response('', { status: 502, headers: { 'x-bili-relay': 'edgeone' } })), false, '带 x-bili-relay 的 502 也是上游返回');
    assert.equal(apiRelay.isRelayInfraFailure(new Response('', { status: 502 })), true, '无标识 502 = relay 自身故障');
    assert.equal(apiRelay.isRelayInfraFailure(new Response('', { status: 500, headers: { 'x-bili-relay-error': '1' } })), true, 'x-bili-relay-error 一律算 infra');
    assert.equal(apiRelay.isRelayInfraFailure(new Response('', { status: 401 })), true);
    assert.equal(apiRelay.isRelayInfraFailure(new Response('', { status: 403 })), true);
    assert.equal(apiRelay.isRelayInfraFailure(new Response('', { status: 200 })), false);
  });
});

test('apiFetch：全部 relay infra 失败 → 直连兜底一次（x-api-node: direct-fallback）', async () => {
  const env = apiEnv(
    [relayNode('r1', 'https://relay1.example'), relayNode('r2', 'https://relay2.example')],
    { bilibili: ['r1', 'r2'] },
  );
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://relay')) return new Response('relay down', { status: 502 });
    return jsonResponse({ code: 0 });
  }, async (calls) => {
    const res = await apiRelay.apiFetch(env, 'bilibili', TARGET, {}, 1000);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-api-node'), 'direct-fallback');
    assert.deepEqual(calls.map((call) => call.url), [
      'https://relay1.example/api/relay',
      'https://relay2.example/api/relay',
      TARGET,
    ], '两个 relay 都 infra 失败后只直连兜底一次');
  });
});

test('apiFetch：directFallback=false 时不直连，返回带 x-bili-relay-error 的最后失败响应', async () => {
  const env = apiEnv([relayNode('r1', 'https://relay1.example')], { bilibili: ['r1'] });
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://relay')) return new Response('relay down', { status: 502 });
    throw new Error('不该直连: ' + call.url);
  }, async (calls) => {
    const res = await apiRelay.apiFetch(env, 'bilibili', TARGET, {}, 1000, { directFallback: false });
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('x-bili-relay-error'), '1');
    assert.equal(apiRelay.isRelayInfraFailure(res), true);
    assert.equal(calls.length, 1, 'directFallback=false 时连一个直连请求都不应发出');
  });
});

test('apiFetch：熔断——连续 3 次失败后 60s 内跳过该节点；成功后清零计数', async () => {
  // 1) 连 3 次 infra 失败 → KV cache:relay:fail:<id> 记满 3 次并进入 60s 冷却
  const env = apiEnv([relayNode('r1', 'https://relay1.example')], { bilibili: ['r1'] });
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://relay')) return new Response('relay down', { status: 502 });
    return jsonResponse({ code: 0 });
  }, async (calls) => {
    for (let i = 0; i < 3; i += 1) {
      const res = await apiRelay.apiFetch(env, 'bilibili', TARGET, {}, 1000);
      assert.equal(res.headers.get('x-api-node'), 'direct-fallback', '第 ' + (i + 1) + ' 次失败后仍应直连兜底成功');
    }
    const record = JSON.parse(env.STATS.store.get('cache:relay:fail:r1'));
    assert.equal(record.failures, 3);
    assert.ok(record.openUntil > Date.now(), 'openUntil 必须是未来的时间戳（60s 冷却）');
    // 冷却期内 apiNodes 直接过滤掉该节点 → 下一次请求不再打 relay，只直连
    assert.deepEqual((await apiRelay.apiNodes(env, 'bilibili')).map((node) => node.id), []);
    calls.length = 0;
    const res4 = await apiRelay.apiFetch(env, 'bilibili', TARGET, {}, 1000);
    assert.equal(res4.headers.get('x-api-node'), 'direct', '节点全部熔断后走普通直连');
    assert.deepEqual(calls.map((call) => call.url), [TARGET]);
  });

  // 2) 失败 1 次后成功 → 计数清零（KV 里不再有该 key）
  const env2 = apiEnv([relayNode('r1', 'https://relay1.example')], { bilibili: ['r1'] });
  let relayCall = 0;
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://relay')) {
      relayCall += 1;
      return relayCall === 1 ? new Response('relay down', { status: 502 }) : jsonResponse({ code: 0 });
    }
    return jsonResponse({ code: 0 });
  }, async () => {
    await apiRelay.apiFetch(env2, 'bilibili', TARGET, {}, 1000);
    assert.ok(env2.STATS.store.has('cache:relay:fail:r1'), '第一次失败要落熔断计数');
    const ok = await apiRelay.apiFetch(env2, 'bilibili', TARGET, {}, 1000);
    assert.equal(ok.headers.get('x-api-node'), 'r1', '第二次命中 relay 成功');
    assert.equal(env2.STATS.store.has('cache:relay:fail:r1'), false, '成功后必须清零熔断计数');
  });
});

test('apiFetch：POST 走 x-bili-method / x-bili-body / x-bili-sig2 且签名与 body 摘要一致', async () => {
  const env = apiEnv([relayNode('r1', 'https://relay1.example')], { bilibili: ['r1'] });
  const body = 'a=1&b=2';
  await withStubFetch(async () => jsonResponse({ code: 0 }), async (calls) => {
    const res = await apiRelay.apiFetch(env, 'bilibili', TARGET, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }, 1000, { method: 'POST', body });
    assert.equal(res.headers.get('x-api-node'), 'r1');
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.url, 'https://relay1.example/api/relay');
    assert.equal(call.method, 'GET', '中转协议本身仍是 GET，目标方法放在 x-bili-method');
    const ts = call.headers.get('x-bili-ts');
    assert.equal(call.headers.get('x-bili-method'), 'POST');
    assert.equal(call.headers.get('x-bili-body'), Buffer.from(body, 'utf8').toString('base64'));
    assert.equal(call.headers.get('x-bili-content-type'), 'application/x-www-form-urlencoded');
    assert.equal(
      call.headers.get('x-bili-sig2'),
      hmacHex('secret-r1', ts + '\n' + 'POST' + '\n' + TARGET + '\n' + sha256HexOf(body)),
      'x-bili-sig2 = HMAC(secret, ts\\nPOST\\nurl\\nsha256(body))',
    );
  });
});

test('apiFetch：relay 节点请求透传 cookie / UA / referer，并把响应头 x-api-node 标成节点 id', async () => {
  const env = apiEnv([relayNode('edgeone', 'https://relay1.example')], { bilibili: ['edgeone'] });
  await withStubFetch(async () => jsonResponse({ code: 0 }), async (calls) => {
    const res = await apiRelay.apiFetch(env, 'bilibili', TARGET, {
      headers: { cookie: 'SESSDATA=abc', 'user-agent': 'UA-PC', referer: 'https://www.bilibili.com/', 'accept-language': 'zh-CN' },
    }, 1000);
    assert.equal(res.headers.get('x-api-node'), 'edgeone');
    const h = calls[0].headers;
    assert.equal(h.get('x-bili-cookie'), 'SESSDATA=abc');
    assert.equal(h.get('x-bili-ua'), 'UA-PC');
    assert.equal(h.get('x-bili-referer'), 'https://www.bilibili.com/');
    assert.equal(h.get('x-bili-accept-language'), 'zh-CN');
    assert.equal(h.get('x-bili-buvid'), null, '未显式给 buvid 时不发该头');
  });
});

test('biliFetch 兼容层：等价于 apiFetch(env, bilibili, …) 并 re-export 旧 helper', async () => {
  const env = apiEnv([relayNode('edgeone', 'https://relay1.example')], { bilibili: ['edgeone'] });
  await withStubFetch(async () => jsonResponse({ code: 0 }), async (calls) => {
    const res = await biliRelay.biliFetch(env, TARGET, {}, 1000);
    assert.equal(res.headers.get('x-api-node'), 'edgeone', 'biliFetch 走 bilibili 平台链');
    assert.equal(calls[0].url, 'https://relay1.example/api/relay');
  });
  for (const name of ['isRelayTarget', 'isRelayInfraFailure', 'tagRelayInfraFailure', 'relayFinalUrl']) {
    assert.equal(typeof biliRelay[name], 'function', name + ' 必须继续从 bili-relay 透出');
  }
  // 兼容层与 api-relay 是两份独立打包实例，这里比行为而不是函数引用
  assert.equal(biliRelay.isRelayTarget('https://api.bilibili.com/x'), true);
  assert.equal(biliRelay.isRelayTarget('https://evil.com/x'), false);
});


// ===== 5. service 层：412 / 风控码只换 relay，不落 direct ===== //

/** 番剧 playinfo 成功载荷（fetchJson 只读 result）。 */
function pgcPayload() {
  return {
    code: 0,
    result: {
      quality: 80,
      accept_quality: [80, 64],
      dash: {
        video: [{ id: 80, base_url: 'https://upos-sz-mirror.bilivideo.com/upgcxcode/1/2/1.m4s', backup_url: [] }],
        audio: [],
      },
      durl: [],
    },
  };
}

test('biliPlayinfo：412 → 换下一个 relay 节点成功（不落 direct）', async () => {
  const env = apiEnv(
    [relayNode('r1', 'https://relay1.example'), relayNode('r2', 'https://relay2.example'), directNode('direct')],
    { bilibili: ['r1', 'r2', 'direct'] },
  );
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://relay1.example')) return new Response('risk', { status: 412, headers: { 'x-bili-relay': 'edgeone' } });
    if (call.url.startsWith('https://relay2.example')) return jsonResponse(pgcPayload());
    throw new Error('412 换 relay 时不得落 direct: ' + call.url);
  }, async (calls) => {
    const data = await biliService.biliPlayinfo(env, '', { kind: 'bangumi', ep_id: 511938, cid: 728686374 });
    assert.equal(data.qn, 80);
    assert.equal(data.dash.video[0].id, 80);
    assert.equal(calls.some((call) => call.url.startsWith('https://relay1.example')), true, '必须先试 r1');
    assert.equal(calls.filter((call) => call.url.startsWith('https://relay2.example')).length, 1, '412 换到 r2 后成功');
    assert.equal(calls.some((call) => call.url.startsWith('https://api.bilibili.com')), false, '412 绝不落 direct');
  });
});

test('biliPlayinfo：412 且下一个节点是 direct → 不落 direct，直接抛 bilibili_risk（httpStatus 412）', async () => {
  const env = apiEnv(
    [relayNode('edgeone', 'https://relay1.example'), directNode('direct')],
    { bilibili: ['edgeone', 'direct'] },
  );
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://relay')) return new Response('risk', { status: 412, headers: { 'x-bili-relay': 'edgeone' } });
    throw new Error('412 不得落 direct: ' + call.url);
  }, async (calls) => {
    await assert.rejects(
      biliService.biliPlayinfo(env, '', { kind: 'bangumi', ep_id: 511938, cid: 728686374 }),
      (err) => {
        assert.equal(err.code, 'bilibili_risk');
        assert.equal(err.kind, 'risk');
        assert.equal(err.httpStatus, 412);
        assert.equal(err.retryable, false);
        assert.equal(err.node, 'edgeone', '错误要带上命中节点');
        return true;
      },
    );
    assert.equal(calls.some((call) => call.url.startsWith('https://api.bilibili.com')), false, '链上只剩 direct 也不能用它硬撞风控');
  });
});

test('relay 返回 -10403：业务码换 relay 节点（不落 direct）；无下一个 relay 时按原样抛 bilibili_region', async () => {
  const env = apiEnv([relayNode('edgeone', 'https://relay1.example')], { bilibili: ['edgeone'] });
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://relay')) return jsonResponse({ code: -10403, message: '抱歉您所在地区不可观看！' });
    throw new Error('不得直连: ' + call.url);
  }, async () => {
    await assert.rejects(
      biliService.biliPlayinfo(env, '', { kind: 'bangumi', ep_id: 511938, cid: 728686374 }),
      (err) => {
        assert.equal(err.biliCode, -10403);
        assert.equal(err.code, 'bilibili_region');
        assert.equal(err.kind, 'region');
        assert.equal(err.message, '抱歉您所在地区不可观看！');
        return true;
      },
    );
  });
});

test('路由 /api/bilibili/playinfo：relay 返回 -10403 → 502 + x-biz-code=-10403 + x-error-kind=region', async () => {
  const env = apiEnv([relayNode('edgeone', 'https://relay1.example')], { bilibili: ['edgeone'] });
  await withStubFetch(async (call) => {
    assert.ok(call.url.startsWith('https://relay1.example/api/relay'), '只允许经 relay 请求: ' + call.url);
    return jsonResponse({ code: -10403, message: '抱歉您所在地区不可观看！' });
  }, async (calls) => {
    const req = new Request('https://site.example/api/bilibili/playinfo?kind=bangumi&ep_id=511938&cid=728686374');
    const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('x-biz-code'), '-10403');
    assert.equal(res.headers.get('x-error-kind'), 'region');
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'bilibili_region');
    assert.equal(body.error.message, '抱歉您所在地区不可观看！');
    assert.ok(calls.length >= 1);
  });
});

test('biliResolve：短链 412 → 抛 bilibili_risk（不再有家中回退协议）', async () => {
  const env = apiEnv([relayNode('edgeone', 'https://relay1.example')], { bilibili: ['edgeone'] });
  await withStubFetch(async (call) => {
    if (call.url.startsWith('https://relay')) return new Response('risk', { status: 412, headers: { 'x-bili-relay': 'edgeone' } });
    throw new Error('不得直连: ' + call.url);
  }, async () => {
    await assert.rejects(
      biliService.biliResolve(env, '', 'https://b23.tv/abcd'),
      (err) => {
        assert.equal(err.code, 'bilibili_risk');
        assert.equal(err.kind, 'risk');
        assert.equal(err.httpStatus, 412);
        return true;
      },
    );
  });
});


// ===== 6. 缓存 KV key（wbi / buvid / search / resolve） ===== //

test('KV 短缓存：wbi / buvid / search 90s / resolve 60s 落 cache:bili:*，命中后不再打上游', async () => {
  // 用默认设置（未配 relay 节点 URL → 节点链为空 → apiFetch 自动直连），聚焦缓存行为。
  const env = makeEnv();
  const searchHits = [];
  await withStubFetch(async (call) => {
    if (call.url.includes('finger/spi')) return jsonResponse({ code: 0, data: { b_3: 'b3-value', b_4: 'b4-value' } });
    if (call.url.includes('web-interface/nav')) {
      return jsonResponse({ code: -101, data: { wbi_img: { img_url: 'https://x.example/a.png', sub_url: 'https://x.example/b.png' } } });
    }
    if (call.url.includes('/wbi/search/type')) {
      searchHits.push(call.url);
      return jsonResponse({ code: 0, data: { result: [{ bvid: 'BV1xx411c7mD', aid: 12345, title: '测试视频', author: 'UP', pic: '//p.example/x.jpg', duration: 61, play: 10 }], page: 1, numPages: 1, numResults: 1 } });
    }
    if (call.url.includes('web-interface/view')) {
      return jsonResponse({ code: 0, data: { bvid: 'BV1xx411c7mD', aid: 12345, cid: 67890, title: '测试视频', pic: '//p.example/x.jpg', duration: 61, desc: 'd', pages: [{ page: 1, cid: 67890, part: 'P1', duration: 61 }], owner: {}, stat: {} } });
    }
    throw new Error('意外的上游请求: ' + call.url);
  }, async () => {
    // 1) 搜索：写 cache:bili:search:* + cache:bili:wbi + cache:bili:buvid
    const first = await biliService.biliSearch(env, '', { keyword: '测试', type: 'video' });
    assert.equal(first.items.length, 1);
    assert.equal(searchHits.length, 1, '首次搜索应打一次上游');
    const searchKey = [...env.STATS.store.keys()].find((key) => key.startsWith('cache:bili:search:'));
    assert.ok(searchKey, '必须写入 cache:bili:search:* 短缓存');
    assert.ok(env.STATS.store.has('cache:bili:wbi'), 'wbi 密钥要落 cache:bili:wbi');
    assert.ok(env.STATS.store.has('cache:bili:buvid'), 'buvid 要落 cache:bili:buvid');
    // 2) 同一关键词再搜一次：命中缓存，不再打上游（也不占出口）
    const second = await biliService.biliSearch(env, '', { keyword: '测试', type: 'video' });
    assert.deepEqual(second.items, first.items);
    assert.equal(searchHits.length, 1, '缓存命中后不得再打上游搜索');
    // 3) resolve 结果写 cache:bili:resolve:*，二次命中不再打 view
    const viewCallsBefore = 0;
    const resolved1 = await biliService.biliResolve(env, '', 'BV1xx411c7mD');
    assert.equal(resolved1.kind, 'video');
    assert.equal(resolved1.cid, 67890);
    const resolveKey = [...env.STATS.store.keys()].find((key) => key.startsWith('cache:bili:resolve:'));
    assert.ok(resolveKey, '必须写入 cache:bili:resolve:* 短缓存');
    const resolved2 = await biliService.biliResolve(env, '', 'BV1xx411c7mD');
    assert.deepEqual(resolved2, resolved1);
    void viewCallsBefore;
  });
});

test('KV 短缓存：resolve 缓存 key 含 source + 登录态（换账号不复用同一份缓存）', async () => {
  const env = makeEnv();
  await withStubFetch(async (call) => {
    if (call.url.includes('finger/spi')) return jsonResponse({ code: 0, data: { b_3: '', b_4: '' } });
    if (call.url.includes('web-interface/view')) {
      return jsonResponse({ code: 0, data: { bvid: 'BV1xx411c7mD', aid: 12345, cid: 67890, title: 't', pic: '//p.example/x.jpg', duration: 1, pages: [{ page: 1, cid: 67890, part: 'P1', duration: 1 }], owner: {}, stat: {} } });
    }
    throw new Error('意外的上游请求: ' + call.url);
  }, async (calls) => {
    await biliService.biliResolve(env, '', 'BV1xx411c7mD');
    await biliService.biliResolve(env, 'SESSDATA=account-a', 'BV1xx411c7mD');
    const resolveKeys = [...env.STATS.store.keys()].filter((key) => key.startsWith('cache:bili:resolve:'));
    assert.equal(resolveKeys.length, 2, '游客与登录态各存一份缓存 key');
    const views = calls.filter((call) => call.url.includes('web-interface/view')).length;
    assert.equal(views, 2, '两个登录态各打一次上游');
    // 同一账号再解析一次 → 命中缓存
    await biliService.biliResolve(env, 'SESSDATA=account-a', 'BV1xx411c7mD');
    assert.equal(calls.filter((call) => call.url.includes('web-interface/view')).length, 2, '同账号重复解析必须命中缓存');
  });
});
