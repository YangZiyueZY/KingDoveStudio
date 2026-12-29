import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 通过 esbuild 把浏览器模块打包为可在 Node 加载的 ESM（把 /assets/ 映射到 public/assets）。
async function loadBrowserModule(relPath) {
  const result = await build({
    entryPoints: [path.join(ROOT, relPath)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'public-assets-test',
      setup(b) {
        b.onResolve({ filter: /^\/assets\// }, (args) => ({ path: path.join(ROOT, 'public', args.path.replace(/^\/+/, '')) }));
      },
    }],
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'bs-dl-test-'));
  const file = path.join(dir, 'mod.mjs');
  writeFileSync(file, result.outputFiles[0].contents);
  const mod = await import('file://' + file);
  rmSync(dir, { recursive: true, force: true });
  return mod;
}

// 最小 DOM/window stub（测试不触发真实渲染，仅支持模块顶层副作用）。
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
      addEventListener() {},
    };
  }
}

installDomStubs();
const dl = await loadBrowserModule('public/assets/js/downloads.js');

test('shouldOfferNativeFallback 白名单正例：保存能力缺失 / 配额不足 / 写入权限错误', () => {
  const single = { isZip: false, isMulti: false, transform: false };
  assert.equal(dl.shouldOfferNativeFallback({ name: 'NotSupportedError', code: 'capability_missing', phase: 'capability' }, single), true);
  assert.equal(dl.shouldOfferNativeFallback({ name: 'Error', phase: 'capability' }, single), true);
  assert.equal(dl.shouldOfferNativeFallback({ name: 'QuotaExceededError', message: 'quota' }, single), true);
  for (const name of ['NotAllowedError', 'SecurityError', 'QuotaExceededError', 'InvalidStateError']) {
    assert.equal(dl.shouldOfferNativeFallback({ name, phase: 'write-sink' }, single), true, name + ' write-sink 应触发');
  }
  assert.equal(dl.shouldOfferNativeFallback({ name: 'UnknownErr' }, Object.assign({}, single, { pickedMode: 'blob' })), false);
  globalThis.window.__BS_PICKER_LAST_ERROR__ = { name: 'NotAllowedError', message: 'denied', ts: Date.now() };
  assert.equal(dl.shouldOfferNativeFallback({ name: 'Error' }, Object.assign({}, single, { pickedMode: 'blob' })), true);
  globalThis.window.__BS_PICKER_LAST_ERROR__ = { name: 'NotAllowedError', message: 'old', ts: Date.now() - 120000 };
  assert.equal(dl.shouldOfferNativeFallback({ name: 'Error' }, Object.assign({}, single, { pickedMode: 'blob' })), false);
});

test('shouldOfferNativeFallback 反例：取消 / 多文件 / ZIP / transform / 403 签名 / 断网 / 转码与重封装失败', () => {
  const base = { isZip: false, isMulti: false, transform: false };
  assert.equal(dl.shouldOfferNativeFallback({ name: 'QuotaExceededError', phase: 'write-sink' }, Object.assign({}, base, { _cancel: true })), false);
  assert.equal(dl.shouldOfferNativeFallback({ name: 'QuotaExceededError' }, Object.assign({}, base, { status: 'cancelled' })), false);
  assert.equal(dl.shouldOfferNativeFallback({ name: 'AbortError', code: 'capability_missing' }, base), false);
  assert.equal(dl.shouldOfferNativeFallback({ name: 'QuotaExceededError', phase: 'write-sink' }, Object.assign({}, base, { isZip: true })), false);
  assert.equal(dl.shouldOfferNativeFallback({ name: 'QuotaExceededError', phase: 'write-sink' }, Object.assign({}, base, { isMulti: true })), false);
  assert.equal(dl.shouldOfferNativeFallback({ name: 'NotSupportedError', code: 'capability_missing' }, Object.assign({}, base, { transform: true })), false);
  for (const status of [400, 401, 403, 404, 502, 567]) {
    assert.equal(dl.shouldOfferNativeFallback({ name: 'DownloadHttpError', phase: 'fetch-http', httpStatus: status }, base), false, 'HTTP ' + status);
  }
  assert.equal(dl.shouldOfferNativeFallback({ code: 'bad_signature', phase: 'fetch-http', httpStatus: 403 }, base), false);
  assert.equal(dl.shouldOfferNativeFallback({ code: 'upstream_error', phase: 'fetch-http' }, base), false);
  assert.equal(dl.shouldOfferNativeFallback({ code: 'network', name: 'TypeError', phase: 'fetch-network' }, base), false);
  assert.equal(dl.shouldOfferNativeFallback({ code: 'convert_error', phase: 'convert', name: 'NotSupportedError' }, base), false);
  assert.equal(dl.shouldOfferNativeFallback({ code: 'remux_error', phase: 'remux', name: 'NotSupportedError' }, base), false);
  assert.equal(dl.shouldOfferNativeFallback({ code: 'stream_error', phase: 'stream-body', name: 'TypeError' }, base), false);
  assert.equal(dl.shouldOfferNativeFallback({ name: 'NotAllowedError', phase: 'fetch-http', httpStatus: 200 }, base), false);
});

