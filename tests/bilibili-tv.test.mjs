import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-tv-test-'));

// 去水印解析（TV 端）测试：签名向量 / 直链分类 / sign 7-8 段兼容 / /api/dl / proxyFetch / 路由 / admin / aria2。
// 与 tests/api-relay.test.mjs 同款做法：esbuild 把 src/**.ts 打包到 os.tmpdir() 再加载。
// 家宽节点（home-node / HOME_* / settings.bilibili.homeNode）已在 v6 整体删除，本文件不再有任何回退用例。

const PROXY_SECRET = 'test-proxy-secret-for-hmac';
const TV_UA =
  'Mozilla/5.0 BiliTV/1.9.0.2 os/android model/HEY2-W09 mobi_app/android_tv_yst ' +
  'build/109002 channel/master innerVer/109002 osVer/14 network/0';
const TV_APPKEY = '4409e2ce8ffd12b8';
const TV_APPSEC = '59b43e04ad6965f34319062b478f83dd';
const TV_BUVID = 'XX7B26E7A06B34127B68A2600762DF234BEC0';
const TV_GUEST_ACCESS_KEY = '643f5d6131c36d553566c370a0848a11';

let biliTv;
let signLib;
let cryptoLib;
let biliDirect;
let dlRoute;
let proxyLib;
let upstreamLib;
let biliRoutes;
let adminRoutes;
let authLib;
let appModule;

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
    STATS: {
      idFromName: () => ({}),
      get: () => ({ fetch: async () => new Response('{"ok":true}') }),
    },
    ASSETS: { fetch: async () => new Response('asset', { status: 200 }) },
    ...overrides,
  };
}

const noCtx = { waitUntil() {} };

function md5Hex(text) {
  return createHash('md5').update(text).digest('hex');
}

// init.body 可能是字符串、URLSearchParams 或 Uint8Array（biliFetch 会把 POST 表单转成字节），统一解码成文本。
function bodyText(body) {
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return String(body);
}

function jsonResponse(payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

// 临时替换 globalThis.fetch，捕获上游请求（URL + 头 + body）。
async function withStubFetch(handler, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input && input.url ? input.url : input);
    const headers = new Headers((init && init.headers) || undefined);
    const call = { url, method: (init && init.method) || 'GET', headers, body: init && init.body };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

// 浏览器模块（downloads.js）打包加载：把 /assets/ 映射到 public/assets。
async function loadBrowserModule(relPath) {
  const esbuild = await import(path.join(root, 'node_modules/esbuild/lib/main.js'));
  const result = await esbuild.build({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'public-assets-test',
      setup(b) {
        b.onResolve({ filter: /^\/assets\// }, (args) => ({ path: path.join(root, 'public', args.path.replace(/^\/+/, '')) }));
      },
    }],
  });
  const dir = fs.mkdtempSync(path.join(tmp, 'browser-'));
  const file = path.join(dir, 'mod.mjs');
  fs.writeFileSync(file, result.outputFiles[0].contents);
  return import(pathToFileURL(file).href);
}

function installDomStubs() {
  if (!globalThis.matchMedia) globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.location = globalThis.location || { origin: 'https://studio.sumuxi.cfd', href: 'https://studio.sumuxi.cfd/' };
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.window = globalThis.window || {};
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
  globalThis.window.dispatchEvent = globalThis.window.dispatchEvent || (() => true);
  globalThis.CustomEvent = globalThis.CustomEvent || class CustomEvent { constructor(type, init) { this.type = type; this.detail = (init && init.detail) || null; } };
  if (!globalThis.document) {
    globalThis.document = {
      documentElement: { dataset: {} },
      body: { appendChild() {} },
      createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {}, remove() {}, click() {} }),
      createTreeWalker: () => ({ nextNode: () => null }),
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      addEventListener() {},
    };
  }
}

