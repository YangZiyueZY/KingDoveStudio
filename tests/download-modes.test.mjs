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

test('createDownloadError 不复用 DOMException：只读 name/message 不抛 TypeError 且保留真实错误名', () => {
  const quota = new DOMException('磁盘空间不足', 'QuotaExceededError');
  const err = dl.createDownloadError('写入文件失败', { name: quota.name, phase: 'write-sink', cause: quota });
  assert.equal(err.name, 'QuotaExceededError');
  assert.equal(err.message, '写入文件失败');
  assert.equal(err.phase, 'write-sink');
  assert.equal(err.cause, quota);
  assert.equal(quota.name, 'QuotaExceededError', '原始 DOMException 不应被改写');
  assert.equal(dl.shouldOfferNativeFallback(err, { isZip: false, isMulti: false, transform: false }), true);
  // 未传 name 时也要继承 cause 的 name（例如 AbortError / NotAllowedError）
  const denied = dl.createDownloadError('写入被拒', { cause: new DOMException('权限不足', 'NotAllowedError') });
  assert.equal(denied.name, 'NotAllowedError');
  assert.equal(denied.message, '写入被拒');
  // 普通 Error 的既有字段仍按原样保留
  const plain = dl.createDownloadError('失败', { name: 'DownloadHttpError', code: 'http_502', phase: 'fetch-http', httpStatus: 502, cause: new Error('origin') });
  assert.equal(plain.code, 'http_502');
  assert.equal(plain.httpStatus, 502);
  assert.equal(plain.phase, 'fetch-http');
});

test('responseTotalBytes：优先 content-length，缺失时从 content-range 解析总大小', () => {
  assert.equal(dl.responseTotalBytes(new Response(null, { headers: { 'content-length': '1024' } })), 1024);
  assert.equal(dl.responseTotalBytes(new Response(null, { status: 206, headers: { 'content-range': 'bytes 0-1023/117358894' } })), 117358894);
  assert.equal(dl.responseTotalBytes(new Response(null, { status: 206, headers: { 'content-range': 'bytes */12345' } })), 12345);
  assert.equal(dl.responseTotalBytes(new Response(null)), 0);
  assert.equal(dl.responseTotalBytes(null), 0);
});

