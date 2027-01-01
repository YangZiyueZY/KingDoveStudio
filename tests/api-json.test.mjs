import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadBrowserModule(relPath) {
  const result = await build({
    entryPoints: [path.join(ROOT, relPath)],
    bundle: true, format: 'esm', platform: 'node', target: 'es2022', write: false, logLevel: 'silent',
    plugins: [{ name: 'public-assets-test', setup(b) { b.onResolve({ filter: /^\/assets\// }, (args) => ({ path: path.join(ROOT, 'public', args.path.replace(/^\/+/, '')) })); } }],
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'bs-api-json-test-'));
  const file = path.join(dir, 'mod.mjs');
  writeFileSync(file, result.outputFiles[0].contents);
  const mod = await import('file://' + file);
  rmSync(dir, { recursive: true, force: true });
  return mod;
}

if (!globalThis.matchMedia) globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.location = globalThis.location || { origin: 'https://studio.sumuxi.cfd', href: 'https://studio.sumuxi.cfd/' };
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.window = globalThis.window || {};
globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
globalThis.window.dispatchEvent = globalThis.window.dispatchEvent || (() => true);
globalThis.window.location = globalThis.window.location || globalThis.location;
if (!globalThis.document) globalThis.document = { documentElement: { dataset: {} }, body: { appendChild() {} }, createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {}, remove() {}, click() {} }), querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };

const common = await loadBrowserModule('public/assets/js/common.js');

test('apiJSON：非 JSON 错误响应（如 Cloudflare 503 错误页）在消息中附带正文摘要', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('<html><head><title>Error 1102</title></head><body>Worker exceeded resource limits</body></html>', { status: 503, headers: { 'content-type': 'text/html' } });
    await assert.rejects(
      () => common.apiJSON('/api/netease/parse', { method: 'POST', body: { source: '1885551650' } }),
      (err) => {
        assert.equal(err.status, 503);
        assert.equal(err.code, '');
        assert.ok(err.message.startsWith('请求失败（HTTP 503）：'), err.message);
        assert.ok(err.message.includes('Worker exceeded resource limits'), err.message);
        assert.ok(!err.message.includes('<'), err.message);
        return true;
      }
    );
    // JSON 错误信封不受影响：仍然优先使用服务端 message
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: { code: 'netease_error', message: '获取播放地址失败：网易云返回 HTTP 502' } }), { status: 502, headers: { 'content-type': 'application/json' } });
    await assert.rejects(
      () => common.apiJSON('/api/netease/url', { method: 'POST', body: { id: 1 } }),
      (err) => {
        assert.equal(err.status, 502);
        assert.equal(err.code, 'netease_error');
        assert.equal(err.message, '获取播放地址失败：网易云返回 HTTP 502');
        return true;
      }
    );
  } finally { globalThis.fetch = origFetch; }
});
