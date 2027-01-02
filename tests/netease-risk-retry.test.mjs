import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createDecipheriv } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 网易云风控（v6 §4）：P0 退避（-460/405，最多重试 1 次）、同出口自限速、KV 短缓存、type=all 串行；
// P1 设备指纹（去 pyncm!，补齐 NMTID/_ntes_nuid/_ntes_nnid/WNMCID/WEVNSM/osver/deviceId/channel，eapiHeader 一致）。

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

/** 每次调用都新建 env（不共享 KV）；需要缓存/复用时把同一个 env 传进来。 */
function makeEnv() {
  const store = new Map([
    ['settings', JSON.stringify({ netease: { enabled: true, defaultLevel: 'lossless', direct: false } })],
    ['accounts:netease', JSON.stringify([{ id: 'ne_test', service: 'netease', name: '测试账号', enabled: true, vipType: 11 }])],
    ['default:netease', 'ne_test'],
    ['account:netease:ne_test', 'MUSIC_U=test-cookie; os=pc; appver=8.9.70'],
  ]);
  return {
    KV: {
      store,
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async put(key, value) { store.set(key, value); },
      async delete(key) { store.delete(key); },
    },
    PROXY_SECRET: 'test-secret',
    STATS: { idFromName: () => 'global', get: () => ({ async fetch() { return new Response('{}'); } }) },
  };
}

const ctx = { waitUntil() {}, passThroughOnException() {} };

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// apiFetch 走直连时会把 POST 表单体转成 Uint8Array，这里统一还原成文本。
function bodyText(body) {
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return String(body);
}

async function callUrl(level, env = makeEnv()) {
  const request = new Request('https://studio.sumuxi.cfd/api/netease/url', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 5257138, level }),
  });
  const url = new URL(request.url);
  const response = await handleNeteaseRoutes(request, env, ctx, url);
  return response.json();
}