before(async () => {
  const esbuild = await import(path.join(root, 'node_modules/esbuild/lib/main.js'));
  const entries = {
    'bili-tv': 'src/lib/bili-tv.ts',
    'sign': 'src/lib/sign.ts',
    'crypto': 'src/lib/crypto.ts',
    'bili-direct': 'src/lib/bili-direct.ts',
    'dl-route': 'src/routes/dl.ts',
    'proxy-lib': 'src/lib/proxy.ts',
    'upstream': 'src/lib/upstream.ts',
    'bili-route': 'src/routes/bilibili.ts',
    'admin-route': 'src/routes/admin.ts',
    'auth': 'src/auth.ts',
    'app': 'src/index.ts',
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
  biliTv = await load('bili-tv');
  signLib = await load('sign');
  cryptoLib = await load('crypto');
  biliDirect = await load('bili-direct');
  dlRoute = await load('dl-route');
  proxyLib = await load('proxy-lib');
  upstreamLib = await load('upstream');
  biliRoutes = await load('bili-route');
  adminRoutes = await load('admin-route');
  authLib = await load('auth');
  appModule = await load('app');
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ===== 1. TV 签名 ===== //

test('tvSignedQuery：固定参数 + 固定 ts 与参考实现（bili-tv-demo/server/bili.mjs）逐字节一致', () => {
  const cfg = biliTv.tvConfig();
  assert.equal(cfg.appkey, TV_APPKEY);
  assert.equal(cfg.appsec, TV_APPSEC);
  assert.equal(cfg.buvid, TV_BUVID);
  assert.equal(cfg.accessKey, TV_GUEST_ACCESS_KEY);
  // env 覆盖优先
  const custom = biliTv.tvConfig({ BILI_TV_APPKEY: 'k1', BILI_TV_APPSEC: 's1', BILI_TV_ACCESS_KEY: 'a1' });
  assert.equal(custom.appkey, 'k1');
  assert.equal(custom.appsec, 's1');
  assert.equal(custom.accessKey, 'a1');

  // 参考实现 signedQuery({appkey,build,mobi_app,platform,fourk,ts:1700000000}) 的输出（已实测核对）。
  const expected = 'appkey=' + TV_APPKEY + '&build=109002&fourk=1&mobi_app=android_tv_yst&platform=android&ts=1700000000&sign=3d727d626d6c2f7933203914b91ecf70';
  const params = { ...biliTv.tvCommonParams(cfg), ts: 1700000000 };
  assert.deepEqual(biliTv.tvCommonParams(cfg), {
    appkey: TV_APPKEY, build: '109002', mobi_app: 'android_tv_yst', platform: 'android', fourk: '1',
  });
  assert.equal(biliTv.tvSignedQuery(params, cfg.appsec), expected);
  // 不传 appsec 时用内置默认（与参考实现同一个 appsec）
  assert.equal(biliTv.tvSignedQuery(params), expected);
  // 独立复算：sign = md5(sortedQuery + appsec)
  const query = expected.split('&sign=')[0];
  assert.equal(expected.slice(-32), md5Hex(query + TV_APPSEC));
});

test('tvSignedQuery：ts 自动补、undefined/null 按空串参与签名、keys 升序且 encodeURIComponent', () => {
  const before = Math.floor(Date.now() / 1000);
  const signed = biliTv.tvSignedQuery({ b: 'x y/z', a: undefined, c: null });
  const after = Math.floor(Date.now() / 1000);
  const [query, sign] = [signed.slice(0, signed.lastIndexOf('&sign=')), signed.slice(signed.lastIndexOf('&sign=') + 6)];
  assert.ok(query.startsWith('a=&b=x%20y%2Fz&c=&ts='), '空值按键参与签名、key 升序、encodeURIComponent: ' + query);
  const ts = Number(query.slice('a=&b=x%20y%2Fz&c=&ts='.length));
  assert.ok(Number.isInteger(ts) && ts >= before && ts <= after, 'ts 应为当前 unix 秒: ' + ts);
  assert.equal(sign, md5Hex(query + TV_APPSEC));
  // 显式 ts 不被覆盖
  const fixed = biliTv.tvSignedQuery({ a: '1', ts: '1700000000' });
  assert.ok(fixed.includes('&ts=1700000000&sign='));
});

test('UA_TV / TV 域名常量与参考实现一致', () => {
  assert.equal(biliTv.UA_TV, TV_UA);
  assert.equal(biliTv.TV_HOST, 'https://api.snm0516.aisee.tv');
  assert.equal(biliTv.TV_PASSPORT_HOST, 'https://passport.snm0516.aisee.tv');
  const device = biliTv.tvPlayurlDeviceParams();
  assert.equal(device.model, 'HEY2-W09');
  assert.equal(device.brand, 'HONOR');
  assert.equal(device.build_sn, '33502408');
});

// ===== 2. 直链分类 ===== //

test('isProxyableTvUrl：只有 host 命中 B 站白名单且端口 ∈ {80,443}（端口空串）才算 A 类可代理', () => {
  // A 类：域名 + 默认端口（URL.port 为空串）
  assert.equal(biliTv.isProxyableTvUrl('http://x.bilivideo.com/upgcxcode/1/2/3.m4s?e=abc'), true);
  assert.equal(biliTv.isProxyableTvUrl('http://x.bilivideo.com:80/upgcxcode/1/2/3.m4s'), true);
  assert.equal(biliTv.isProxyableTvUrl('https://upos-sz-mirror.bilivideo.com:443/upgcxcode/1.m4s'), true);
  // B 类：IP 节点带 8000/4480 端口 → 不可代理
  assert.equal(biliTv.isProxyableTvUrl('http://1.2.3.4:8000/upgcxcode/1.m4s'), false);
  assert.equal(biliTv.isProxyableTvUrl('http://x.bilivideo.com:4480/upgcxcode/1.m4s'), false);
  assert.equal(biliTv.isProxyableTvUrl('http://x.mountaintoys.cn:4480/upgcxcode/1.m4s'), false);
  assert.equal(biliTv.isProxyableTvUrl('http://x.bilivideo.com:8080/upgcxcode/1.m4s'), false);
  // 域名不在白名单 / 非法输入
  assert.equal(biliTv.isProxyableTvUrl('https://evil.example/upgcxcode/1.m4s'), false);
  assert.equal(biliTv.isProxyableTvUrl('ftp://x.bilivideo.com/upgcxcode/1.m4s'), false);
  assert.equal(biliTv.isProxyableTvUrl(''), false);
  assert.equal(biliTv.isProxyableTvUrl('not a url'), false);
  assert.equal(biliTv.isProxyableTvUrl(null), false);
});

test('pickTvProxyableUrl / pickTvDirectUrl：主链非 A 时从 backup 挑 A；直链 A 优先否则按 baseUrl → backupUrls', () => {
  const aUrl = 'http://upos-sz-mirror.bilivideo.com/upgcxcode/1.m4s';
  const bUrl = 'http://1.2.3.4:8000/upgcxcode/1.m4s';
  const cUrl = 'http://x.mountaintoys.cn:4480/upgcxcode/1.m4s';
  const stream = { baseUrl: bUrl, backupUrls: [cUrl, aUrl] };
  assert.equal(biliTv.pickTvProxyableUrl(stream), aUrl, '主链非 A 时应从 backupUrls 里挑 A 类');
  assert.equal(biliTv.pickTvDirectUrl(stream), aUrl, '直链 A 类优先');
  assert.equal(biliTv.pickTvProxyableUrl({ baseUrl: aUrl, backupUrls: [bUrl] }), aUrl);
  assert.equal(biliTv.pickTvProxyableUrl({ baseUrl: bUrl, backupUrls: [cUrl] }), '');
  assert.equal(biliTv.pickTvProxyableUrl({}), '');
  assert.equal(biliTv.pickTvProxyableUrl(null), '');
  assert.equal(biliTv.pickTvDirectUrl({ baseUrl: bUrl }), bUrl, '无 A 类时退回 baseUrl');
  assert.equal(biliTv.pickTvDirectUrl({ baseUrl: cUrl, backupUrls: [bUrl] }), cUrl, '无 A 类时按 baseUrl 顺序');
  assert.equal(biliTv.pickTvDirectUrl({ baseUrl: '', backupUrls: [cUrl] }), cUrl);
  assert.equal(biliTv.pickTvDirectUrl({}), '');
});

// ===== 3. sign.ts 7 段 / 8 段兼容 ===== //

test('sign.ts：老 7 段 Web 链接验签通过（src=undefined）；TV 8 段验签 src=tv；手加 &src=tv 不提权', async () => {
  const env = makeEnv();
  const webUrl = 'https://upos-sz-mirror.bilivideo.com/upgcxcode/1/2/3.m4s?e=abc';
  const webSigned = await signLib.signProxyUrl(env, {
    url: webUrl, service: 'bilibili', kind: 'video', filename: 'a.m4s', download: true,
  });
  assert.ok(webSigned.startsWith('/api/proxy?'), webSigned);
  assert.equal(webSigned.includes('src=tv'), false, 'Web 签名链接不应带 src=tv');
  const webTarget = await signLib.verifyProxyUrl(env, new URL('https://site.example' + webSigned));
  assert.equal(webTarget.src, undefined);
  assert.equal(webTarget.url, webUrl);
  assert.equal(webTarget.download, true);
  assert.equal(webTarget.service, 'bilibili');

  // 给老 7 段链接手加 &src=tv：签名仍按 7 段校验通过，但 src 必须保持 undefined（不能提权成 TV 分支）
  const forged = await signLib.verifyProxyUrl(env, new URL('https://site.example' + webSigned + '&src=tv'));
  assert.ok(forged, '老 7 段链接加 src 参数后仍应验签通过（按 Web 处理）');
  assert.equal(forged.src, undefined, 'query 里的 src 参数不可信，src 只能由签名决定');

  // TV 8 段
  const tvUrl = 'http://1.2.3.4:8000/upgcxcode/1/2/3.m4s?e=abc';
  const tvSigned = await signLib.signProxyUrl(env, {
    url: tvUrl, service: 'bilibili', kind: 'video', filename: 'a.m4s', download: true, src: 'tv',
  });
  assert.ok(tvSigned.includes('src=tv'));
  const tvTarget = await signLib.verifyProxyUrl(env, new URL('https://site.example' + tvSigned));
  assert.equal(tvTarget.src, 'tv');
  assert.equal(tvTarget.url, tvUrl);

  // 篡改 query → 验签失败
  const tampered = tvSigned.replace('dl=1', 'dl=0');
  assert.notEqual(tampered, tvSigned);
  assert.equal(await signLib.verifyProxyUrl(env, new URL('https://site.example' + tampered)), null);
  // 篡改 sig
  const badSig = tvSigned.replace(/sig=[0-9a-f]{8}/, 'sig=00000000');
  assert.equal(await signLib.verifyProxyUrl(env, new URL('https://site.example' + badSig)), null);

  // 过期：手拼一份 exp 已过去的 7 段签名
  const pastExp = Math.floor(Date.now() / 1000) - 30;
  const u = cryptoLib.base64UrlEncode(webUrl);
  const payload = [u, String(pastExp), '1', 'a.m4s', 'video', 'bilibili', ''].join('|');
  const sig = await cryptoLib.hmacSha256Hex(PROXY_SECRET, payload);
  const expired = `/api/proxy?u=${u}&exp=${pastExp}&dl=1&fn=a.m4s&kind=video&svc=bilibili&sig=${sig}`;
  assert.equal(await signLib.verifyProxyUrl(env, new URL('https://site.example' + expired)), null, '过期链接必须返回 null');
  // 同一份（未过期）载荷可验签通过
  const futureExp = Math.floor(Date.now() / 1000) + 600;
  const futurePayload = [u, String(futureExp), '1', 'a.m4s', 'video', 'bilibili', ''].join('|');
  const futureSig = await cryptoLib.hmacSha256Hex(PROXY_SECRET, futurePayload);
  const fresh = `/api/proxy?u=${u}&exp=${futureExp}&dl=1&fn=a.m4s&kind=video&svc=bilibili&sig=${futureSig}`;
  const freshTarget = await signLib.verifyProxyUrl(env, new URL('https://site.example' + fresh));
  assert.equal(freshTarget.src, undefined);
  assert.equal(freshTarget.url, webUrl);
});

test('directUrlFromProxyUrl：/api/proxy → /api/dl 后同一份 query 仍验签为 tv', async () => {
  const env = makeEnv();
  const tvUrl = 'http://upos-sz-mirror.bilivideo.com/upgcxcode/1/2/3.m4s?e=abc';
  const signed = await signLib.signProxyUrl(env, {
    url: tvUrl, service: 'bilibili', kind: 'video', filename: 'a.m4s', download: true, src: 'tv',
  });
  const direct = signLib.directUrlFromProxyUrl(signed);
  assert.ok(direct.startsWith('/api/dl?'), direct);
  assert.equal(direct.slice('/api/dl'.length), signed.slice('/api/proxy'.length));
  const verified = await signLib.verifyProxyUrl(env, new URL('https://site.example' + direct));
  assert.equal(verified.src, 'tv');
  assert.equal(verified.url, tvUrl);
  assert.equal(verified.download, true);
  // 非 /api/proxy 的字符串原样返回
  assert.equal(signLib.directUrlFromProxyUrl('https://example.com/a.m4s'), 'https://example.com/a.m4s');
  assert.equal(signLib.directUrlFromProxyUrl('/api/proxy'), '/api/dl');
});

// ===== 4. isTvDirectTarget / isPublicIpv4 ===== //

test('isPublicIpv4：放行公网段，拒绝私网/环回/CGNAT/链路本地/组播/保留与非法写法', () => {
  for (const host of ['1.2.3.4', '8.8.8.8', '203.0.113.9', '100.63.255.255', '100.128.0.1', '172.15.0.1', '172.32.0.1', '192.167.0.1', '192.169.0.1', '223.255.255.255']) {
    assert.equal(biliDirect.isPublicIpv4(host), true, host + ' 应放行');
  }
  for (const host of [
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.254',
    '127.0.0.1', '127.1.1.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.168.0.1', '192.168.1.5', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
    'example.com', '1.2.3', '1.2.3.4.5', '1.2.3.256', '01.2.3.4', '',
  ]) {
    assert.equal(biliDirect.isPublicIpv4(host), false, JSON.stringify(host) + ' 应拒绝');
  }
});

test('isTvDirectTarget：端口/路径/主机三重校验（bilivideo.com 或公网 IPv4；IPv6 字面量拒绝）', () => {
  const ok = [
    'http://upos-sz-mirror.bilivideo.com/upgcxcode/1/2/3.m4s?e=abc',
    'https://upos-sz-mirror.bilivideo.com:443/upgcxcode/1.m4s',
    'http://x.bilivideo.com:80/upgcxcode/1.m4s',
    'http://1.2.3.4:8000/upgcxcode/1/2/3.m4s',
    'http://1.2.3.4:4480/upgcxcode/1/2/3.m4s',
    'http://upos-hz-mirrorakam.akamaized.net/upgcxcode/1.m4s',
  ];
  for (const url of ok) {
    assert.equal(biliDirect.isTvDirectTarget(new URL(url)), true, url + ' 应放行');
  }
  const denied = [
    'http://1.2.3.4:8080/upgcxcode/1.m4s', // 端口不在白名单
    'http://upos-sz-mirror.bilivideo.com:8443/upgcxcode/1.m4s',
    'http://192.168.1.5:8000/upgcxcode/1.m4s', // 私网
    'http://10.0.0.8:8000/upgcxcode/1.m4s',
    'http://172.16.0.9:8000/upgcxcode/1.m4s',
    'http://127.0.0.1:8000/upgcxcode/1.m4s', // 环回
    'http://169.254.169.254/upgcxcode/1.m4s', // 链路本地
    'http://100.64.0.1:8000/upgcxcode/1.m4s', // CGNAT
    'http://224.0.0.1:8000/upgcxcode/1.m4s', // 组播
    'http://[2001:db8::1]:8000/upgcxcode/1.m4s', // IPv6 字面量
    'http://[::1]:8000/upgcxcode/1.m4s',
    'http://x.bilivideo.com/v1/resource/abc', // 无 /upgcxcode/
    'http://x.mountaintoys.cn:4480/upgcxcode/1.m4s', // PCDN 不在直连白名单
    'http://upos.edge.mountaintoys.cn/upgcxcode/1.m4s',
    'https://evil.example/upgcxcode/1.m4s',
    'https://evilbilivideo.com/upgcxcode/1.m4s',
  ];
  for (const url of denied) {
    assert.equal(biliDirect.isTvDirectTarget(new URL(url)), false, url + ' 应拒绝');
  }
  // 端口白名单常量
  assert.equal(biliDirect.TV_DIRECT_PORTS.has(''), true);
  assert.equal(biliDirect.TV_DIRECT_PORTS.has('8000'), true);
  assert.equal(biliDirect.TV_DIRECT_PORTS.has('8080'), false);
});

// ===== 5. /api/dl 的 TV 分支 ===== //

async function runDl(env, signedPath) {
  const url = new URL('https://site.example' + signedPath);
  return dlRoute.handleDlRoutes(new Request(url.toString()), env, noCtx, url);
}

test('/api/dl：TV 目标在 unwatermark 开时 302 到原地址（含 http），关时 302 回 /api/proxy + 原 query', async () => {
  const env = makeEnv();
  const tvUrl = 'http://1.2.3.4:8000/upgcxcode/1/2/3.m4s?e=abc&uipk=5';
  const signed = await signLib.signProxyUrl(env, {
    url: tvUrl, service: 'bilibili', kind: 'video', filename: 't.m4s', download: true, src: 'tv',
  });
  const direct = signLib.directUrlFromProxyUrl(signed);

  // 缺省 unwatermark（DEFAULT_SETTINGS.unwatermark=true）→ 302 到原始 http 地址
  const onRes = await runDl(env, direct);
  assert.equal(onRes.status, 302);
  assert.equal(onRes.headers.get('location'), tvUrl);
  assert.equal(onRes.headers.get('referrer-policy'), 'no-referrer');

  // 显式 true 同样放行
  const onExplicit = await runDl(makeEnv({ KV: makeKv({ settings: JSON.stringify({ bilibili: { unwatermark: true } }) }) }), direct);
  assert.equal(onExplicit.status, 302);
  assert.equal(onExplicit.headers.get('location'), tvUrl);

  // 关闭 → 302 回 /api/proxy + 原始 query（不记 redirect）
  const offEnv = makeEnv({ KV: makeKv({ settings: JSON.stringify({ bilibili: { unwatermark: false } }) }) });
  const offRes = await runDl(offEnv, direct);
  assert.equal(offRes.status, 302);
  assert.equal(offRes.headers.get('location'), '/api/proxy' + direct.slice('/api/dl'.length));
  assert.equal(offRes.headers.get('referrer-policy'), 'no-referrer');
});

test('/api/dl：TV 目标的端口/路径/私网拒绝（细分错误码）', async () => {
  const env = makeEnv();
  const cases = [
    { url: 'http://1.2.3.4:8080/upgcxcode/1.m4s', code: 'bad_port' },
    { url: 'http://192.168.1.5:8000/upgcxcode/1.m4s', code: 'host_not_allowed' },
    { url: 'http://1.2.3.4:8000/v1/resource/abc', code: 'bad_path' },
    { url: 'http://x.mountaintoys.cn:4480/upgcxcode/1.m4s', code: 'host_not_allowed' },
    { url: 'http://[2001:db8::1]:8000/upgcxcode/1.m4s', code: 'host_not_allowed' },
  ];
  for (const item of cases) {
    const signed = await signLib.signProxyUrl(env, {
      url: item.url, service: 'bilibili', kind: 'video', filename: 't.m4s', download: true, src: 'tv',
    });
    const res = await runDl(env, signLib.directUrlFromProxyUrl(signed));
    assert.equal(res.status, 403, item.url);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, item.code, item.url + ' → ' + JSON.stringify(body.error));
  }
  // 非 http/https 目标：verifyProxyUrl 直接判无效（dl.ts 的 bad_protocol 分支是双保险）
  const ftpSigned = await signLib.signProxyUrl(env, {
    url: 'ftp://1.2.3.4:8000/upgcxcode/1.m4s', service: 'bilibili', kind: 'video', filename: 't.m4s', download: true, src: 'tv',
  });
  const ftpRes = await runDl(env, signLib.directUrlFromProxyUrl(ftpSigned));
  assert.equal(ftpRes.status, 403);
  assert.equal((await ftpRes.json()).error.code, 'bad_signature');
});

test('/api/dl：Web 目标回归（仍 https+443+白名单+biliDirect 开关）', async () => {
  const webUrl = 'https://upos-sz-mirror.bilivideo.com/upgcxcode/1.m4s?trid=abc';
  const offEnv = makeEnv({ KV: makeKv({ settings: JSON.stringify({ bilibili: { biliDirect: false } }) }) });
  const offSigned = await signLib.signProxyUrl(offEnv, {
    url: webUrl, service: 'bilibili', kind: 'video', filename: 'a.m4s', download: true,
  });
  const offDirect = signLib.directUrlFromProxyUrl(offSigned);
  const offRes = await runDl(offEnv, offDirect);
  assert.equal(offRes.status, 302);
  assert.equal(offRes.headers.get('location'), '/api/proxy' + offDirect.slice('/api/dl'.length));

  // biliDirect=true → 302 到白名单 CDN；注意 unwatermark 开关不影响 Web 分支
  const onEnv = makeEnv({ KV: makeKv({ settings: JSON.stringify({ bilibili: { biliDirect: true, unwatermark: false } }) }) });
  const onRes = await runDl(onEnv, offDirect);
  assert.equal(onRes.status, 302);
  assert.equal(onRes.headers.get('location'), webUrl);

  // Web 目标仍不允许 http
  const httpSigned = await signLib.signProxyUrl(onEnv, {
    url: 'http://upos-sz-mirror.bilivideo.com/upgcxcode/1.m4s', service: 'bilibili', kind: 'video', download: true,
  });
  const httpRes = await runDl(onEnv, signLib.directUrlFromProxyUrl(httpSigned));
  assert.equal(httpRes.status, 403);
  assert.equal((await httpRes.json()).error.code, 'bad_protocol');

  // Web 目标仍拒绝非白名单域名与非 443 端口
  const badHost = await signLib.signProxyUrl(onEnv, {
    url: 'https://x.mountaintoys.cn/upgcxcode/1.m4s', service: 'bilibili', kind: 'video', download: true,
  });
  assert.equal((await runDl(onEnv, signLib.directUrlFromProxyUrl(badHost))).status, 403);
  const badPort = await signLib.signProxyUrl(onEnv, {
    url: 'https://upos-sz-mirror.bilivideo.com:8443/upgcxcode/1.m4s', service: 'bilibili', kind: 'video', download: true,
  });
  const badPortRes = await runDl(onEnv, signLib.directUrlFromProxyUrl(badPort));
  assert.equal(badPortRes.status, 403);
  assert.equal((await badPortRes.json()).error.code, 'bad_port');
});

// ===== 6. proxyFetch ===== //

test('proxyFetch：TV 目标用 BiliTV UA 且不带 Referer；Web 目标仍 UA_PC + bilibili Referer（Range 行为不变）', async () => {
  const env = makeEnv();
  const captured = [];
  await withStubFetch(async (call) => {
    captured.push(call);
    return new Response('payload', { status: 200, headers: { 'content-type': 'video/mp4' } });
  }, async () => {
    // TV 目标
    const tvReq = new Request('https://site.example/api/proxy?u=x');
    const tvRes = await proxyLib.proxyFetch(tvReq, env, noCtx, {
      url: 'https://upos-sz-mirror.bilivideo.com/upgcxcode/1.m4s',
      service: 'bilibili', kind: 'video', filename: 'a.m4s', download: true, src: 'tv',
    });
    assert.equal(tvRes.status, 200);
    await tvRes.text();
    assert.equal(captured.length, 1);
    assert.equal(captured[0].headers.get('user-agent'), TV_UA, 'TV 目标必须用 BiliTV UA');
    assert.equal(captured[0].headers.get('referer'), null, 'TV 目标绝不能带 Referer（带 Referer 上游 403）');
    assert.equal(captured[0].headers.get('range'), 'bytes=0-', 'B 站无 Range 的整文件 GET 默认带 bytes=0-');

    // TV 目标 + 客户端 Range：原样透传
    captured.length = 0;
    const rangeReq = new Request('https://site.example/api/proxy?u=x', { headers: { range: 'bytes=100-199' } });
    const rangeRes = await proxyLib.proxyFetch(rangeReq, env, noCtx, {
      url: 'https://upos-sz-mirror.bilivideo.com/upgcxcode/1.m4s',
      service: 'bilibili', kind: 'video', filename: 'a.m4s', download: true, src: 'tv',
    });
    await rangeRes.text();
    assert.equal(captured[0].headers.get('range'), 'bytes=100-199');
    assert.equal(captured[0].headers.get('referer'), null);

    // Web 目标（回归）
    captured.length = 0;
    const webReq = new Request('https://site.example/api/proxy?u=x');
    const webRes = await proxyLib.proxyFetch(webReq, env, noCtx, {
      url: 'https://upos-sz-mirror.bilivideo.com/upgcxcode/1.m4s',
      service: 'bilibili', kind: 'video', filename: 'a.m4s', download: true,
    });
    await webRes.text();
    assert.equal(captured[0].headers.get('user-agent'), upstreamLib.UA_PC);
    assert.equal(captured[0].headers.get('referer'), 'https://www.bilibili.com/');
    assert.equal(captured[0].headers.get('range'), 'bytes=0-');
  });
});

// ===== 7. /api/bilibili/playinfo 的 channel=tv ===== //

const TV_PLAY_PAYLOAD = {
  code: 0,
  data: {
    quality: 112, // TV 端回报的 quality 会虚高，实现必须用 dash.video[].id
    accept_quality: [112, 80, 64, 32],
    accept_description: ['高清 1080P+', '高清 1080P', '高清 720P', '流畅 360P'],
    qn_extras: [{ qn: 112, need_vip: true }, { qn: 80, need_vip: false }, { qn: 64, need_vip: 0 }],
    dash: {
      video: [{
        id: 80,
        base_url: 'http://x.bilivideo.com/upgcxcode/1/2/3-1-30080.m4s?e=abc&uipk=5',
        backup_url: [
          'http://1.2.3.4:8000/upgcxcode/1/2/3-1-30080.m4s?e=abc',
          'http://upos-sz-mirror.bilivideo.com/upgcxcode/1/2/3-1-30080.m4s?e=abc',
        ],
        bandwidth: 1234567, codecs: 'avc1.640032', width: 1920, height: 1080,
        frame_rate: '25.000', mime_type: 'video/mp4', codecid: 7, size: 123456,
      }],
      audio: [{
        id: 30280,
        base_url: 'http://x.bilivideo.com/upgcxcode/1/2/3-1-30280.m4s?e=abc',
        backup_url: [],
        bandwidth: 190000, codecs: 'mp4a.40.2', mime_type: 'audio/mp4', codecid: 0, size: 12345,
      }],
    },
  },
};

const WEB_PLAY_PAYLOAD = {
  code: 0,
  data: {
    quality: 80,
    accept_quality: [80, 64],
    accept_description: ['高清 1080P', '高清 720P'],
    dash: {
      video: [{ id: 80, base_url: 'https://upos-sz-mirror.bilivideo.com/upgcxcode/9/9/9.m4s', backup_url: [] }],
      audio: [{ id: 30280, base_url: 'https://upos-sz-mirror.bilivideo.com/upgcxcode/9/9/9-audio.m4s', backup_url: [] }],
    },
    durl: [],
  },
};

test('/api/bilibili/playinfo?channel=tv：三种 400（番剧 / 缺 aid / format=mp4）', async () => {
  const env = makeEnv();
  const cases = [
    { query: 'kind=bangumi&ep_id=511938&cid=728686374&channel=tv&aid=12345', message: '去水印解析暂不支持番剧' },
    { query: 'kind=video&bvid=BV1xx411c7mD&cid=728686374&channel=tv', message: '缺少 aid' },
    { query: 'kind=video&bvid=BV1xx411c7mD&cid=728686374&channel=tv&aid=12345&format=mp4', message: '去水印解析只返回 DASH' },
  ];
  await withStubFetch(async () => {
    throw new Error('TV 校验失败时不应发起任何上游请求');
  }, async () => {
    for (const item of cases) {
      const req = new Request('https://site.example/api/bilibili/playinfo?' + item.query);
      const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
      assert.equal(res.status, 400, item.query);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, 'bad_request');
      assert.equal(body.error.message, item.message);
    }
  });
  // 不带 channel 的 Web 请求不受这些 TV 校验影响（缺 aid 也能走）
  const webReq = new Request('https://site.example/api/bilibili/playinfo?kind=video&bvid=BV1xx411c7mD&cid=728686374&format=mp4');
  await withStubFetch(async (call) => {
    if (call.url.includes('finger/spi')) return jsonResponse({ code: 0, data: { b_3: 'b3', b_4: 'b4' } });
    if (call.url.includes('web-interface/nav')) {
      return jsonResponse({ code: -101, data: { wbi_img: { img_url: 'https://x.example/a.png', sub_url: 'https://x.example/b.png' } } });
    }
    return jsonResponse(WEB_PLAY_PAYLOAD);
  }, async () => {
    const res = await biliRoutes.handleBilibiliRoutes(webReq, env, noCtx, new URL(webReq.url));
    assert.equal(res.status, 200);
  });
});

test('/api/bilibili/playinfo?channel=tv 成功：channel=tv / userAgent / durl:[] / loggedIn:false，直链保持 http 且签发 src=tv', async () => {
  const env = makeEnv();
  const req = new Request('https://site.example/api/bilibili/playinfo?kind=video&channel=tv&aid=12345&cid=67890&qn=80&title=' + encodeURIComponent('去水印测试'));
  await withStubFetch(async (call) => {
    assert.ok(call.url.startsWith('https://api.snm0516.aisee.tv/x/tv/playurl?'), 'TV playurl 必须打 api.snm0516.aisee.tv: ' + call.url);
    assert.equal(call.headers.get('user-agent'), TV_UA);
    assert.equal(call.headers.get('buvid'), TV_BUVID);
    assert.equal(call.headers.get('app-key'), 'android_tv_yst');
    assert.equal(call.headers.get('env'), 'prod');
    assert.equal(call.headers.get('referer'), null, 'TV 接口不能带 Referer');
    const query = call.url.split('?')[1];
    const signAt = query.lastIndexOf('&sign=');
    assert.equal(query.slice(signAt + 6), md5Hex(query.slice(0, signAt) + TV_APPSEC), 'TV playurl query 签名必须正确');
    const sp = new URLSearchParams(query);
    assert.equal(sp.get('object_id'), '12345');
    assert.equal(sp.get('cid'), '67890');
    assert.equal(sp.get('qn'), '80');
    assert.equal(sp.get('fnval'), '131088');
    assert.equal(sp.get('appkey'), TV_APPKEY);
    assert.equal(sp.get('access_key'), TV_GUEST_ACCESS_KEY, '无 TV 会话时用游客 access_key');
    assert.equal(sp.get('mobi_app'), 'android_tv_yst');
    assert.equal(sp.get('model'), 'HEY2-W09');
    return jsonResponse(TV_PLAY_PAYLOAD);
  }, async () => {
    const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    const data = body.data;
    assert.equal(data.channel, 'tv');
    assert.equal(data.userAgent, TV_UA);
    assert.deepEqual(data.durl, []);
    assert.equal(data.loggedIn, false);
    assert.equal(data.format, 'dash');
    // qn 取 dash.video[].id 最大值，不用 data.quality（112 是虚高值）
    assert.equal(data.qn, 80);
    assert.equal(data.qualityLabel, '1080P 高清');
    assert.equal(data.dash.video.length, 1);
    const video = data.dash.video[0];
    // forceHttps=false：TV 直链保持上游 http 原样
    assert.equal(video.baseUrl, 'http://x.bilivideo.com/upgcxcode/1/2/3-1-30080.m4s?e=abc&uipk=5');
    assert.equal(video.backupUrls.length, 2);
    assert.equal(video.codecid, 7);
    assert.equal(video.size, 123456);
    assert.equal(video.qualityShort, '1080P');
    // 主链是 A 类（域名 + 默认端口）→ proxyUrl 与 directUrl 都基于主链
    assert.ok(video.proxyUrl.startsWith('/api/proxy?'), video.proxyUrl);
    assert.ok(video.proxyUrl.includes('src=tv'));
    assert.ok(video.directUrl.startsWith('/api/dl?'), video.directUrl);
    assert.ok(video.directUrl.includes('src=tv'));
    const proxyTarget = await signLib.verifyProxyUrl(env, new URL('https://site.example' + video.proxyUrl));
    assert.equal(proxyTarget.src, 'tv');
    assert.equal(proxyTarget.url, video.baseUrl);
    assert.equal(proxyTarget.download, true);
    // backups 只放 A 类候选（1.2.3.4:8000 是 B 类，不能进代理回退链）
    assert.deepEqual(proxyTarget.backups, ['http://upos-sz-mirror.bilivideo.com/upgcxcode/1/2/3-1-30080.m4s?e=abc']);
    const directTarget = await signLib.verifyProxyUrl(env, new URL('https://site.example' + video.directUrl));
    assert.equal(directTarget.src, 'tv');
    assert.equal(directTarget.url, video.baseUrl);
    // 音频流同样签发
    const audio = data.dash.audio[0];
    assert.equal(audio.proxyUrl.includes('src=tv'), true);
    assert.equal(audio.directUrl.includes('src=tv'), true);
    assert.equal(audio.baseUrl, 'http://x.bilivideo.com/upgcxcode/1/2/3-1-30280.m4s?e=abc');
    // qualities 按 accept_quality 给，vip 取 qn_extras.need_vip
    const vip112 = data.qualities.find((item) => item.qn === 112);
    assert.equal(vip112.vip, true);
    assert.equal(vip112.available, false);
    const q80 = data.qualities.find((item) => item.qn === 80);
    assert.equal(q80.vip, false);
    assert.equal(q80.available, true);
    assert.equal(data.qualities.find((item) => item.qn === 32).available, false);
  });
});

test('channel=tv：KV 里的 TV 账号 access_key 优先于游客 key', async () => {
  const kv = makeKv({
    'bilitv:session': JSON.stringify({
      accessKey: 'KV_TV_ACCESS_KEY_FOR_TEST',
      refreshToken: '',
      expiresAt: Date.now() + 86400000,
      mid: 888, uname: '测试', vipType: 1, vipLabel: '大会员', verified: true, savedAt: Date.now(),
    }),
  });
  const env = makeEnv({ KV: kv });
  const req = new Request('https://site.example/api/bilibili/playinfo?kind=video&channel=tv&aid=12345&cid=67890&qn=80');
  await withStubFetch(async (call) => {
    const sp = new URLSearchParams(call.url.split('?')[1]);
    assert.equal(sp.get('access_key'), 'KV_TV_ACCESS_KEY_FOR_TEST');
    return jsonResponse(TV_PLAY_PAYLOAD);
  }, async () => {
    const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
    assert.equal(res.status, 200);
  });
});

test('channel=tv：主链非 A 类时 proxyUrl 从 backup 里挑 A 类，directUrl 仍取 A 类', async () => {
  const env = makeEnv();
  const payload = {
    code: 0,
    data: {
      accept_quality: [80],
      dash: {
        video: [{
          id: 80,
          base_url: 'http://1.2.3.4:8000/upgcxcode/7/7/7.m4s?e=abc',
          backup_url: [
            'http://x.mountaintoys.cn:4480/upgcxcode/7/7/7.m4s?e=abc',
            'http://upos-sz-mirror.bilivideo.com/upgcxcode/7/7/7.m4s?e=abc',
          ],
        }],
        audio: [],
      },
    },
  };
  const req = new Request('https://site.example/api/bilibili/playinfo?kind=video&channel=tv&aid=12345&cid=67890&qn=80');
  await withStubFetch(async () => jsonResponse(payload), async () => {
    const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
    assert.equal(res.status, 200);
    const video = (await res.json()).data.dash.video[0];
    assert.equal(video.baseUrl, 'http://1.2.3.4:8000/upgcxcode/7/7/7.m4s?e=abc', '上游 baseUrl 必须原样保留');
    const proxyTarget = await signLib.verifyProxyUrl(env, new URL('https://site.example' + video.proxyUrl));
    assert.equal(proxyTarget.url, 'http://upos-sz-mirror.bilivideo.com/upgcxcode/7/7/7.m4s?e=abc');
    assert.equal(proxyTarget.src, 'tv');
    assert.deepEqual(proxyTarget.backups, [], 'B 类候选不能进代理回退链');
    const directTarget = await signLib.verifyProxyUrl(env, new URL('https://site.example' + video.directUrl));
    assert.equal(directTarget.url, 'http://upos-sz-mirror.bilivideo.com/upgcxcode/7/7/7.m4s?e=abc', 'directUrl 取 A 类优先');
  });
  // 一个 A 类都没有 → proxyUrl 为空，directUrl 退回 baseUrl（B 类，只能工具模式/直连）
  const onlyB = {
    code: 0,
    data: {
      accept_quality: [80],
      dash: { video: [{ id: 80, base_url: 'http://1.2.3.4:8000/upgcxcode/8.m4s?e=abc', backup_url: [] }], audio: [] },
    },
  };
  await withStubFetch(async () => jsonResponse(onlyB), async () => {
    const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
    assert.equal(res.status, 200);
    const video = (await res.json()).data.dash.video[0];
    assert.equal(video.proxyUrl, '', '没有 A 类候选就不签发代理链接');
    const directTarget = await signLib.verifyProxyUrl(env, new URL('https://site.example' + video.directUrl));
    assert.equal(directTarget.url, 'http://1.2.3.4:8000/upgcxcode/8.m4s?e=abc');
    assert.equal(directTarget.src, 'tv');
  });
});

test('channel=tv：-10403 直接报 bilibili_region，只打一次上游（v6：家宽节点已删除，不存在任何回退协议）', async () => {
  // 旧的 settings.bilibili.homeNode 与 HOME_TUNNEL_* 已随家宽节点（home-resolver / home-node）一起删除，
  // 代理链现在只由 settings.api.routing 决定；节点链为空时 apiFetch 自动直连。
  const env = makeEnv();
  const req = new Request('https://site.example/api/bilibili/playinfo?kind=video&channel=tv&aid=12345&cid=67890&qn=80');
  await withStubFetch(async () => jsonResponse({ code: -10403, message: '抱歉您所在地区不可观看！' }), async (calls) => {
    const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'bilibili_region');
    assert.equal(calls.length, 1, 'TV 通道只应请求一次上游，不应触发任何回退（重试仅针对 5xx/网络错误）');
    assert.equal(calls[0].url.startsWith('https://api.snm0516.aisee.tv/'), true, '节点链为空时自动直连 TV 接口: ' + calls[0].url);
  });
});

