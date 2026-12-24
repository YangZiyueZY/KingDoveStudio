#!/usr/bin/env node
// 网易云 302 直连（/api/dl）安全回归脚本。
//
// 用法：
//   node tools/check-redirect.mjs
//   SERVER_URL=http://127.0.0.1:8792 node tools/check-redirect.mjs
//   npm run check:redirect
//
// 未设置 SERVER_URL 时自动启动 tools/local-runner.mjs（空闲端口、SEED=1），
// 测试结束后关闭子进程。密钥默认读取 BetterStudio/.dev.vars 中的
// PROXY_SECRET / ADMIN_PASSWORD（不打印）；复用 SERVER_URL 时可用同名环境变量覆盖。
// 注意：复用已有服务时请确保没有其他并发流量，否则统计断言可能受干扰。

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(ROOT, 'tools', 'local-runner.mjs');
const DEV_VARS = path.join(ROOT, '.dev.vars');

const DIRECT_TARGET = 'https://music.126.net/20261224/abc/xyz.flac?vuutv=abc+def/ghi==&raw=a%2Fb%2Bc%3D%3D';
const PROXY_TARGET = 'https://music.126.net/20261224/abc/xyz.flac';
const BILI_PROXY_TARGET = 'https://upos-sz-mirrorcos.bilivideo.com/';
const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-length': '0',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowSec = () => Math.floor(Date.now() / 1000);

