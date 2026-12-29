import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-home-test-'));

let biliDirect;
let homeResolver;
let biliService;
let dlRoute;
let biliRoutes;
let signLib;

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
    PROXY_SECRET: 'test-proxy-secret-for-hmac',
    KV: makeKv(),
    STATS: {
      idFromName: () => ({}),
      get: () => ({ fetch: async () => new Response('{"ok":true}') }),
    },
    ...overrides,
  };
}

const noCtx = { waitUntil() {} };

before(async () => {
  const esbuild = await import(path.join(root, 'node_modules/esbuild/lib/main.js'));
  const entries = {
    'bili-direct': 'src/lib/bili-direct.ts',
    'home-resolver': 'src/lib/home-resolver.ts',
    'bilibili-service': 'src/services/bilibili.ts',
    'dl-route': 'src/routes/dl.ts',
    'bili-route': 'src/routes/bilibili.ts',
    'sign': 'src/lib/sign.ts',
    'bili-relay': 'src/lib/bili-relay.ts',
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
  biliDirect = await import(pathToFileURL(path.join(tmp, 'bili-direct.mjs')).href);
  homeResolver = await import(pathToFileURL(path.join(tmp, 'home-resolver.mjs')).href);
  biliService = await import(pathToFileURL(path.join(tmp, 'bilibili-service.mjs')).href);
  dlRoute = await import(pathToFileURL(path.join(tmp, 'dl-route.mjs')).href);
  biliRoutes = await import(pathToFileURL(path.join(tmp, 'bili-route.mjs')).href);
  signLib = await import(pathToFileURL(path.join(tmp, 'sign.mjs')).href);
  globalThis.__biliRelayTest = await import(pathToFileURL(path.join(tmp, 'bili-relay.mjs')).href);
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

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
});

test('biliFetch：relay 返回 -10403 带 x-bili-relay 不视为 infra；412 不触发直连回退；relay 无标识 502 回退直连', async () => {
  const relayLib = globalThis.__biliRelayTest;
  const origFetch = globalThis.fetch;
  const calls = [];
  try {
    // 1) 412 上游风控：不应回退直连硬撞
    calls.length = 0;
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return new Response('risk', { status: 412, headers: { 'x-bili-relay': 'edgeone' } });
    };
    const r412 = await relayLib.biliFetch(makeEnv({ BILI_RELAY_URL: 'https://relay.example' }), 'https://api.bilibili.com/test', {}, 1000);
    assert.equal(r412.status, 412);
    assert.equal(calls.length, 1);
    assert.equal(relayLib.isRelayInfraFailure(r412), false);

    // 2) relay 自身 fail() 返回的 502（无 x-bili-relay: edgeone）：回退直连一次
    calls.length = 0;
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).startsWith('https://relay.example')) {
        return new Response('{"error":"upstream fetch failed"}', { status: 502 });
      }
      return new Response('{"code":0}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const r502 = await relayLib.biliFetch(makeEnv({ BILI_RELAY_URL: 'https://relay.example' }), 'https://api.bilibili.com/test', {}, 1000);
    assert.equal(r502.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1], 'https://api.bilibili.com/test');

    // 3) 412 经 relay 走到 biliPlayinfo（番剧）时抛结构化 bilibili_risk，HTTP 502 且 httpStatus=412
    globalThis.fetch = async (url) => {
      if (String(url).includes('finger/spi')) {
        return new Response(JSON.stringify({ code: 0, data: { b_3: 'b3' } }), { status: 200, headers: { 'x-bili-relay': 'edgeone' } });
      }
      return new Response('', { status: 412, headers: { 'x-bili-relay': 'edgeone' } });
    };
    await assert.rejects(
      biliService.biliPlayinfo(makeEnv({ BILI_RELAY_URL: 'https://relay.example' }), '', { kind: 'bangumi', ep_id: 511938, cid: 728686374 }),
      (err) => {
        assert.equal(err.code, 'bilibili_risk');
        assert.equal(err.kind, 'risk');
        assert.equal(err.httpStatus, 412);
        assert.equal(err.retryable, false);
        return true;
      },
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('ep511938 实测场景：海外 relay 返回 -10403 映射为 bilibili_region；无家中时 x-biz-code=-10403、x-error-kind=region', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      assert.ok(u.startsWith('https://relay.example/api/relay'), '只允许经 relay 请求，不应直连: ' + u);
      const target = u; // 从 header 无法取，统一 SPI 返回 buvid，其余返回 -10403
      return new Response(JSON.stringify({ code: -10403, message: '抱歉您所在地区不可观看！' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-bili-relay': 'edgeone' },
      });
    };
    const env = makeEnv({ BILI_RELAY_URL: 'https://relay.example' });
    const req = new Request('https://site.example/api/bilibili/playinfo?kind=bangumi&ep_id=511938&cid=728686374');
    const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('x-biz-code'), '-10403');
    assert.equal(res.headers.get('x-error-kind'), 'region');
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'bilibili_region');
    assert.equal(body.error.message, '抱歉您所在地区不可观看！');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('集成测试：Worker home-resolver HMAC 与家中 server.mjs 互通，并完成 -10403 → 家中回退 → /api/dl 302 直连', async () => {
  const { createHomeServer } = await import(pathToFileURL(path.join(root, 'home-node/server.mjs')).href);
  const cookieDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-home-cookie-'));
  const cookieFile = path.join(cookieDir, 'home-cookie.txt');
  fs.writeFileSync(cookieFile, 'SESSDATA=LOCAL_HOME_VIP_SESSDATA; DedeUserID=888', { mode: 0o600 });

  const seen = [];
  const homeCore = {
    async biliPlayinfo(env, cookie, params) {
      seen.push({ fn: 'playinfo', cookie, params });
      return {
        qn: 80,
        qualityLabel: '1080P 高清',
        dash: { video: [], audio: [] },
        durl: [{
          url: 'https://upos-sz-mirror.bilivideo.com/upgcxcode/728686374/test.m4s?os=upos&oi=12345',
          backupUrls: [],
          size: 1234,
        }],
      };
    },
    async biliResolve(env, cookie, source) {
      return { kind: 'bangumi', title: '王朝 2', ep_id: 511938, cid: 728686374 };
    },
  };
  const server = createHomeServer({ secret: 'shared-home-hmac-secret-abcdef0123456789', cookieFile, core: homeCore });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const homeUrl = 'http://127.0.0.1:' + server.address().port;

  try {
    const settings = JSON.stringify({
      bilibili: { enabled: true, defaultQn: 80, proxyUrl: '', biliDirect: true, homeNode: { enabled: true } },
    });
    const kv = makeKv({ settings });
    const env = makeEnv({
      KV: kv,
      HOME_TUNNEL_URL: homeUrl,
      HOME_TUNNEL_SECRET: 'shared-home-hmac-secret-abcdef0123456789',
      HOME_ACCESS_CLIENT_ID: 'access-id.example',
      HOME_ACCESS_CLIENT_SECRET: 'access-secret-value',
      BILI_RELAY_URL: 'https://relay.example',
    });

    homeResolver.resetHomeMemoryCache();
    // 1) 直接验证健康检查与 HMAC 调用
    const health = await homeResolver.checkHomeHealth(env, { force: true });
    assert.equal(health.ok, true);
    assert.equal(kv.store.has('home:health'), true);

    const directPlay = await homeResolver.callHomePlayinfo(env, {
      params: { ep_id: 511938, cid: 728686374, kind: 'bangumi', qn: 80, format: 'dash' },
      cookieMode: 'vip',
      opId: 'op-integration-1',
    });
    assert.equal(directPlay.resolvedBy, 'home');
    assert.equal(seen[0].cookie, 'SESSDATA=LOCAL_HOME_VIP_SESSDATA; DedeUserID=888');

    // 2) 完整 Worker 路由：海外 -10403 → 自动回退家中（vip 模式）→ 返回 resolvedBy='home' 且签发本站 proxyUrl 与 directUrl
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const u = String(input && input.url ? input.url : input);
      if (u.startsWith('https://relay.example/')) {
        return new Response(JSON.stringify({ code: -10403, message: '抱歉您所在地区不可观看！' }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-bili-relay': 'edgeone' },
        });
      }
      // 其余（到本地家中 Tunnel http://127.0.0.1:...）放行真实 fetch
      return origFetch(input, init);
    };
    try {
      const req = new Request('https://site.example/api/bilibili/playinfo?kind=bangumi&ep_id=511938&cid=728686374&qn=80');
      const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.data.resolvedBy, 'home');
      assert.equal(body.data.durl.length, 1);
      assert.ok(body.data.durl[0].proxyUrl.startsWith('/api/proxy?'));
      assert.ok(body.data.durl[0].directUrl.startsWith('/api/dl?'));

      // 用返回的 directUrl 请求本站 /api/dl，验证 biliDirect=true 下 302 跳白名单 B 站 CDN
      const dlUrl = new URL('https://site.example' + body.data.durl[0].directUrl);
      const dlRes = await dlRoute.handleDlRoutes(new Request(dlUrl.toString()), env, noCtx, dlUrl);
      assert.equal(dlRes.status, 302);
      assert.equal(dlRes.headers.get('location'), 'https://upos-sz-mirror.bilivideo.com/upgcxcode/728686374/test.m4s?os=upos&oi=12345');
      assert.equal(dlRes.headers.get('referrer-policy'), 'no-referrer');
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(cookieDir, { recursive: true, force: true });
  }
});