test('/api/bilibili/playinfo 缺省 channel=web：返回键与原样一致（无 channel / userAgent）', async () => {
  const env = makeEnv();
  const req = new Request('https://site.example/api/bilibili/playinfo?bvid=BV1xx411c7mD&cid=67890&qn=80');
  await withStubFetch(async (call) => {
    if (call.url.includes('finger/spi')) return jsonResponse({ code: 0, data: { b_3: 'b3', b_4: 'b4' } });
    if (call.url.includes('web-interface/nav')) {
      return jsonResponse({ code: -101, data: { wbi_img: { img_url: 'https://x.example/a.png', sub_url: 'https://x.example/b.png' } } });
    }
    assert.ok(call.url.startsWith('https://api.bilibili.com/x/player/wbi/playurl?'), 'Web 分支必须仍打 api.bilibili.com: ' + call.url);
    return jsonResponse(WEB_PLAY_PAYLOAD);
  }, async () => {
    const res = await biliRoutes.handleBilibiliRoutes(req, env, noCtx, new URL(req.url));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    const data = body.data;
    assert.equal('channel' in data, false, 'Web 结果不能多出 channel 字段');
    assert.equal('userAgent' in data, false, 'Web 结果不能多出 userAgent 字段');
    assert.equal(data.format, 'dash');
    assert.equal(data.qn, 80);
    // Web 仍走 https 改写（forceHttps=true 缺省）与本地签名
    const video = data.dash.video[0];
    assert.equal(video.baseUrl, 'https://upos-sz-mirror.bilivideo.com/upgcxcode/9/9/9.m4s');
    assert.ok(video.proxyUrl.startsWith('/api/proxy?'), video.proxyUrl);
    assert.equal(video.proxyUrl.includes('src=tv'), false, 'Web 代理链接不能带 src=tv');
    const target = await signLib.verifyProxyUrl(env, new URL('https://site.example' + video.proxyUrl));
    assert.equal(target.src, undefined);
  });
});