test('buildAria2ListText 格式与 CRLF 注入清洗、目录清洗与 proxy 绝对地址', () => {
  const evilOut = '01-歌名' + String.fromCharCode(13, 10) + '  dir=/evil' + String.fromCharCode(10) + 'http://evil';
  const text = dl.buildAria2ListText([
    {
      url: 'https://cdn.example.com/song.flac?x=1',
      out: evilOut,
      dir: '../..//专辑' + String.fromCharCode(92) + '子目录/C:' + String.fromCharCode(92) + 'bad',
      referer: 'https://music.163.com/',
    },
    { url: '/api/proxy?u=abc&exp=123&sig=xyz', name: '歌曲 - 歌手.mp3', dir: '网易云歌单', isProxy: true },
  ], { referer: 'https://music.163.com/' });
  assert.ok(text.startsWith('# KingDove Studio aria2'));
  assert.ok(text.includes('aria2c -i list.txt'));
  const lines = text.split('\n');
  for (const line of lines) {
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('  ')) {
      assert.ok(/^(  out=|  dir=|  header=Referer: |  header=User-Agent: |  max-connection-per-server=4$|  split=4$)/.test(line), 'unexpected config line: ' + line);
    } else {
      assert.ok(/^https?:\/\//.test(line), 'unexpected bare line (CRLF injection?): ' + line);
    }
  }
  assert.ok(!text.includes('/evil'));
  assert.ok(!text.includes('C:'));
  assert.ok(text.includes('https://studio.sumuxi.cfd/api/proxy?u=abc&exp=123&sig=xyz'));
  assert.ok(text.includes('# 提示：本清单含 1 个 /api/proxy'));
  assert.ok(text.includes('header=Referer: https://music.163.com/'));
  assert.ok(text.includes('max-connection-per-server=4'));
  assert.ok(text.includes('split=4'));
});

test('buildAria2Command 与 sanitizeAria2Dir 安全清洗', () => {
  assert.equal(dl.sanitizeAria2Dir('../../etc/passwd'), 'etc/passwd');
  assert.equal(dl.sanitizeAria2Dir('/root/../a/b'), 'root/a/b');
  const cmd = dl.buildAria2Command({ url: 'https://example.com/a.m4s', out: 'v.m4s', dir: '标题', referer: 'https://www.bilibili.com/' });
  assert.ok(cmd.startsWith('aria2c '));
  assert.ok(cmd.includes("--referer='https://www.bilibili.com/'"));
  assert.ok(cmd.includes("--dir='标题'"));
  assert.ok(cmd.includes("--out='v.m4s'"));
  assert.ok(cmd.includes("'https://example.com/a.m4s'"));
});

