import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const BOOT_CODE = readFileSync(new URL('../public/assets/js/boot.js', import.meta.url), 'utf8');

function makeEnv(options = {}) {
  let now = 1700000000000;
  const beacons = [];
  const fetches = [];
  const listeners = { error: [], unhandledrejection: [], load: [] };
  const storage = new Map([['kd_vid', '0123456789abcdef0123456789abcdef']]);
  function FakeDate(...args) { return args.length ? new Date(...args) : new Date(now); }
  FakeDate.now = () => now;
  FakeDate.UTC = Date.UTC;
  FakeDate.parse = Date.parse;
  FakeDate.prototype = Date.prototype;
  const windowObj = {
    location: { pathname: '/', hash: '', protocol: 'https:', host: 'bs.example.com', href: 'https://bs.example.com/' },
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    __BS_BUILD__: '2.3.4',
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    setTimeout() { return 0; },
    clearTimeout() {},
    URL,
    Blob,
    Error,
    DOMException,
    Date: FakeDate,
    fetch(url, init) {
      fetches.push({ url, init });
      return Promise.resolve({ status: options.fetchStatus || 204 });
    },
    console: { log() {}, warn() {}, error() {} },
    document: {
      readyState: 'loading',
      createElement(tag) { return { tagName: String(tag).toUpperCase(), setAttribute() {}, hasAttribute: (name) => tag === 'a' && name === 'download' }; },
      documentElement: { appendChild() {} },
      body: { appendChild() {} },
    },
    navigator: {
      userAgent: options.userAgent || 'Mozilla/5.0 Test',
      platform: 'Linux',
      language: 'zh-CN',
      onLine: true,
      sendBeacon: options.disableBeacon ? undefined : function (url, blob) { beacons.push({ url, blob }); return options.beaconReturn === undefined ? true : options.beaconReturn; },
    },
    screen: { width: 1920, height: 1080 },
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
    HTMLScriptElement: function HTMLScriptElement() {},
    CSS: { supports: () => true },
  };
  if (options.userAgentData) windowObj.navigator.userAgentData = options.userAgentData;
  windowObj.window = windowObj;
  windowObj.HTMLScriptElement.prototype.noModule = false;
  vm.createContext(windowObj);
  vm.runInContext(BOOT_CODE, windowObj, { filename: 'boot.js' });
  return {
    window: windowObj,
    beacons,
    fetches,
    advance(ms) { now += ms; },
    emitRejection(reason) { for (const fn of listeners.unhandledrejection || []) fn({ reason }); },
  };
}

test('ViewTransition 窄匹配噪声不上报且计入 __BS_NOISE_COUNTS__', () => {
  const env = makeEnv();
  env.emitRejection(new Error('Transition was aborted because of invalid state'));
  env.emitRejection(new DOMException('Skipping view transition', 'InvalidStateError'));
  assert.equal(env.beacons.length, 0);
  assert.equal(env.window.__BS_NOISE_COUNTS__.viewTransition, 2);
  // 禁止一刀切过滤 Abort：普通 AbortError 仍然上报
  const abort = new Error('The user aborted a request.');
  abort.name = 'AbortError';
  env.emitRejection(abort);
  assert.equal(env.beacons.length, 1);
});

test('同 key 60s 窗口去重、过期再发、URL query 与 sig= 脱敏', async () => {
  const env = makeEnv();
  for (let i = 0; i < 20; i++) env.emitRejection(new Error('fetch failed https://x.com/a?sig=secret&t=123'));
  assert.equal(env.beacons.length, 1);
  const first = JSON.parse(await env.beacons[0].blob.text());
  assert.ok(!first.message.includes('sig=secret'));
  assert.ok(!first.message.includes('x.com/a?'));
  assert.equal(first.app, '2.3.4');
  assert.match(first.device.features, /sw=\d/);
  assert.match(first.device.features, /mob=\d/);
  env.advance(61000);
  env.emitRejection(new Error('fetch failed https://x.com/a?sig=secret&t=123'));
  assert.equal(env.beacons.length, 2);
});

test('每分钟普通错误最多 30 条以内，不同错误不会无限发送', () => {
  const env = makeEnv();
  for (let i = 0; i < 40; i++) env.emitRejection(new Error('different failure ' + i));
  assert.ok(env.beacons.length <= 30, 'beacon count ' + env.beacons.length + ' should be <= 30');
  assert.ok(env.beacons.length >= 20);
});

test('sendBeacon 返回 false 时回退 fetch keepalive，非 2xx 累计 __BS_SEND_FAILS__', async () => {
  const env = makeEnv({ beaconReturn: false, fetchStatus: 500 });
  env.window.BSReport.report({ kind: 'js', message: 'beacon fallback' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.fetches.length, 1);
  assert.equal(env.fetches[0].init.keepalive, true);
  assert.equal(env.window.__BS_SEND_FAILS__, 1);
});

test('BSReport.report / error / sendEvent / sendBatch 兼容可用', () => {
  const env = makeEnv({ userAgentData: { mobile: true, platform: 'Android' } });
  assert.equal(typeof env.window.BSReport.report, 'function');
  assert.equal(typeof env.window.BSReport.error, 'function');
  env.window.BSReport.error(new Error('download broke https://cdn.x/a?token=abc'), 'ctx');
  assert.equal(env.beacons.length, 1);
  assert.ok(env.window.BSReport.sendEvent({ category: 'download_error', severity: 'error', stage: 'save', bizCode: 403, httpStatus: 403, message: '保存失败' }));
  assert.equal(env.window.BSReport.sendEvent({ category: 'download_error', severity: 'error', stage: 'save', bizCode: 403, httpStatus: 403, message: '保存失败' }), false);
  assert.ok(env.window.BSReport.sendBatch([{ category: 'api_error', message: 'batch item' }]));
  assert.equal(env.beacons.length, 3);
});