// ===== 8. admin 扫码 / 状态 / 设置 ===== //

async function adminEnv(overrides = {}) {
  return makeEnv({ ADMIN_PASSWORD: 'test-admin-pw', SESSION_SECRET: 'test-session-secret', ...overrides });
}

async function adminCookie(env) {
  const raw = await authLib.createAdminSession(env, false);
  return raw.split(';')[0];
}

async function callAdmin(env, cookie, pathAndQuery, init = {}) {
  const url = new URL('https://site.example' + pathAndQuery);
  const headers = new Headers(init.headers || {});
  if (cookie) headers.set('cookie', cookie);
  const request = new Request(url.toString(), { ...init, headers });
  return adminRoutes.handleAdminRoutes(request, env, noCtx, url);
}

test('/api/admin/* 鉴权：未登录返回 401 unauthorized（TV 状态与扫码接口都不例外）', async () => {
  const env = await adminEnv();
  for (const [pathAndQuery, method] of [
    ['/api/admin/qr/bilibili/create', 'POST'],
    ['/api/admin/qr/bilibili/create?mode=web', 'POST'],
    ['/api/admin/qr/bilibili/poll?key=TV_AUTH_CODE_1', 'GET'],
    ['/api/admin/bilibili-tv/status', 'GET'],
  ]) {
    const res = await callAdmin(env, '', pathAndQuery, { method });
    assert.equal(res.status, 401, pathAndQuery);
    assert.equal((await res.json()).error.code, 'unauthorized');
  }
});