test('recompute：存在未知大小的条目时不把已知小计当总大小，大小齐全后显示各文件之和', () => {
  const task = {
    entries: [
      { name: 'v.m4s', loaded: 9300000, total: 0, status: 'running' },
      { name: 'a.m4a', loaded: 0, total: 0, status: 'queued' },
      { name: '说明.txt', loaded: 0, total: 498, status: 'queued' },
    ],
    loaded: 0, total: 0, progress: 0,
  };
  dl.recompute(task);
  assert.equal(task.total, 0, '视频/音频大小未知时不应把说明.txt 的 498 B 当总大小');
  // 视频从 content-range 得到总大小：进度可用，但音频仍未知，继续不显示部分合计
  task.entries[0].total = 10000000;
  dl.recompute(task);
  assert.equal(task.total, 0);
  assert.ok(task.progress > 0 && task.progress < 1, '已知大小的当前条目应参与进度估算');
  // 音频大小也得到后：总和 = 三个文件之和
  task.entries[1].total = 2000000;
  dl.recompute(task);
  assert.equal(task.total, 12000498);
  // 全部完成时保持总和
  task.entries.forEach((entry) => { entry.status = 'done'; entry.loaded = entry.total; });
  dl.recompute(task);
  assert.equal(task.total, 12000498);
  assert.equal(task.loaded, 12000498);
  assert.equal(task.progress, 1);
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

test('RPC 请求构造：multicall 外层只放 calls，token 放在内层 addUri 首参，B站自动配 Referer', () => {
  const getVer = dl.buildAria2RpcRequest('r1', 'aria2.getVersion', [], 'my-secret');
  assert.deepEqual(getVer, { jsonrpc: '2.0', id: 'r1', method: 'aria2.getVersion', params: ['token:my-secret'] });

  // B 站直链自动推断 bilibili Referer（防 403）
  const biliParams = dl.buildAria2AddUriParams({ url: 'https://upos-sz-mirrorakam.akamaized.net/a.m4s', name: 'a.m4s' }, 'sec');
  assert.equal(biliParams[0], 'token:sec');
  assert.equal(biliParams[2].referer, 'https://www.bilibili.com/');

  const addParams = dl.buildAria2AddUriParams({ url: 'https://music.126.net/a.mp3', name: 'a' + String.fromCharCode(10) + '.mp3', referer: 'https://music.163.com/' }, 'sec');
  assert.equal(addParams[0], 'token:sec');
  assert.deepEqual(addParams[1], ['https://music.126.net/a.mp3']);
  assert.equal(addParams[2].out.indexOf(String.fromCharCode(10)), -1);
  assert.equal(addParams[2].referer, 'https://music.163.com/');

  const tasks = Array.from({ length: 45 }, (_, i) => ({ url: 'https://cdn.example.com/f' + i + '.mp3', name: '0' + i + '.mp3' }));
  const batches = dl.buildAria2MulticallBatches(tasks, { secret: 'topsecret', batchSize: 20 });
  assert.equal(batches.length, 3);
  assert.deepEqual(batches.map((b) => b.params[0].length), [20, 20, 5]);
  for (const b of batches) {
    assert.equal(b.method, 'system.multicall');
    assert.equal(Array.isArray(b.params[0]), true, 'multicall 外层 params 首参必须是 calls 数组，不能是 token');
    for (const call of b.params[0]) {
      assert.equal(call.methodName, 'aria2.addUri');
      assert.equal(call.params[0], 'token:topsecret');
      assert.ok(Array.isArray(call.params[1]));
      assert.ok(call.params[2] && typeof call.params[2].out === 'string');
    }
  }
});

test('describeNativeLimit / canDownloadInNative 允许批量与 ZIP（附大批量风险说明）', () => {
  assert.equal(dl.describeNativeLimit({ count: 1 }).ok, true);
  assert.equal(dl.describeNativeLimit({ count: 10 }).ok, true);
  assert.ok(dl.describeNativeLimit({ count: 10 }).reason.length > 0);
  assert.equal(dl.describeNativeLimit({ isZip: true }).ok, true);
  assert.equal(dl.canDownloadInNative({ url: 'https://example.com/a.mp4', count: 3 }), true);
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

test('streamResumable：首个响应提前结束 → 用 Range 续传补齐（大文件断流回归）', async () => {
  installDomStubs();
  const dl = await loadBrowserModule('public/assets/js/downloads.js');
  const payload = new TextEncoder().encode('0123456789'.repeat(1000));
  const total = payload.length;
  const ranges = [];
  globalThis.fetch = async (url, init) => {
    const h = (init && init.headers) || {};
    const range = h.Range || h.range || '';
    ranges.push(range);
    if (!range) {
      // 模拟被掐断的首个响应：只给前 3000 字节就正常结束（无 content-length 可校验）
      const stream = new ReadableStream({ start(c) { c.enqueue(payload.slice(0, 3000)); c.close(); } });
      return new Response(stream, { status: 206, headers: { 'content-range': 'bytes 0-2999/' + total } });
    }
    const from = Number(/bytes=(\d+)-/.exec(range)[1]);
    const stream = new ReadableStream({ start(c) { c.enqueue(payload.slice(from)); c.close(); } });
    return new Response(stream, { status: 206, headers: { 'content-range': 'bytes ' + from + '-' + (total - 1) + '/' + total } });
  };
  const first = await globalThis.fetch('https://studio.sumuxi.cfd/api/proxy?u=x', {});
  const chunks = [];
  const res = await dl.streamResumable({
    url: 'https://studio.sumuxi.cfd/api/proxy?u=x',
    firstResponse: first,
    total: 0,
    onChunk: async (v) => { chunks.push(v); },
  });
  const joined = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  assert.equal(joined.length, total, '续传后应拿到完整字节');
  assert.equal(joined.toString(), Buffer.from(payload).toString());
  assert.equal(res.loaded, total);
  assert.ok(ranges.includes('bytes=3000-'), 'Range 头应带已读偏移：' + JSON.stringify(ranges));
});

test('openResumableReader：带标签下载（网易云 FLAC）流被掐断后按 Range 续传到读满', async () => {
  installDomStubs();
  const dl = await loadBrowserModule('public/assets/js/downloads.js');
  const payload = new TextEncoder().encode('abcdefghij'.repeat(1000));
  const total = payload.length;
  const ranges = [];
  globalThis.fetch = async (url, init) => {
    const h = (init && init.headers) || {};
    const range = h.Range || h.range || '';
    ranges.push(range);
    const from = Number(/bytes=(\d+)-/.exec(range)[1]);
    const stream = new ReadableStream({ start(c) { c.enqueue(payload.slice(from)); c.close(); } });
    return new Response(stream, { status: 206, headers: { 'content-range': 'bytes ' + from + '-' + (total - 1) + '/' + total } });
  };
  // 首个响应：只给前 2500 字节就以「正常结束」收尾（无 content-length 可校验），总量由接口 size 给出
  const truncated = new ReadableStream({ start(c) { c.enqueue(payload.slice(0, 2500)); c.close(); } });
  const first = new Response(truncated, { status: 206, headers: { 'content-range': 'bytes 0-2499/' + total } });
  const src = dl.openResumableReader({ url: 'https://studio.sumuxi.cfd/api/proxy?u=x', firstResponse: first, signal: undefined, total });
  const reader = src.getReader();
  const out = [];
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    out.push(step.value);
  }
  const joined = Buffer.concat(out.map((c) => Buffer.from(c)));
  assert.equal(joined.length, total, '续传后应读满 total');
  assert.equal(joined.toString(), Buffer.from(payload).toString());
  assert.ok(ranges.includes('bytes=2500-'), 'Range 应从已读偏移续传: ' + JSON.stringify(ranges));
  assert.equal(src.loaded, total);
});