let baseUrl = '';
let proxySecret = '';
let adminPassword = '';
let adminCookie = '';
let originalDirect = null;
let child = null;
let runnerOutput = () => '';
let cleanupPromise = null;
let failed = 0;
const results = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readVars(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function b64url(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function hmacHex(payload) {
  return crypto.createHmac('sha256', proxySecret).update(payload).digest('hex');
}

function buildSigned({ url, exp, dl = '1', fn = 'check.flac', kind = 'audio', svc = 'netease', bk = '' }) {
  const u = b64url(url);
  const expText = String(exp ?? nowSec() + 2 * 3600);
  const payload = [u, expText, dl, fn, kind, svc, bk].join('|');
  const sig = hmacHex(payload);
  const params = new URLSearchParams();
  params.set('u', u);
  params.set('exp', expText);
  params.set('dl', dl);
  params.set('fn', fn);
  params.set('kind', kind);
  params.set('svc', svc);
  params.set('sig', sig);
  if (bk) params.set('bk', bk);
  return { query: params.toString(), u, exp: expText, dl, fn, kind, svc, bk, sig };
}

async function api(pathAndQuery, options = {}) {
  const { method = 'GET', cookie, body, redirect = 'manual', timeoutMs = 15000 } = options;
  const headers = {};
  if (cookie) headers.cookie = cookie;
  const init = { method, headers, redirect, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return fetch(baseUrl + pathAndQuery, init);
}

async function jsonBody(res) {
  const text = await res.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function checkSecurityHeaders(res, label) {
  for (const [name, expected] of Object.entries(SECURITY_HEADERS)) {
    const actual = res.headers.get(name);
    assert(actual === expected, `${label}：响应头 ${name} 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }
  assert(res.headers.get('access-control-allow-origin') === null, `${label}：不应返回 CORS 头 access-control-allow-origin`);
}

async function expectRedirect(res, location, label) {
  if (res.status !== 302) {
    const json = await jsonBody(res);
    throw new Error(`${label}：期望 HTTP 302，实际 HTTP ${res.status} ${json?.error?.code || ''}`.trim());
  }
  const actual = res.headers.get('location');
  assert(actual === location, `${label}：Location 期望 ${JSON.stringify(location)}，实际 ${JSON.stringify(actual)}`);
  checkSecurityHeaders(res, label);
  if (res.body) await res.body.cancel().catch(() => {});
}

async function expectDlFail(options, status, code, label) {
  const signed = buildSigned({ url: DIRECT_TARGET, exp: nowSec() + 3600, ...options });
  const res = await api(`/api/dl?${signed.query}`);
  const json = await jsonBody(res);
  assert(res.status === status, `${label}：期望 HTTP ${status}，实际 HTTP ${res.status} ${json?.error?.code || ''}`.trim());
  assert(json?.error?.code === code, `${label}：期望错误码 ${code}，实际 ${json?.error?.code || '(无)'}`);
}

async function assertProxyAccepted(pathAndQuery, label) {
  const res = await api(pathAndQuery, { method: 'HEAD', timeoutMs: 45000 });
  if (res.status === 200 || res.status === 206) {
    if (res.body) await res.body.cancel().catch(() => {});
    return;
  }
  if (res.status === 502) {
    // HEAD 响应体可能被运行时省略；/api/proxy 的 502 只来自 upstream_error，说明签名已通过。
    const json = await jsonBody(res);
    if (json?.error?.code && json.error.code !== 'upstream_error') {
      throw new Error(`${label}：期望 upstream_error，实际错误码 ${json.error.code}`);
    }
    return;
  }
  const json = await jsonBody(res);
  throw new Error(`${label}：期望 200/206 或 502 upstream_error（签名被接受），实际 HTTP ${res.status} ${json?.error?.code || '(无错误码)'}`);
}

async function statsSnapshot() {
  const res = await api('/api/admin/stats?days=1', { cookie: adminCookie });
  const json = await jsonBody(res);
  assert(res.ok && json?.ok, `读取统计失败（HTTP ${res.status} ${json?.error?.code || ''}）`.trim());
  return json.data;
}

function statRow(snapshot, service, action) {
  return (snapshot.actions || []).find((item) => item.service === service && item.action === action)
    || { service, action, count: 0, errors: 0, bytes: 0 };
}

async function waitForStat(service, action, expectedCount, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let snapshot = await statsSnapshot();
  while (statRow(snapshot, service, action).count < expectedCount && Date.now() < deadline) {
    await sleep(50);
    snapshot = await statsSnapshot();
  }
  return snapshot;
}

/** 等待上一请求的异步统计落盘，避免把旧记录的延迟写入误判成本次请求的结果。 */
async function stableSnapshot(timeoutMs = 2000) {
  let previous = await statsSnapshot();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(150);
    const next = await statsSnapshot();
    const sameRedirect = statRow(next, 'netease', 'redirect').count === statRow(previous, 'netease', 'redirect').count;
    if (sameRedirect && next.totals.downloads === previous.totals.downloads) return next;
    previous = next;
  }
  return previous;
}

async function getConfig() {
  const res = await api('/api/config');
  const json = await jsonBody(res);
  assert(res.ok && json?.ok && json.data?.services?.netease, `/api/config 异常（HTTP ${res.status}）`);
  return json.data;
}

async function setDirect(value) {
  return api('/api/admin/settings', { method: 'POST', cookie: adminCookie, body: { netease: { direct: value } } });
}

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    const message = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, message });
    console.log(`FAIL  ${name}`);
    console.log(`      ${message}`);
  }
}

async function waitForHealth(base, runner, getOutput, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (runner && runner.exitCode !== null) {
      throw new Error(`local-runner 提前退出（exit ${runner.exitCode}）：${getOutput()}`);
    }
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        if (res.body) await res.body.cancel().catch(() => {});
        return;
      }
      if (res.body) await res.body.cancel().catch(() => {});
    } catch {
      // 服务尚未就绪
    }
    await sleep(150);
  }
  throw new Error(`等待 /api/health 超时（${timeoutMs}ms）${runner ? '：' + getOutput() : ''}`);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function startRunner(port) {
  let output = '';
  const proc = spawn(process.execPath, [RUNNER], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', SEED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (chunk) => {
    output += chunk.toString();
    if (output.length > 8000) output = output.slice(-8000);
  };
  proc.stdout.on('data', collect);
  proc.stderr.on('data', collect);
  return { proc, getOutput: () => output };
}

async function doCleanup() {
  if (adminCookie && originalDirect !== null) {
    try {
      const res = await api('/api/admin/settings', {
        method: 'POST',
        cookie: adminCookie,
        body: { netease: { direct: originalDirect } },
        timeoutMs: 5000,
      });
      if (res.body) await res.body.cancel().catch(() => {});
      console.log(`[cleanup] 已恢复 netease.direct=${originalDirect}`);
    } catch (error) {
      console.log(`[cleanup] 恢复 netease.direct 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try { child.kill('SIGTERM'); } catch {}
    await Promise.race([exited, sleep(3000)]);
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    console.log('[cleanup] 已关闭 local-runner 子进程');
  }
}

function cleanup() {
  if (!cleanupPromise) cleanupPromise = doCleanup();
  return cleanupPromise;
}

async function main() {
  const managed = !process.env.SERVER_URL;
  const fileVars = readVars(DEV_VARS);
  proxySecret = managed
    ? (fileVars.PROXY_SECRET || fileVars.SESSION_SECRET || fileVars.ADMIN_PASSWORD || '')
    : (process.env.PROXY_SECRET || fileVars.PROXY_SECRET || fileVars.SESSION_SECRET || fileVars.ADMIN_PASSWORD || '');
  adminPassword = managed
    ? (fileVars.ADMIN_PASSWORD || '')
    : (process.env.ADMIN_PASSWORD || fileVars.ADMIN_PASSWORD || '');
  assert(proxySecret, '缺少签名密钥：请在 .dev.vars 中设置 PROXY_SECRET（或 SESSION_SECRET / ADMIN_PASSWORD）');
  assert(adminPassword, '缺少 ADMIN_PASSWORD：无法登录管理后台并切换 netease.direct');

  if (managed) {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const started = startRunner(port);
    child = started.proc;
    runnerOutput = started.getOutput;
    console.log(`[setup] 启动 local-runner：${baseUrl}（SEED=1，端口 ${port}）`);
    await waitForHealth(baseUrl, child, runnerOutput);
  } else {
    baseUrl = process.env.SERVER_URL.replace(/[/]+$/, '');
    let parsed;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error(`SERVER_URL 不合法：${baseUrl}`);
    }
    assert(parsed.protocol === 'http:' || parsed.protocol === 'https:', `SERVER_URL 仅支持 http/https：${baseUrl}`);
    const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname);
    if (!loopback && process.env.ALLOW_REMOTE_TEST !== '1') {
      throw new Error(`SERVER_URL 指向非本机服务（${parsed.hostname}）：本脚本会切换目标服务的 netease.direct，可能影响线上用户；如确认要测试，请设置 ALLOW_REMOTE_TEST=1。`);
    }
    console.log(`[setup] 复用已有服务：${baseUrl}`);
    await waitForHealth(baseUrl, null, () => '', 10000);
  }

  const loginRes = await api('/api/admin/login', { method: 'POST', body: { password: adminPassword }, timeoutMs: 10000 });
  const loginJson = await jsonBody(loginRes);
  if (!loginRes.ok || !loginJson?.ok) {
    throw new Error(`管理员登录失败（HTTP ${loginRes.status} ${loginJson?.error?.code || ''}）：请检查 ADMIN_PASSWORD 是否与服务端一致`);
  }
  const setCookies = typeof loginRes.headers.getSetCookie === 'function'
    ? loginRes.headers.getSetCookie()
    : [loginRes.headers.get('set-cookie') || ''];
  adminCookie = setCookies.map((line) => line.split(';')[0]).filter(Boolean).join('; ');
  assert(adminCookie, '管理员登录成功但响应未返回会话 Cookie');

  const initialConfig = await getConfig();
  originalDirect = initialConfig.services.netease.direct === true;
  console.log(`[setup] 当前 netease.direct=${originalDirect}，开始执行回归用例`);

  await test('admin: netease.direct 非 boolean 被拒绝（400 bad_settings）', async () => {
    for (const bad of ['true', 'false', 1, 0, null, {}, []]) {
      const res = await setDirect(bad);
      const json = await jsonBody(res);
      assert(res.status === 400, `direct=${JSON.stringify(bad)} 期望 HTTP 400，实际 HTTP ${res.status}`);
      assert(json?.error?.code === 'bad_settings', `direct=${JSON.stringify(bad)} 期望 bad_settings，实际 ${json?.error?.code || '(无)'}`);
    }
  });

  await test('admin: 关闭 netease.direct，/api/config 与后台 settings 同步为 false', async () => {
    const res = await setDirect(false);
    const json = await jsonBody(res);
    assert(res.ok && json?.ok, `POST /api/admin/settings 失败（HTTP ${res.status} ${json?.error?.code || ''}）`.trim());
    assert(json.data?.netease?.direct === false, `settings 返回 direct 期望 false，实际 ${JSON.stringify(json.data?.netease?.direct)}`);
    const cfg = await getConfig();
    assert(cfg.services.netease.direct === false, `/api/config direct 期望 false，实际 ${JSON.stringify(cfg.services.netease.direct)}`);
    const settingsRes = await api('/api/admin/settings', { cookie: adminCookie });
    const settingsJson = await jsonBody(settingsRes);
    assert(settingsRes.ok && settingsJson?.ok, `GET /api/admin/settings 失败（HTTP ${settingsRes.status}）`);
    assert(settingsJson.data?.netease?.direct === false, `后台 settings direct 期望 false，实际 ${JSON.stringify(settingsJson.data?.netease?.direct)}`);
  });

  await test('/api/config 暴露 services.netease.direct 为 boolean', async () => {
    const cfg = await getConfig();
    assert(typeof cfg.services.netease.direct === 'boolean', `direct 类型期望 boolean，实际 ${typeof cfg.services.netease.direct}`);
  });

  await test('签名：exp 过期 -> 403 bad_signature', async () => {
    await expectDlFail({ exp: nowSec() - 60 }, 403, 'bad_signature', 'exp 过期');
  });

  await test('签名：缺少 sig / 非数字 exp / 无 query -> 403 bad_signature', async () => {
    const signed = buildSigned({ url: DIRECT_TARGET, exp: nowSec() + 3600 });
    const noSig = new URLSearchParams(signed.query);
    noSig.delete('sig');
    let res = await api(`/api/dl?${noSig.toString()}`);
    let json = await jsonBody(res);
    assert(res.status === 403 && json?.error?.code === 'bad_signature', `缺少 sig：期望 403 bad_signature，实际 HTTP ${res.status} ${json?.error?.code || ''}`);
    const badExp = new URLSearchParams(signed.query);
    badExp.set('exp', 'not-a-number');
    res = await api(`/api/dl?${badExp.toString()}`);
    json = await jsonBody(res);
    assert(res.status === 403 && json?.error?.code === 'bad_signature', `exp 非数字：期望 403 bad_signature，实际 HTTP ${res.status} ${json?.error?.code || ''}`);
    res = await api('/api/dl');
    json = await jsonBody(res);
    assert(res.status === 403 && json?.error?.code === 'bad_signature', `无 query：期望 403 bad_signature，实际 HTTP ${res.status} ${json?.error?.code || ''}`);
  });

  await test('签名：篡改 u/exp/dl/fn/kind/svc/bk/sig 任一字段 -> 403 bad_signature', async () => {
    const signed = buildSigned({ url: DIRECT_TARGET, exp: nowSec() + 3600, fn: 'check.flac' });
    const cases = [
      ['u', (params) => params.set('u', b64url('https://music.126.net/other.flac'))],
      ['exp', (params) => params.set('exp', String(nowSec() + 99999))],
      ['dl', (params) => params.set('dl', '0')],
      ['fn', (params) => params.set('fn', 'tampered.flac')],
      ['kind', (params) => params.set('kind', 'video')],
      ['svc', (params) => params.set('svc', 'bilibili')],
      ['bk', (params) => params.set('bk', b64url(JSON.stringify(['https://music.126.net/backup.flac'])))],
      ['sig', (params) => {
        const sig = params.get('sig') || '';
        params.set('sig', (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1));
      }],
    ];
    for (const [name, mutate] of cases) {
      const params = new URLSearchParams(signed.query);
      mutate(params);
      const res = await api(`/api/dl?${params.toString()}`);
      const json = await jsonBody(res);
      assert(res.status === 403 && json?.error?.code === 'bad_signature', `篡改 ${name}：期望 403 bad_signature，实际 HTTP ${res.status} ${json?.error?.code || ''}`);
    }
  });

  await test('校验：非 https -> 403 bad_protocol', async () => {
    await expectDlFail({ url: 'http://music.126.net/20261224/abc/xyz.flac' }, 403, 'bad_protocol', 'http 目标');
  });

  await test('校验：host 不在直连白名单（evil.com/b23.tv/163.com/music.126.net.evil.com）-> 403 host_not_allowed', async () => {
    for (const host of ['evil.com', 'b23.tv', '163.com', 'music.126.net.evil.com']) {
      await expectDlFail({ url: `https://${host}/a.flac` }, 403, 'host_not_allowed', `host=${host}`);
    }
  });

  await test('校验：userinfo -> 403 bad_userinfo', async () => {
    await expectDlFail({ url: 'https://user:pass@music.126.net/a.flac' }, 403, 'bad_userinfo', 'user:pass@');
    await expectDlFail({ url: 'https://user@music.126.net/a.flac' }, 403, 'bad_userinfo', 'user@');
  });

  await test('校验：端口 8443 -> 403 bad_port', async () => {
    await expectDlFail({ url: 'https://music.126.net:8443/a.flac' }, 403, 'bad_port', 'port=8443');
  });

  await test('校验：dl=0 -> 403 not_download', async () => {
    await expectDlFail({ dl: '0' }, 403, 'not_download', 'dl=0');
  });

  await test('校验：svc=bilibili -> 403 not_supported', async () => {
    await expectDlFail({ svc: 'bilibili', url: BILI_PROXY_TARGET + 'a.flac' }, 403, 'not_supported', 'svc=bilibili');
  });

  await test('校验：目标 URL 含 CR/LF 控制字符 -> 403 bad_target', async () => {
    const crlf = 'https://music.126.net/a.flac' + String.fromCharCode(13) + String.fromCharCode(10) + 'X-Injected: 1';
    const lf = 'https://music.126.net/a.flac' + String.fromCharCode(10) + 'X-Injected: 1';
    await expectDlFail({ url: crlf }, 403, 'bad_target', 'CRLF');
    await expectDlFail({ url: lf }, 403, 'bad_target', 'LF');
  });

  await test('校验：目标 URL 超过 8192 字符 -> 403 url_too_long', async () => {
    const longUrl = 'https://music.126.net/' + 'a'.repeat(8200);
    await expectDlFail({ url: longUrl }, 403, 'url_too_long', '超长 URL');
  });

  await test('方法：POST/PUT/DELETE /api/dl -> 405 method_not_allowed', async () => {
    const signed = buildSigned({ url: DIRECT_TARGET, exp: nowSec() + 3600 });
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await api(`/api/dl?${signed.query}`, { method });
      const json = await jsonBody(res);
      assert(res.status === 405, `${method}：期望 HTTP 405，实际 HTTP ${res.status}`);
      assert(json?.error?.code === 'method_not_allowed', `${method}：期望 method_not_allowed，实际 ${json?.error?.code || '(无)'}`);
    }
  });

  await test('direct 关闭：合法 GET -> 302 /api/proxy?<原 query>，且不记 redirect 统计', async () => {
    const before = await stableSnapshot();
    const signed = buildSigned({ url: PROXY_TARGET, exp: nowSec() + 3600, fn: 'song name+1.flac' });
    const res = await api(`/api/dl?${signed.query}`);
    await expectRedirect(res, `/api/proxy?${signed.query}`, 'direct 关闭 GET');
    await sleep(200);
    const after = await statsSnapshot();
    assert(statRow(after, 'netease', 'redirect').count === statRow(before, 'netease', 'redirect').count, `direct 关闭不应记 redirect：before=${statRow(before, 'netease', 'redirect').count}, after=${statRow(after, 'netease', 'redirect').count}`);
    assert(after.totals.downloads === before.totals.downloads, `direct 关闭不应增加 downloads：before=${before.totals.downloads}, after=${after.totals.downloads}`);
  });

  await test('direct 关闭：HEAD -> 302 /api/proxy?<原 query>，且不记统计', async () => {
    const before = await stableSnapshot();
    const signed = buildSigned({ url: PROXY_TARGET, exp: nowSec() + 3600 });
    const res = await api(`/api/dl?${signed.query}`, { method: 'HEAD' });
    await expectRedirect(res, `/api/proxy?${signed.query}`, 'direct 关闭 HEAD');
    await sleep(200);
    const after = await statsSnapshot();
    assert(statRow(after, 'netease', 'redirect').count === statRow(before, 'netease', 'redirect').count, 'HEAD 不应记 redirect');
    assert(after.totals.downloads === before.totals.downloads, 'HEAD 不应增加 downloads');
  });

  await test('/api/proxy 旧行为：坏签名仍返回 403 bad_signature', async () => {
    const signed = buildSigned({ url: PROXY_TARGET, exp: nowSec() + 3600, kind: 'audio', svc: 'netease' });
    const params = new URLSearchParams(signed.query);
    params.set('sig', '0'.repeat(64));
    const res = await api(`/api/proxy?${params.toString()}`);
    const json = await jsonBody(res);
    assert(res.status === 403, `期望 HTTP 403，实际 HTTP ${res.status}`);
    assert(json?.error?.code === 'bad_signature', `期望 bad_signature，实际 ${json?.error?.code || '(无)'}`);
  });

  await test('/api/proxy 旧行为：direct 关闭时网易云签名目标被接受（非 bad_signature）', async () => {
    const signed = buildSigned({ url: PROXY_TARGET, exp: nowSec() + 3600, kind: 'audio', svc: 'netease' });
    await assertProxyAccepted(`/api/proxy?${signed.query}`, 'direct 关闭 网易云 /api/proxy');
  });

  await test('/api/proxy 旧行为：B 站签名目标被接受（非 bad_signature）', async () => {
    const signed = buildSigned({ url: BILI_PROXY_TARGET + 'a.flac', exp: nowSec() + 3600, kind: 'video', svc: 'bilibili' });
    await assertProxyAccepted(`/api/proxy?${signed.query}`, 'B 站 /api/proxy');
  });

  await test('admin: 开启 netease.direct，/api/config 与后台 settings 同步为 true', async () => {
    const res = await setDirect(true);
    const json = await jsonBody(res);
    assert(res.ok && json?.ok, `POST /api/admin/settings 失败（HTTP ${res.status} ${json?.error?.code || ''}）`.trim());
    assert(json.data?.netease?.direct === true, `settings 返回 direct 期望 true，实际 ${JSON.stringify(json.data?.netease?.direct)}`);
    const cfg = await getConfig();
    assert(cfg.services.netease.direct === true, `/api/config direct 期望 true，实际 ${JSON.stringify(cfg.services.netease.direct)}`);
    const settingsRes = await api('/api/admin/settings', { cookie: adminCookie });
    const settingsJson = await jsonBody(settingsRes);
    assert(settingsRes.ok && settingsJson?.ok, `GET /api/admin/settings 失败（HTTP ${settingsRes.status}）`);
    assert(settingsJson.data?.netease?.direct === true, `后台 settings direct 期望 true，实际 ${JSON.stringify(settingsJson.data?.netease?.direct)}`);
  });

  await test('统计：direct 开启时 HEAD /api/dl 不记 redirect/downloads', async () => {
    const before = await stableSnapshot();
    const signed = buildSigned({ url: DIRECT_TARGET, exp: nowSec() + 3600 });
    const res = await api(`/api/dl?${signed.query}`, { method: 'HEAD' });
    await expectRedirect(res, DIRECT_TARGET, 'direct 开启 HEAD');
    await sleep(200);
    const after = await statsSnapshot();
    assert(statRow(after, 'netease', 'redirect').count === statRow(before, 'netease', 'redirect').count, 'HEAD 不应记 redirect');
    assert(after.totals.downloads === before.totals.downloads, 'HEAD 不应增加 downloads');
  });

  await test('direct 开启：合法 GET -> 302 Location 精确等于原始目标 URL（保留 +/=/%）', async () => {
    const signed = buildSigned({ url: DIRECT_TARGET, exp: nowSec() + 3600 });
    const res = await api(`/api/dl?${signed.query}`);
    await expectRedirect(res, DIRECT_TARGET, 'direct 开启 GET');
  });

  await test('统计：合法 GET 记 redirect（bytes=0、detail=audio:music.126.net、downloads+1）', async () => {
    const before = await stableSnapshot();
    const beforeRow = statRow(before, 'netease', 'redirect');
    const signed = buildSigned({ url: DIRECT_TARGET, exp: nowSec() + 3600 });
    const res = await api(`/api/dl?${signed.query}`);
    await expectRedirect(res, DIRECT_TARGET, '统计用 GET');
    const after = await waitForStat('netease', 'redirect', beforeRow.count + 1);
    const afterRow = statRow(after, 'netease', 'redirect');
    assert(afterRow.count === beforeRow.count + 1, `redirect 计数期望 +1：before=${beforeRow.count}, after=${afterRow.count}`);
    assert(afterRow.bytes === beforeRow.bytes, `redirect 不应累计字节：before=${beforeRow.bytes}, after=${afterRow.bytes}`);
    assert(after.totals.downloads === before.totals.downloads + 1, `downloads 期望 +1：before=${before.totals.downloads}, after=${after.totals.downloads}`);
    const recent = (after.recent || []).find((item) => item.service === 'netease' && item.action === 'redirect' && item.ok === true && item.detail === 'audio:music.126.net');
    assert(recent, 'recent 未找到 detail=audio:music.126.net 的 redirect 记录');
    if (typeof recent.bytes === 'number') {
      assert(recent.bytes === 0, `recent redirect bytes 期望 0，实际 ${recent.bytes}`);
    }
  });

  await test('统计：校验失败的 GET /api/dl 不记 redirect', async () => {
    const before = await stableSnapshot();
    const signed = buildSigned({ url: 'https://evil.com/a.flac', exp: nowSec() + 3600 });
    const res = await api(`/api/dl?${signed.query}`);
    const json = await jsonBody(res);
    assert(res.status === 403 && json?.error?.code === 'host_not_allowed', `期望 403 host_not_allowed，实际 HTTP ${res.status} ${json?.error?.code || ''}`);
    await sleep(200);
    const after = await statsSnapshot();
    assert(statRow(after, 'netease', 'redirect').count === statRow(before, 'netease', 'redirect').count, '校验失败不应记 redirect');
    assert(after.totals.downloads === before.totals.downloads, '校验失败不应增加 downloads');
  });

  await test('/api/proxy 旧行为：direct 开启后仍接受网易云签名目标（非 bad_signature）', async () => {
    const signed = buildSigned({ url: PROXY_TARGET, exp: nowSec() + 3600, kind: 'audio', svc: 'netease' });
    await assertProxyAccepted(`/api/proxy?${signed.query}`, 'direct 开启 网易云 /api/proxy');
  });

  await test('admin: 关闭 netease.direct，/api/config 同步为 false', async () => {
    const res = await setDirect(false);
    const json = await jsonBody(res);
    assert(res.ok && json?.ok, `POST /api/admin/settings 失败（HTTP ${res.status} ${json?.error?.code || ''}）`.trim());
    assert(json.data?.netease?.direct === false, `settings 返回 direct 期望 false，实际 ${JSON.stringify(json.data?.netease?.direct)}`);
    const cfg = await getConfig();
    assert(cfg.services.netease.direct === false, `/api/config direct 期望 false，实际 ${JSON.stringify(cfg.services.netease.direct)}`);
  });

  console.log('');
  console.log(`[summary] 共 ${results.length} 项，通过 ${results.length - failed} 项，失败 ${failed} 项`);
  if (failed > 0) {
    console.log('[summary] 失败项：');
    for (const item of results.filter((entry) => !entry.ok)) {
      console.log(`  - ${item.name}: ${item.message}`);
    }
  }
}

process.on('SIGINT', () => {
  cleanup().finally(() => process.exit(130));
});
process.on('SIGTERM', () => {
  cleanup().finally(() => process.exit(143));
});

let exitCode = 0;
try {
  await main();
  if (failed > 0) exitCode = 1;
} catch (error) {
  console.log(`FAIL  测试执行中断：${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  await cleanup();
}
process.exitCode = exitCode;