test('POST /api/admin/qr/bilibili/create 缺省 mode=tv（expiresIn:180 / mode:tv / KV qr:bilitv:<key>）；?mode=web 仍走 Web（expiresIn:200）', async () => {
  const env = await adminEnv();
  const cookie = await adminCookie(env);
  // 缺省（TV）
  await withStubFetch(async (call) => {
    assert.ok(call.url.startsWith('https://passport.snm0516.aisee.tv/x/passport-tv-login/qrcode/auth_code'), call.url);
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.get('user-agent'), TV_UA);
    assert.equal(call.headers.get('app-key'), 'android_tv_yst');
    assert.equal(call.headers.get('referer'), null);
    assert.ok(String(call.headers.get('content-type')).startsWith('application/x-www-form-urlencoded'));
    const form = bodyText(call.body);
    assert.ok(form.includes('&sign='), 'TV 二维码申请表单必须带签名: ' + form);
    assert.ok(form.includes('fingerprint='), 'TV 二维码申请表单必须带设备指纹: ' + form);
    return jsonResponse({ code: 0, data: { auth_code: 'TV_AUTH_CODE_1', url: 'https://example.com/tvqr' } });
  }, async () => {
    const res = await callAdmin(env, cookie, '/api/admin/qr/bilibili/create', { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.mode, 'tv');
    assert.equal(body.data.expiresIn, 180);
    assert.equal(body.data.key, 'TV_AUTH_CODE_1');
    assert.equal(body.data.url, 'https://example.com/tvqr');
    assert.ok(body.data.qrSvg.includes('<svg'), '应返回二维码 SVG');
    assert.equal(env.KV.store.has('qr:bilitv:TV_AUTH_CODE_1'), true, 'TV 二维码会话必须写 KV 供 poll 复用设备指纹');
  });
  // ?mode=web
  const webEnv = await adminEnv();
  const webCookie = await adminCookie(webEnv);
  await withStubFetch(async (call) => {
    assert.ok(call.url.startsWith('https://passport.bilibili.com/x/passport-login/web/qrcode/generate'), call.url);
    return jsonResponse({ code: 0, data: { qrcode_key: 'WEB_QR_KEY_1', url: 'https://example.com/webqr' } });
  }, async () => {
    const res = await callAdmin(webEnv, webCookie, '/api/admin/qr/bilibili/create?mode=web', { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data.expiresIn, 200);
    assert.equal(body.data.mode, undefined, 'Web 二维码响应保持原样，不新增 mode 字段');
    assert.equal(webEnv.KV.store.has('qr:bili:WEB_QR_KEY_1'), true);
  });
});

test('GET /api/admin/qr/bilibili/poll 缺省 mode=tv：poll 走 TV 通道，未扫码时返回 state/message', async () => {
  const env = await adminEnv();
  const cookie = await adminCookie(env);
  // 先建一份 TV 二维码会话（设备指纹存 KV）
  env.KV.store.set('qr:bilitv:TV_AUTH_CODE_2', JSON.stringify({ device: { appkey: TV_APPKEY, buvid: TV_BUVID, fingerprint: 'fp' }, createdAt: Date.now() }));
  await withStubFetch(async (call) => {
    assert.ok(call.url.startsWith('https://passport.snm0516.aisee.tv/x/passport-tv-login/qrcode/poll'), call.url);
    assert.equal(call.method, 'POST');
    const body = bodyText(call.body);
    assert.ok(body.includes('auth_code=TV_AUTH_CODE_2'), 'poll 表单必须带 auth_code: ' + body);
    assert.ok(body.includes('&sign='), 'poll 表单必须签名: ' + body);
    return jsonResponse({ code: 86090, message: '已扫码' });
  }, async () => {
    const res = await callAdmin(env, cookie, '/api/admin/qr/bilibili/poll?key=TV_AUTH_CODE_2');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.state, 'scanned');
    assert.equal(body.data.account, undefined, '未登录成功不应返回 account');
  });
});

