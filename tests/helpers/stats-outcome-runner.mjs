import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFileSync } from 'node:fs';

const root = process.argv[2];
const tmp = process.argv[3];
const entry = path.join(tmp, 'entry.ts');
writeFileSync(entry, [
  `export { Stats } from '${path.join(root, 'src/durable/stats.ts')}';`,
  `export { classifyFailureOutcome } from '${path.join(root, 'src/stats.ts')}';`,
  `export { handleNeteaseRoutes } from '${path.join(root, 'src/routes/netease.ts')}';`,
  `export { handleBilibiliRoutes } from '${path.join(root, 'src/routes/bilibili.ts')}';`,
  `export { proxyFetch } from '${path.join(root, 'src/lib/proxy.ts')}';`,
].join('\n'));
const res = await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', target: 'node22', write: false, absWorkingDir: root });
const modPath = tmp + '/bundle.mjs';
writeFileSync(modPath, Buffer.from(res.outputFiles[0].contents).toString('utf8'));
const mod = await import(modPath);
const { Stats } = mod;
assert.equal(mod.classifyFailureOutcome({ status: 405 }), 'client');
assert.equal(mod.classifyFailureOutcome({ status: 503 }), 'error');
assert.equal(mod.classifyFailureOutcome({ cancelled: true }), 'cancelled');
assert.equal(mod.classifyFailureOutcome({ code: 'stream_cancel' }), 'cancelled');
assert.equal(mod.classifyFailureOutcome({ code: 'netease_error' }), 'error');

const db = new DatabaseSync(':memory:');
const sql = {
  exec(query, ...params) {
    const stmt = db.prepare(query);
    if (/^\s*(SELECT|WITH)/i.test(query)) {
      const rows = stmt.all(...params);
      return { toArray: () => rows, one: () => rows[0] || {} };
    }
    stmt.run(...params);
    return { toArray: () => [] };
  },
};
const ctxDo = { storage: { sql, transactionSync: (fn) => fn(), setAlarm: () => {}, getAlarm: () => null }, blockConcurrencyWhile: (fn) => fn() };
const doInstance = new Stats(ctxDo, {});
const stub = { fetch: (u, init) => doInstance.fetch(new Request(u, init)) };

// 预置旧格式 recent 行（outcome 为空、detail 为历史 stream_cancel），验证兼容派生。
const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
db.prepare(`INSERT INTO recent (ts, service, action, ok, ms, detail, outcome) VALUES (?, 'netease', 'download', 0, 250, 'stream_cancel:m701.music.126.net:5910528', '')`).run(Date.now());
db.prepare(`INSERT INTO daily (day, requests, errors, downloads) VALUES (?, 1, 1, 1)`).run(today);

const kvData = new Map([
  ['accounts:netease', JSON.stringify([{ id: 'a1', service: 'netease', label: 'test', enabled: true, addedAt: 1 }])],
  ['default:netease', 'a1'],
  ['account:netease:a1', 'MUSIC_U=abc123def456; os=pc'],
]);
const kv = { get: async (k) => kvData.get(k) || null, put: async (k, v) => kvData.set(k, String(v)), delete: async (k) => kvData.delete(k) };
const env = { KV: kv, STATS: { idFromName: () => 'g', get: () => stub } };
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const dispatch = async (handler, method, pathAndQuery, body) => {
  const req = new Request('https://studio.test' + pathAndQuery, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) });
  const res = await handler(req, env, ctx, new URL(req.url));
  await Promise.all(pending.splice(0));
  return res;
};

// 1) 405：GET 请求只支持 POST 的接口（凌晨扫描场景）
let r = await dispatch(mod.handleNeteaseRoutes, 'GET', '/api/netease/url');
assert.equal(r.status, 405);
r = await dispatch(mod.handleBilibiliRoutes, 'POST', '/api/bilibili/search');
assert.equal(r.status, 405);
// 2) 400：GET 接口缺参数
r = await dispatch(mod.handleNeteaseRoutes, 'GET', '/api/netease/lyric');
assert.equal(r.status, 400);
r = await dispatch(mod.handleBilibiliRoutes, 'GET', '/api/bilibili/danmaku');
assert.equal(r.status, 400);

const origFetch = globalThis.fetch;
try {
  // 3) 上游真实故障：mock 网易云返回 HTTP 502
  globalThis.fetch = async () => new Response('bad gateway', { status: 502 });
  r = await dispatch(mod.handleNeteaseRoutes, 'POST', '/api/netease/url', { id: 1885551650, level: 'lossless' });
  assert.equal(r.status, 502);

  // 4) 客户端取消流 -> cancelled
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(1024)); },
  }), { status: 200, headers: { 'content-type': 'audio/flac' } });
  const sr = await mod.proxyFetch(new Request('https://studio.test/api/proxy'), env, ctx, { url: 'https://m701.music.126.net/a.flac', service: 'netease', kind: 'audio', download: true });
  const reader = sr.body.getReader();
  await reader.read();
  await reader.cancel('client closed');

  // 5) 上游流中断 -> error
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(64)); c.error(new Error('upstream reset')); },
  }), { status: 200 });
  const ar = await mod.proxyFetch(new Request('https://studio.test/api/proxy'), env, ctx, { url: 'https://m701.music.126.net/b.flac', service: 'netease', kind: 'audio' });
  await ar.arrayBuffer().catch(() => {});
  await new Promise((res2) => setTimeout(res2, 50));
} finally { globalThis.fetch = origFetch; }
await Promise.all(pending.splice(0));

const snap = await (await stub.fetch('https://stats/snapshot?days=1', { method: 'GET' })).json();
const recent = snap.recent;
const byOutcome = (o) => recent.filter((x) => x.outcome === o);
assert.equal(byOutcome('client').length, 4, 'expected 4 client rejections: ' + JSON.stringify(recent));
assert.equal(byOutcome('cancelled').length, 2, 'expected 2 cancelled (new + legacy derived): ' + JSON.stringify(recent));
assert.ok(byOutcome('client').some((x) => x.detail.includes('method_not_allowed') && x.detail.includes('POST') && x.detail.includes('GET')), 'method detail should include allowed and actual methods');
assert.ok(byOutcome('client').some((x) => x.detail.includes('bad_request') && x.detail.length > 'bad_request'.length), '400 detail should include message');
assert.ok(byOutcome('error').some((x) => x.detail.startsWith('netease_error · ') && x.detail.length > 20), 'netease_error detail should include reason: ' + JSON.stringify(byOutcome('error')));
assert.ok(byOutcome('error').some((x) => x.detail.startsWith('stream_abort')), 'stream_abort should remain service error');

assert.equal(snap.totals.errors, 3, 'errors only counts service failures (2 new + 1 legacy daily row): ' + JSON.stringify(snap.totals));
assert.equal(snap.totals.clientRejected, 4, 'clientRejected counted separately');
assert.equal(snap.totals.cancelled, 1, 'new cancelled counted separately; legacy daily aggregate not rewritten');
const todayRow = snap.daily.find((d) => d.day === snap.today);
assert.equal(todayRow.errors, 3);
assert.equal(todayRow.clientRejected, 4);
assert.equal(todayRow.cancelled, 1);
const dlAction = snap.actions.find((a) => a.action === 'download');
assert.equal(dlAction.cancelled, 1);
assert.equal(dlAction.errors, 0, 'cancelled download must not count as download error');
const streamAction = snap.actions.find((a) => a.action === 'stream');
assert.equal(streamAction.errors, 1, 'stream_abort counts as stream error');
console.log('OUTCOME E2E PASSED');