async function callSearch(body, env = makeEnv()) {
  const request = new Request('https://studio.sumuxi.cfd/api/netease/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const url = new URL(request.url);
  const response = await handleNeteaseRoutes(request, env, ctx, url);
  return response.json();
}

const URL_HIT = {
  code: 200,
  data: [{ id: 5257138, url: 'https://m801.music.126.net/a.flac', level: 'lossless', type: 'flac', size: 100, br: 999, md5: 'abc' }],
};
const RISK_BODY = { code: -460, message: '检测到您的网络环境存在风险，请稍后再试' };

/** 解开 eapi 的 params（AES-128-ECB / PKCS#7，hex），返回 { apiPath, payload }。 */
function decryptEapiParams(hexText) {
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8', 'utf8'), null);
  decipher.setAutoPadding(false);
  const raw = Buffer.concat([decipher.update(Buffer.from(hexText, 'hex')), decipher.final()]);
  const pad = raw[raw.length - 1];
  const plain = raw.subarray(0, raw.length - pad).toString('utf8');
  const parts = plain.split('-36cd479b6b5-');
  return { apiPath: parts[0], payload: JSON.parse(parts[1]) };
}

test('-460 风控码退避一次后成功（v6 P0：最多重试 1 次）', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return jsonResponse(RISK_BODY);
    return jsonResponse(URL_HIT);
  };
  try {
    const body = await callUrl('lossless');
    assert.equal(body.ok, true, '退避一次后应当成功：' + JSON.stringify(body));
    assert.equal(calls, 2, '完整流程只允许 1 次重试（首次 -460 + 1 次重试 = 2 次上游请求）');
    assert.equal(body.data.level, 'lossless');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('-460 重试耗尽后把原始报错抛给调用方（calls===2）', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return jsonResponse(RISK_BODY); };
  try {
    const body = await callUrl('lossless');
    assert.equal(body.ok, false);
    assert.equal(calls, 2, '最多 2 次尝试（1 次重试）');
    assert.match(body.error.message, /-460/);
    assert.equal(body.error.code, 'netease_error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('HTTP 405 也按风控处理：读 JSON 后退避重试一次，恢复即成功', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const statuses = [];
  globalThis.fetch = async () => {
    calls += 1;
    statuses.push(calls);
    if (calls === 1) return jsonResponse({ code: 405, message: '操作频繁，请稍后再试' }, 405);
    return jsonResponse(URL_HIT);
  };
  try {
    const body = await callUrl('lossless');
    assert.equal(body.ok, true, '405 退避后应当成功：' + JSON.stringify(body));
    assert.equal(calls, 2, '405 只触发 1 次重试（405 已进 NETEASE_RISK_CODES）');
    assert.deepEqual(statuses, [1, 2]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('405 重试耗尽：把「HTTP 405」语义报错抛给调用方且不再多试', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return jsonResponse({ code: 405, message: '操作频繁' }, 405); };
  try {
    const body = await callUrl('lossless');
    assert.equal(body.ok, false);
    assert.equal(calls, 2);
    assert.match(body.error.message, /405/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('设备指纹（P1）：Cookie 补齐设备字段且不再含 pyncm!；eapiHeader 与 Cookie 的 os/osver/appver/deviceId 一致', async () => {
  const originalFetch = globalThis.fetch;
  let cookieHeader = '';
  let eapiRequest = null;
  globalThis.fetch = async (input, init) => {
    const url = String(input && input.url ? input.url : input);
    const headers = new Headers((init && init.headers) || undefined);
    if (url.includes('/eapi/song/enhance/player/url/v1')) {
      cookieHeader = headers.get('cookie') || '';
      const params = new URLSearchParams(bodyText(init && init.body)).get('params') || '';
      eapiRequest = { params, header: headers };
      return jsonResponse(URL_HIT);
    }
    return jsonResponse({ code: 200, data: [] });
  };
  try {
    const body = await callUrl('lossless');
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.ok(eapiRequest, '应当发出过一次 eapi 请求');
    const cookieMap = new Map(cookieHeader.split(';').map((part) => {
      const idx = part.indexOf('=');
      return [part.slice(0, idx).trim(), part.slice(idx + 1).trim()];
    }));
    // 第三方库特征彻底去掉
    assert.equal(cookieHeader.includes('pyncm'), false, 'Cookie 中不能再出现 pyncm! 特征');
    // 完整设备集
    for (const key of ['os', 'appver', 'osver', 'deviceId', 'NMTID', '_ntes_nuid', '_ntes_nnid', 'WNMCID', 'WEVNSM', 'channel']) {
      assert.ok(cookieMap.has(key), 'Cookie 必须包含设备字段 ' + key + '：' + cookieHeader);
      assert.notEqual(cookieMap.get(key), '', key + ' 不能为空');
    }
    assert.equal(cookieMap.get('os'), 'pc');
    assert.equal(cookieMap.get('appver'), '8.9.70');
    assert.equal(cookieMap.get('osver'), '10.0.19045');
    assert.equal(cookieMap.get('channel'), 'netease');
    assert.equal(cookieMap.get('WEVNSM'), '1.0.0');
    assert.match(cookieMap.get('deviceId'), /^[0-9a-f]{16}$/, 'deviceId 应为 16 位 hex 随机串');
    assert.match(cookieMap.get('NMTID'), /^[0-9a-f]{32}$/, 'NMTID 应为 32 位 hex');
    assert.match(cookieMap.get('_ntes_nuid'), /^[0-9a-f]{32}$/, '_ntes_nuid 应为 32 位 hex');
    assert.ok(cookieMap.get('_ntes_nnid').startsWith(cookieMap.get('_ntes_nuid') + ','), '_ntes_nnid = nuid + 时间戳');
    // 账号自带 Cookie 仍优先（MUSIC_U 必须带上）
    assert.equal(cookieMap.get('MUSIC_U'), 'test-cookie');

    // eapiHeader 与 Cookie 三处一致
    const { apiPath, payload } = decryptEapiParams(eapiRequest.params);
    assert.equal(apiPath, '/api/song/enhance/player/url/v1');
    const header = JSON.parse(payload.header);
    assert.equal(header.os, cookieMap.get('os'));
    assert.equal(header.appver, cookieMap.get('appver'));
    assert.equal(header.osver, cookieMap.get('osver'));
    assert.equal(header.deviceId, cookieMap.get('deviceId'), 'eapiHeader.deviceId 必须与 Cookie 里的 deviceId 完全一致');
    assert.ok(header.requestId, 'eapiHeader 仍需 requestId');
    assert.equal(JSON.stringify(payload).includes('pyncm'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('播放地址 KV 短缓存（90s）：同账号同参数第二次命中缓存，不再打上游', async () => {
  const originalFetch = globalThis.fetch;
  const env = makeEnv();
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return jsonResponse(URL_HIT); };
  try {
    const first = await callUrl('lossless', env);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(calls, 1);
    assert.ok([...env.KV.store.keys()].some((key) => key.startsWith('cache:ne:url:')), '必须写入 cache:ne:url:* 短缓存');
    const second = await callUrl('lossless', env);
    assert.equal(second.ok, true);
    assert.equal(second.data.url, first.data.url);
    assert.equal(calls, 1, '缓存命中不得再打上游');
    // 换音质档位就是另一个缓存 key → 会重新打上游
    const other = await callUrl('exhigh', env);
    assert.equal(other.ok, true);
    assert.equal(calls, 2, '不同 level 不共用缓存');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('搜索 KV 短缓存（90s）：同关键词第二次命中缓存', async () => {
  const originalFetch = globalThis.fetch;
  const env = makeEnv();
  let searchCalls = 0;
  globalThis.fetch = async () => {
    searchCalls += 1;
    return jsonResponse({ code: 200, result: { songs: [{ id: 1, name: '歌', ar: [{ name: '歌手' }], al: { name: '专辑' }, dt: 1000 }] } });
  };
  try {
    const first = await callSearch({ keywords: '测试关键词', type: 'song' }, env);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(searchCalls, 1);
    assert.ok([...env.KV.store.keys()].some((key) => key.startsWith('cache:ne:search:')), '必须写入 cache:ne:search:* 短缓存');
    const second = await callSearch({ keywords: '测试关键词', type: 'song' }, env);
    assert.equal(second.ok, true);
    assert.equal(second.data.songs.length, first.data.songs.length);
    assert.equal(searchCalls, 1, '缓存命中不得再打上游搜索');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('type=all 串行三路搜索（歌曲 → 专辑 → 歌单），不再瞬时并发打上游', async () => {
  const originalFetch = globalThis.fetch;
  const types = [];
  globalThis.fetch = async (input, init) => {
    const form = new URLSearchParams(bodyText(init && init.body));
    const type = form.get('type') || '';
    types.push(type);
    if (type === '1') return jsonResponse({ code: 200, result: { songs: [{ id: 7, name: '歌', ar: [{ name: '歌手' }], al: { name: '专辑' }, dt: 1000 }] } });
    if (type === '10') return jsonResponse({ code: 200, result: { albums: [{ id: 8, name: '专辑', picUrl: 'https://p1.music.126.net/a.jpg', artist: [{ name: '歌手' }], size: 10, publishTime: 1, company: 'c' }] } });
    if (type === '1000') return jsonResponse({ code: 200, result: { playlists: [{ id: 9, name: '歌单', coverImgUrl: 'https://p1.music.126.net/b.jpg', creator: { nickname: '用户' }, trackCount: 3, playCount: 4 }] } });
    throw new Error('未知的搜索 type: ' + type);
  };
  try {
    const body = await callSearch({ keywords: '串行测试', type: 'all' });
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.deepEqual(types, ['1', '10', '1000'], 'type=all 必须按 歌曲 → 专辑 → 歌单 顺序各打一次');
    assert.equal(body.data.songs.length, 1);
    assert.equal(body.data.albums.length, 1);
    assert.equal(body.data.playlists.length, 1);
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