test('GET /api/admin/bilibili-tv/status：返回摘要且绝不回显 accessKey', async () => {
  const kv = makeKv({
    'bilitv:session': JSON.stringify({
      accessKey: 'SECRET_TV_ACCESS_KEY_XYZ',
      refreshToken: 'SECRET_REFRESH_TOKEN_XYZ',
      expiresAt: Date.now() + 3600000,
      mid: 12345, uname: 'UP主', vipType: 1, vipLabel: '大会员', verified: true, savedAt: Date.now(),
    }),
  });
  const env = await adminEnv({ KV: kv });
  const cookie = await adminCookie(env);
  const res = await callAdmin(env, cookie, '/api/admin/bilibili-tv/status');
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes('SECRET_TV_ACCESS_KEY_XYZ'), false, '响应绝不能包含 accessKey');
  assert.equal(text.includes('SECRET_REFRESH_TOKEN_XYZ'), false, '响应绝不能包含 refreshToken');
  const body = JSON.parse(text);
  assert.equal(body.ok, true);
  assert.equal(body.data.loggedIn, true);
  assert.equal(body.data.mid, 12345);
  assert.equal(body.data.uname, 'UP主');
  assert.equal(body.data.vipLabel, '大会员');
  assert.equal(body.data.verified, true);
  assert.equal('accessKey' in body.data, false);
  // 无会话时 loggedIn=false
  const emptyEnv = await adminEnv();
  const emptyCookie = await adminCookie(emptyEnv);
  const emptyRes = await callAdmin(emptyEnv, emptyCookie, '/api/admin/bilibili-tv/status');
  assert.equal(emptyRes.status, 200);
  assert.equal((await emptyRes.json()).data.loggedIn, false);
});