test('RPC 请求构造：token 首参、addUri params 顺序与 multicall 每批 <=20 分片', () => {
  const getVer = dl.buildAria2RpcRequest('r1', 'aria2.getVersion', [], 'my-secret');
  assert.deepEqual(getVer, { jsonrpc: '2.0', id: 'r1', method: 'aria2.getVersion', params: ['token:my-secret'] });
  const noSecret = dl.buildAria2RpcRequest('r2', 'aria2.getVersion', [], '');
  assert.deepEqual(noSecret.params, []);

  const addParams = dl.buildAria2AddUriParams({ url: 'https://example.com/a.mp3', name: 'a' + String.fromCharCode(10) + '.mp3', dir: 'dir', referer: 'https://music.163.com/' }, 'sec');
  assert.equal(addParams[0], 'token:sec');
  assert.ok(Array.isArray(addParams[1]));
  assert.deepEqual(addParams[1], ['https://example.com/a.mp3']);
  assert.equal(typeof addParams[2], 'object');
  assert.equal(addParams[2].out.indexOf(String.fromCharCode(10)), -1);
  assert.equal(addParams[2].referer, 'https://music.163.com/');
  assert.equal(addParams[2]['max-connection-per-server'], '4');

  const tasks = Array.from({ length: 45 }, (_, i) => ({ url: 'https://cdn.example.com/f' + i + '.mp3', name: '0' + i + '.mp3', dir: 'batch' }));
  const batches = dl.buildAria2MulticallBatches(tasks, { secret: 'topsecret', batchSize: 20 });
  assert.equal(batches.length, 3);
  assert.deepEqual(batches.map((b) => b.params[1].length), [20, 20, 5]);
  for (const b of batches) {
    assert.equal(b.method, 'system.multicall');
    assert.equal(b.params[0], 'token:topsecret');
    for (const call of b.params[1]) {
      assert.equal(call.methodName, 'aria2.addUri');
      assert.ok(Array.isArray(call.params[0]));
      assert.ok(call.params[1] && typeof call.params[1].out === 'string');
    }
  }
});

test('describeNativeLimit / canDownloadInNative 限制语义', () => {
  assert.equal(dl.describeNativeLimit({ count: 1 }).ok, true);
  assert.equal(dl.describeNativeLimit({ count: 2 }).ok, false);
  assert.equal(dl.describeNativeLimit({ isZip: true }).ok, false);
  assert.equal(dl.describeNativeLimit({ transform: () => {} }).ok, false);
  assert.equal(dl.describeNativeLimit({ biliKind: 'dash' }).ok, false);
  assert.equal(dl.canDownloadInNative({ url: 'https://example.com/a.mp4' }), true);
  assert.equal(dl.canDownloadInNative({ url: 'https://example.com/a.mp4', count: 3 }), false);
});

test('settings.js 下载模式持久化与事件派发（内存 localStorage）', async () => {
  const st = await loadBrowserModule('public/assets/js/settings.js');
  const events = [];
  globalThis.window.dispatchEvent = (ev) => { events.push(ev); return true; };
  globalThis.document.querySelectorAll = () => [];
  globalThis.document.getElementById = () => null;
  assert.equal(st.getDownloadMode(), 'auto');
  assert.equal(st.getAskDownloadFallback(), true);
  assert.equal(st.getNativeDirect302(), false);
  assert.equal(st.getToolKind(), 'idm');
  assert.deepEqual(st.getAria2RpcConfig(), { enabled: false, url: 'ws://127.0.0.1:6800/jsonrpc', secret: '' });

  st.setDownloadMode('native');
  assert.equal(st.getDownloadMode(), 'native');
  assert.equal(st.isNativeMode(), true);
  st.setDownloadMode('unknown-mode');
  assert.equal(st.getDownloadMode(), 'auto');

  st.setAskDownloadFallback(false);
  assert.equal(st.getAskDownloadFallback(), false);
  st.setNativeDirect302(true);
  assert.equal(st.getNativeDirect302(), true);
  st.setToolKind('aria2');
  assert.equal(st.getToolKind(), 'aria2');
  st.setAria2RpcConfig({ enabled: true, url: 'ws://127.0.0.1:16800/jsonrpc', secret: 's3cr3t' });
  assert.equal(st.getAria2RpcConfig().secret, 's3cr3t');
  assert.ok(events.some((e) => e.type === 'bs-settings-change' && e.detail && e.detail.downloadMode === 'native'));
  assert.ok(events.some((e) => e.type === 'bs-download-mode-change'));
});
