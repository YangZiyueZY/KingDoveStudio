import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadRoutes() {
  const result = await build({
    entryPoints: [path.join(ROOT, 'src/routes/netease.ts')],
    bundle: true, format: 'esm', platform: 'node', target: 'node22', write: false, logLevel: 'silent',
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'bs-ne-test-'));
  const file = path.join(dir, 'routes.mjs');
  writeFileSync(file, result.outputFiles[0].contents);
  const mod = await import('file://' + file);
  rmSync(dir, { recursive: true, force: true });
  return mod;
}

const { handleNeteaseRoutes } = await loadRoutes();

function makeEnv() {
  const store = new Map([
    ['settings', JSON.stringify({ netease: { enabled: true, defaultLevel: 'lossless', direct: false } })],
    ['accounts:netease', JSON.stringify([{ id: 'ne_test', service: 'netease', name: '测试账号', enabled: true, vipType: 11 }])],
    ['default:netease', 'ne_test'],
    ['account:netease:ne_test', 'MUSIC_U=test-cookie; os=pc; appver=8.9.70'],
  ]);
  return {
    KV: {
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async put(key, value) { store.set(key, value); },
      async delete(key) { store.delete(key); },
    },
    PROXY_SECRET: 'test-secret',
    STATS: { idFromName: () => 'global', get: () => ({ async fetch() { return new Response('{}'); } }) },
  };
}

const ctx = { waitUntil() {}, passThroughOnException() {} };

function jsonResponse(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

async function callUrl(level) {
  const request = new Request('https://studio.sumuxi.cfd/api/netease/url', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 5257138, level }),
  });
  const url = new URL(request.url);
  const response = await handleNeteaseRoutes(request, makeEnv(), ctx, url);
  return response.json();
}

test('-460 风控码会自动退避重试，成功即返回', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls <= 2) return jsonResponse({ code: -460, message: '检测到您的网络环境存在风险，请稍后再试' });
    return jsonResponse({ code: 200, data: [{ id: 5257138, url: 'https://m801.music.126.net/a.flac', level: 'lossless', type: 'flac', size: 100, br: 999, md5: 'abc' }] });
  };
  try {
    const body = await callUrl('lossless');
    assert.equal(body.ok, true, '重试后应当成功：' + JSON.stringify(body));
    assert.equal(calls, 3, '应当正好请求 3 次（2 次 -460 + 1 次成功）');
    assert.equal(body.data.level, 'lossless');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('-460 重试耗尽后把原始报错抛给调用方', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return jsonResponse({ code: -460, message: '检测到您的网络环境存在风险，请稍后再试' }); };
  try {
    const body = await callUrl('lossless');
    assert.equal(body.ok, false);
    assert.equal(calls, 3, '最多 3 次尝试');
    assert.match(body.error.message, /-460/);
    assert.equal(body.error.code, 'netease_error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('vivid / av3a 使用中文标签与 .mp4 文件名', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse({
    code: 200,
    data: [{ id: 5257138, url: 'https://m801.music.126.net/a.mp4', level: 'vivid', type: 'av3a', size: 33182947, br: 832042 }],
  });
  try {
    const body = await callUrl('dolby');
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.data.level, 'vivid');
    assert.equal(body.data.qualityLabel, '杜比全景声（AC-4）');
    const fn = new URL(body.data.proxyUrl, 'https://studio.sumuxi.cfd').searchParams.get('fn') || '';
    assert.ok(fn.toLowerCase().endsWith('.mp4'), '代理文件名应当以 .mp4 结尾，实际：' + fn);
  } finally {
    globalThis.fetch = originalFetch;
  }
});