test('POST /api/admin/settings：bilibili.unwatermark 非布尔 400；布尔可保存', async () => {
  const env = await adminEnv();
  const cookie = await adminCookie(env);
  for (const bad of ['yes', 1, null, {}]) {
    const res = await callAdmin(env, cookie, '/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bilibili: { unwatermark: bad } }),
    });
    assert.equal(res.status, 400, JSON.stringify(bad));
    const body = await res.json();
    assert.equal(body.error.code, 'bad_settings');
    assert.equal(body.error.message, 'bilibili.unwatermark 必须为布尔值');
  }
  const okRes = await callAdmin(env, cookie, '/api/admin/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bilibili: { unwatermark: false } }),
  });
  assert.equal(okRes.status, 200);
  const saved = JSON.parse(env.KV.store.get('settings'));
  assert.equal(saved.bilibili.unwatermark, false);
  assert.equal(saved.bilibili.enabled, true, '其它设置项应保持默认');
});

test('/api/config 暴露 services.bilibili.unwatermark（缺省 true，关闭后 false）', async () => {
  const defaultEnv = makeEnv();
  const defaultRes = await appModule.default.fetch(new Request('https://site.example/api/config'), defaultEnv, noCtx);
  assert.equal(defaultRes.status, 200);
  const defaultBody = await defaultRes.json();
  assert.equal(defaultBody.ok, true);
  assert.equal(defaultBody.data.services.bilibili.unwatermark, true, 'DEFAULT_SETTINGS.unwatermark 应为 true');
  assert.equal(defaultBody.data.services.bilibili.biliDirect, false);

  const offEnv = makeEnv({ KV: makeKv({ settings: JSON.stringify({ bilibili: { unwatermark: false } }) }) });
  const offRes = await appModule.default.fetch(new Request('https://site.example/api/config'), offEnv, noCtx);
  const offBody = await offRes.json();
  assert.equal(offBody.data.services.bilibili.unwatermark, false);

  const onEnv = makeEnv({ KV: makeKv({ settings: JSON.stringify({ bilibili: { unwatermark: true } }) }) });
  const onRes = await appModule.default.fetch(new Request('https://site.example/api/config'), onEnv, noCtx);
  assert.equal((await onRes.json()).data.services.bilibili.unwatermark, true);
});

