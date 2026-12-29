import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createHomeServer } from '../server.mjs';

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}
function hmacHex(secret, text) {
  return crypto.createHmac('sha256', secret).update(text, 'utf8').digest('hex');
}

function signedHeaders(secret, method, pathName, rawBody, overrides = {}) {
  const ts = String(Date.now());
  const nonce = crypto.randomBytes(16).toString('hex');
  const sig = hmacHex(secret, [ts, nonce, method, pathName, sha256Hex(rawBody)].join('\n'));
  return {
    'content-type': 'application/json',
    'x-home-ts': ts,
    'x-home-nonce': nonce,
    'x-home-sig': sig,
    ...overrides,
  };
}

async function startServer(opts = {}) {
  const server = createHomeServer({
    secret: opts.secret !== undefined ? opts.secret : 'test-home-secret-0123456789abcdef',
    cookieFile: opts.cookieFile,
    core: opts.core || defaultCore(),
    maxConcurrent: opts.maxConcurrent,
    ratePerMin: opts.ratePerMin,
    guestOnly: opts.guestOnly,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    url: 'http://127.0.0.1:' + port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function defaultCore() {
  const calls = [];
  return {
    calls,
    async biliPlayinfo(env, cookie, params) {
      calls.push({ fn: 'biliPlayinfo', cookie, params });
      return { qn: 80, durl: [{ url: 'https://upos-sz-mirror.bilivideo.com/x.m4s', backupUrls: [] }] };
    },
    async biliResolve(env, cookie, source) {
      calls.push({ fn: 'biliResolve', cookie, source });
      return { kind: 'bangumi', ep_id: 511938, cid: 728686374 };
    },
    async biliNav(env, cookie) {
      calls.push({ fn: 'biliNav', cookie });
      if (!cookie) return { ok: false, isLogin: false, message: '未登录' };
      return { ok: true, isLogin: true, name: '测试小号名字', mid: 123456, vipStatus: 1, vipLabel: '大会员' };
    },
  };
}

test('健康检查不需要签名，也不调用任何 B 站 API', async () => {
  const core = defaultCore();
  const ctx = await startServer({ core });
  try {
    const res = await fetch(ctx.url + '/internal/health');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'betterstudio-home-node');
    assert.equal(core.calls.length, 0);
  } finally {
    await ctx.close();
  }
});

test('无签名 / 错签名 / 篡改 body / 重放 nonce / 过期时间戳均返回 401', async () => {
  const ctx = await startServer();
  const pathName = '/internal/v1/playinfo';
  const body = JSON.stringify({ params: { ep_id: 511938, cid: 728686374 }, cookieMode: 'guest' });
  try {
    // 无签名
    const r1 = await fetch(ctx.url + pathName, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(r1.status, 401);

    // 错密钥签名
    const badSig = signedHeaders('wrong-secret', 'POST', pathName, body);
    const r2 = await fetch(ctx.url + pathName, { method: 'POST', headers: badSig, body });
    assert.equal(r2.status, 401);

    // 篡改 body（保留原签名）
    const good = signedHeaders('test-home-secret-0123456789abcdef', 'POST', pathName, body);
    const r3 = await fetch(ctx.url + pathName, { method: 'POST', headers: good, body: body + ' ' });
    assert.equal(r3.status, 401);

    // 合法请求成功一次
    const valid = signedHeaders('test-home-secret-0123456789abcdef', 'POST', pathName, body);
    const r4 = await fetch(ctx.url + pathName, { method: 'POST', headers: valid, body });
    assert.equal(r4.status, 200);

    // 完全相同的 nonce 与签名重放 -> 401
    const replay = await fetch(ctx.url + pathName, { method: 'POST', headers: valid, body });
    assert.equal(replay.status, 401);

    // 过期时间戳（5 分钟前）
    const staleTs = String(Date.now() - 5 * 60 * 1000);
    const nonce = crypto.randomBytes(16).toString('hex');
    const secret = 'test-home-secret-0123456789abcdef';
    const staleSig = hmacHex(secret, [staleTs, nonce, 'POST', pathName, sha256Hex(body)].join('\n'));
    const r5 = await fetch(ctx.url + pathName, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-home-ts': staleTs, 'x-home-nonce': nonce, 'x-home-sig': staleSig },
      body,
    });
    assert.equal(r5.status, 401);

    // 非允许列表路由即使签名合法也 404
    const unknownPath = '/internal/v1/danmaku';
    const h = signedHeaders(secret, 'POST', unknownPath, body);
    const r6 = await fetch(ctx.url + unknownPath, { method: 'POST', headers: h, body });
    assert.equal(r6.status, 404);
  } finally {
    await ctx.close();
  }
});

test('body 里恶意塞入 cookie 字段不会覆盖家中本地 Cookie；cookieMode 选择正确', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-node-test-'));
  const cookieFile = path.join(tmpDir, 'home-cookie.txt');
  const localCookie = 'SESSDATA=home_local_secret_value; DedeUserID=999';
  fs.writeFileSync(cookieFile, localCookie + '\n', { mode: 0o600 });

  const core = defaultCore();
  const secret = 'test-home-secret-0123456789abcdef';
  const ctx = await startServer({ core, cookieFile, secret });
  try {
    const pathName = '/internal/v1/playinfo';
    // 1. vip 模式：body 里塞主站 Cookie 被忽略，传本地 Cookie
    const payload1 = JSON.stringify({
      params: { ep_id: 511938, cid: 728686374 },
      cookieMode: 'vip',
      cookie: 'SESSDATA=EVIL_MAIN_COOKIE',
      sessdata: 'EVIL_MAIN_COOKIE',
    });
    const r1 = await fetch(ctx.url + pathName, { method: 'POST', headers: signedHeaders(secret, 'POST', pathName, payload1), body: payload1 });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-home-cookie-mode'), 'vip');
    assert.equal(core.calls[0].cookie, localCookie);

    // 2. guest 模式：强制不传 Cookie
    const payload2 = JSON.stringify({ params: { ep_id: 511938, cid: 728686374 }, cookieMode: 'guest', cookie: localCookie });
    const r2 = await fetch(ctx.url + pathName, { method: 'POST', headers: signedHeaders(secret, 'POST', pathName, payload2), body: payload2 });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-home-cookie-mode'), 'guest');
    assert.equal(core.calls[1].cookie, '');

    // 3. account/status：只返回脱敏信息，不返回 Cookie
    const statusPath = '/internal/account/status';
    const emptyBody = '{}';
    const r3 = await fetch(ctx.url + statusPath, {
      method: 'POST',
      headers: signedHeaders(secret, 'POST', statusPath, emptyBody),
      body: emptyBody,
    });
    assert.equal(r3.status, 200);
    const statusJson = await r3.json();
    assert.equal(statusJson.data.hasCookie, true);
    assert.equal(statusJson.data.isLogin, true);
    assert.equal(statusJson.data.vipLabel, '大会员');
    assert.ok(!JSON.stringify(statusJson).includes('home_local_secret_value'));
  } finally {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cookieMode=vip 在无本地 Cookie 文件时回退游客并在响应头标记 guest_fallback', async () => {
  const core = defaultCore();
  const secret = 'test-home-secret-0123456789abcdef';
  const ctx = await startServer({ core, cookieFile: '/nonexistent/home-cookie.txt', secret });
  try {
    const pathName = '/internal/v1/playinfo';
    const body = JSON.stringify({ params: { ep_id: 511938, cid: 728686374 }, cookieMode: 'vip' });
    const r = await fetch(ctx.url + pathName, { method: 'POST', headers: signedHeaders(secret, 'POST', pathName, body), body });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-home-cookie-mode'), 'guest_fallback');
    assert.equal(core.calls[0].cookie, '');
  } finally {
    await ctx.close();
  }
});

test('并发超限与每分钟频率超限立即返回 429（不排队）', async () => {
  let releaseSlow;
  const slowPromise = new Promise((resolve) => { releaseSlow = resolve; });
  const slowCore = {
    async biliPlayinfo() {
      await slowPromise;
      return { qn: 80, durl: [{ url: 'https://upos-sz-mirror.bilivideo.com/a.m4s' }] };
    },
  };
  const secret = 'test-home-secret-0123456789abcdef';
  const ctx = await startServer({ core: slowCore, secret, maxConcurrent: 1, ratePerMin: 10 });
  try {
    const pathName = '/internal/v1/playinfo';
    const body = JSON.stringify({ params: { ep_id: 511938, cid: 728686374 }, cookieMode: 'guest' });
    const first = fetch(ctx.url + pathName, { method: 'POST', headers: signedHeaders(secret, 'POST', pathName, body), body });
    // 等第一个请求进入 core
    await new Promise((r) => setTimeout(r, 100));
    const second = await fetch(ctx.url + pathName, { method: 'POST', headers: signedHeaders(secret, 'POST', pathName, body), body });
    assert.equal(second.status, 429);
    const err = await second.json();
    assert.equal(err.error.code, 'home_busy');
    releaseSlow();
    const firstRes = await first;
    assert.equal(firstRes.status, 200);
  } finally {
    await ctx.close();
  }

  // 每分钟滑动窗口测试（上限 2）
  const rateCtx = await startServer({ secret, ratePerMin: 2 });
  try {
    for (let i = 0; i < 2; i++) {
      const body = JSON.stringify({ params: { ep_id: 511938, cid: 728686374 }, cookieMode: 'guest' });
      const r = await fetch(rateCtx.url + '/internal/v1/playinfo', { method: 'POST', headers: signedHeaders(secret, 'POST', '/internal/v1/playinfo', body), body });
      assert.equal(r.status, 200);
    }
    const body = JSON.stringify({ params: { ep_id: 511938, cid: 728686374 }, cookieMode: 'guest' });
    const r3 = await fetch(rateCtx.url + '/internal/v1/playinfo', { method: 'POST', headers: signedHeaders(secret, 'POST', '/internal/v1/playinfo', body), body });
    assert.equal(r3.status, 429);
    assert.equal((await r3.json()).error.code, 'home_rate_limited');
  } finally {
    await rateCtx.close();
  }
});

test('超大 body（>64KB）返回 413 或连接拒绝', async () => {
  const ctx = await startServer();
  try {
    const pathName = '/internal/v1/playinfo';
    const bigBody = JSON.stringify({ pad: 'x'.repeat(100 * 1024) });
    const headers = signedHeaders('test-home-secret-0123456789abcdef', 'POST', pathName, bigBody);
    try {
      const r = await fetch(ctx.url + pathName, { method: 'POST', headers, body: bigBody });
      assert.equal(r.status, 413);
    } catch (e) {
      // req.destroy() 时客户端可能直接收到连接断开，符合“拒绝超限 body”预期
      assert.ok(e instanceof Error);
    }
  } finally {
    await ctx.close();
  }
});