test('熔断器与 cookieMode 风控冷却：连续 3 次 Tunnel infra 失败熔断 60s；连续 2 次家中 412/-352 只冷却对应 mode 不熔断 Tunnel', async () => {
  const { createHomeServer } = await import(pathToFileURL(path.join(root, 'home-node/server.mjs')).href);
  let riskTimes = 0;
  const riskCore = {
    async biliPlayinfo(env, cookie) {
      riskTimes++;
      throw {
        status: 502,
        code: 'bilibili_risk',
        message: '请求被 B 站风控拦截，请稍后重试',
        biliCode: -352,
        kind: 'risk',
        httpStatus: 412,
      };
    },
  };
  const server = createHomeServer({ secret: 'risk-secret', core: riskCore });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const kv = makeKv();
    const env = makeEnv({ KV: kv, HOME_TUNNEL_URL: base, HOME_TUNNEL_SECRET: 'risk-secret' });
    homeResolver.resetHomeMemoryCache();
    await homeResolver.checkHomeHealth(env, { force: true });
    await assert.rejects(homeResolver.callHomePlayinfo(env, { params: { ep_id: 1, cid: 2 }, cookieMode: 'vip' }));
    assert.equal(await homeResolver.isCookieModeCoolingDown(env, 'vip'), false);
    await assert.rejects(homeResolver.callHomePlayinfo(env, { params: { ep_id: 1, cid: 2 }, cookieMode: 'vip' }));
    // 连续 2 次后 vip mode 冷却，guest 不冷却，Tunnel 本身不熔断
    assert.equal(await homeResolver.isCookieModeCoolingDown(env, 'vip'), true);
    assert.equal(await homeResolver.isCookieModeCoolingDown(env, 'guest'), false);
    assert.equal(await homeResolver.isHomeCircuitOpen(env), false);
    assert.ok(kv.store.has('home:cookie-cooldown:vip'));

    // Tunnel 断线（指向无人监听端口）连续 3 次 → 熔断
    const deadEnv = makeEnv({ KV: makeKv(), HOME_TUNNEL_URL: 'http://127.0.0.1:1', HOME_TUNNEL_SECRET: 'risk-secret' });
    homeResolver.resetHomeMemoryCache();
    for (let i = 0; i < 3; i++) {
      await assert.rejects(homeResolver.callHomePlayinfo(deadEnv, { params: { ep_id: 1, cid: 2 }, cookieMode: 'guest' }));
    }
    assert.equal(await homeResolver.isHomeCircuitOpen(deadEnv), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