// ===== 9. 前端 aria2 任务（去水印解析继承下载模式） ===== //

test('downloads.js：omitReferer 任务无 Referer、用 BiliTV UA、不改写镜像；Web 任务仍是 bilibili Referer + 国内镜像', async () => {
  installDomStubs();
  const dl = await loadBrowserModule('public/assets/js/downloads.js');
  const tvUpstream = 'https://upos-sz-mirrorakam.akamaized.net/upgcxcode/1/2/3.m4s?e=abc';

  // inferAria2Referer：omitReferer 首行短路；Web 任务仍返回 bilibili Referer
  assert.equal(dl.inferAria2Referer({ url: 'http://x.bilivideo.com/upgcxcode/1.m4s', service: 'bilibili', omitReferer: true }), '');
  assert.equal(dl.inferAria2Referer({ url: 'http://1.2.3.4:8000/upgcxcode/1.m4s', omitReferer: true, referer: 'https://www.bilibili.com/' }), '');
  assert.equal(dl.inferAria2Referer({ url: 'http://x.bilivideo.com/upgcxcode/1.m4s', service: 'bilibili' }), 'https://www.bilibili.com/');
  assert.equal(dl.inferAria2Referer({ url: 'https://music.126.net/a.mp3' }), 'https://music.163.com/');

  // RPC 选项：TV 任务不写 referer，UA 用传入的 TV UA；Web 任务仍带 bilibili Referer
  const tvParams = dl.buildAria2AddUriParams({
    url: tvUpstream, name: 'v.m4s', omitReferer: true, userAgent: TV_UA, mirrorRewrite: false,
  }, 'sec');
  assert.equal(tvParams[0], 'token:sec');
  assert.equal(tvParams[1][0], tvUpstream, 'TV 任务不得改写 host/镜像');
  assert.equal(tvParams[2].referer, undefined, 'TV 任务不能带 referer 选项');
  assert.equal(tvParams[2]['user-agent'], TV_UA);
  const webParams = dl.buildAria2AddUriParams({ url: tvUpstream, name: 'v.m4s' }, 'sec');
  assert.equal(webParams[2].referer, 'https://www.bilibili.com/');
  assert.ok(webParams[2]['user-agent'].includes('Windows NT 10.0'), 'Web 任务仍用桌面 UA');

  // 清单文本：TV 任务没有 header=Referer 行，URL 不被改写；Web 任务被改写到国内镜像并带 Referer
  const tvText = dl.buildAria2ListText([{
    url: tvUpstream, out: 'v.m4s', dir: '标题', omitReferer: true, userAgent: TV_UA, mirrorRewrite: false, isProxy: false,
  }]);
  assert.ok(tvText.includes(tvUpstream), 'TV 直链应原样出现在清单里');
  assert.equal(tvText.includes('header=Referer:'), false, 'TV 任务清单不能出现 Referer 行');
  assert.ok(tvText.includes('header=User-Agent: ' + TV_UA));
  assert.equal(tvText.includes('upos-sz-mirrorcos.bilivideo.com'), false, 'TV 任务不能改写镜像 host');
  const webText = dl.buildAria2ListText([{ url: tvUpstream, out: 'v.m4s', referer: 'https://www.bilibili.com/' }]);
  assert.ok(webText.includes('header=Referer: https://www.bilibili.com/'));
  assert.ok(webText.includes('upos-sz-mirrorcos.bilivideo.com'), 'Web 任务仍会被改写为国内镜像');

  // 单条命令：omitReferer 时不带 --referer，UA 用 TV UA
  const cmd = dl.buildAria2Command({ url: tvUpstream, out: 'v.m4s', omitReferer: true, userAgent: TV_UA });
  assert.equal(cmd.includes('--referer'), false, 'TV 任务命令不能带 --referer');
  assert.ok(cmd.includes("--user-agent='" + TV_UA + "'"));
  const webCmd = dl.buildAria2Command({ url: 'https://example.com/a.m4s', out: 'v.m4s', referer: 'https://www.bilibili.com/' });
  assert.ok(webCmd.includes("--referer='https://www.bilibili.com/'"));
});

test('bilibili.js：TV 任务带 omitReferer/userAgent/mirrorRewrite:false，且 IDM 分支对 TV 改走 aria2', () => {
  const source = fs.readFileSync(path.join(root, 'public/assets/js/bilibili.js'), 'utf8');
  // buildBiliAriaTasksFromBuilt 未导出，这里做源码级守卫（防止后续重构把 TV 任务字段丢掉）。
  assert.ok(source.includes("built.channel === 'tv'"), '应保留 built.channel === tv 分支');
  const tvBranch = source.slice(source.indexOf("built.channel === 'tv'"));
  const branchHead = tvBranch.slice(0, tvBranch.indexOf('const referer'));
  assert.ok(branchHead.includes('omitReferer: true'), 'TV aria2 任务必须带 omitReferer: true');
  assert.ok(branchHead.includes('mirrorRewrite: false'), 'TV aria2 任务必须带 mirrorRewrite: false');
  assert.ok(branchHead.includes('userAgent'), 'TV aria2 任务必须带 userAgent');
  assert.ok(source.includes('toolKind === \'idm\' && !tv'), 'IDM 分支必须排除 TV 任务');
  assert.ok(source.includes('toolKind === \'idm\' && tv'), 'TV 任务走 aria2 时应有提示');
  // settings.js 的 getToolKind 缺省是 idm：TV 任务必须绕过它，否则去水印下载会落到 IDM 分支
  assert.ok(source.includes('getToolKind()'));
});
