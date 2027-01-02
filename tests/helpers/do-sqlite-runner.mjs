import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import path from 'node:path';

const root = process.cwd();
const res = await build({
  entryPoints: [path.join(root, 'src/durable/stats.ts')],
  bundle: true, format: 'esm', platform: 'node', target: 'node22', write: false,
});
const code = Buffer.from(res.outputFiles[0].contents).toString('utf8');
const tmpFile = path.join(process.argv[2], 'stats-do.mjs');
(await import('node:fs')).writeFileSync(tmpFile, code);
const { Stats, runStatsMigration } = await import(tmpFile);

function makeAdapter() {
  const db = new DatabaseSync(':memory:');
  return {
    exec(sql, ...params) {
      // CF Durable Object SQL API 兼容：exec(query, ...params).toArray() / .one()
      const flat = params.flat ? params : [params];
      const stmt = db.prepare(sql);
      const clean = Array.isArray(params) && params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
      // 现有代码调用方式是 sql.exec(query, p1, p2...)
      const args = params;
      if (/^\s*(SELECT|WITH)/i.test(sql)) {
        const rows = stmt.all(...args);
        return { toArray: () => rows, one: () => { if (!rows[0]) throw new Error('SQL .one() got 0 rows'); return rows[0]; } };
      }
      const info = stmt.run(...args);
      return { toArray: () => [], one: () => { throw new Error('non-select .one()'); } };
    },
    _db: db,
  };
}
const sql = makeAdapter();
const alarms = [];
const ctx = {
  storage: {
    sql,
    setAlarm: async (t) => { alarms.push(t); },
    getAlarm: async () => alarms[0] || null,
    transactionSync: (fn) => {
      sql._db.exec('BEGIN IMMEDIATE');
      try { const out = fn(); sql._db.exec('COMMIT'); return out; }
      catch (e) { sql._db.exec('ROLLBACK'); throw e; }
    },
  },
  blockConcurrencyWhile: (fn) => { fn(); },
};
const env = {};
const doInstance = new Stats(ctx, env);
await new Promise((r) => setTimeout(r, 50));

async function call(p, method = 'GET', body, query) {
  const u = 'https://stats' + p + (query ? '?' + new URLSearchParams(query).toString() : '');
  const init = { method, headers: { 'content-type': 'application/json' } };
  if (body !== undefined && body !== null) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const r = await doInstance.fetch(new Request(u, init));
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch (e) {}
  return { status: r.status, json: j, text };
}

// 1. recordStat /inc（含 parse_tasks task 字段）
let r = await call('/inc', 'POST', { service: 'bilibili', action: 'playinfo', ok: false, ms: 120, detail: 'region:-10403', opId: 'op_test_1', task: { input: 'https://b23.tv/ep511938?x=1', outcome: '', errorCode: 'bilibili_region', errorMessage: '地区不可看' } });
assert.equal(r.status, 200, '/inc failed: ' + r.text);
r = await call('/inc', 'POST', { service: 'bilibili', action: 'playinfo', ok: true, ms: 80, bytes: 1024, detail: 'via:home' });
assert.equal(r.status, 200);

// 2. 写入 v1 与 v2 错误（触发真实 37 列 INSERT）
r = await call('/client-error', 'POST', { rateKey: 'rk1', events: [
  { kind: 'promise', message: 'ViewTransition opt-in disabled', stack: '' },
  { kind: 'manual', schema_v: 2, category: 'download_error', severity: 'error', message: '下载失败：写入被拒', stage: 'write-sink', service: 'bilibili', save_mode: 'fs_picker', channel: 'worker_proxy', http_status: 502, biz_code: 'upstream_error', upstream_http: 567, target_host: 'upos-hz-mirrorakam.akamaized.net', operation_id: 'op_test_1', session_id: 'sess_1', trace_id: 'tr_1', dedup_key: 'dk_1', repeat_count: 2, visitor: 'a'.repeat(64), context: { urlAgeSec: 12, fallback: { from: 'direct', to: 'proxy', reason: 'timeout', attemptMs: 12000 } } },
  { kind: 'promise', schema_v: 2, category: 'exception', message: 'bad_signature expired', biz_code: 'bad_signature', http_status: 403, operation_id: 'op_test_1', dedup_key: 'dk_sig', visitor: 'b'.repeat(64), context: {} },
] });
assert.equal(r.status, 200, '/client-error failed: ' + r.text);
assert.equal(r.json.accepted, 2, 'expected 2 accepted (1 noise dropped), got ' + JSON.stringify(r.json));
assert.equal(r.json.dropped, 1);

const ce = await call('/client-errors', 'GET', null, { limit: 50 });
assert.equal(ce.status, 200);
assert.equal(ce.json.errors.length, 2, 'should read back 2 stored errors: ' + ce.json.errors.length);

const grp = await call('/client-errors', 'GET', null, { group: 1 });
assert.equal(grp.status, 200, 'group query failed: ' + grp.text);

const op = await call('/operation', 'GET', null, { opId: 'op_test_1' });
assert.equal(op.status, 200, 'operation failed: ' + op.text);
assert.ok(op.json.clientErrors.length >= 1, 'operation should find clientErrors');

// 3. 导出、快照、诊断任务
assert.equal((await call('/client-errors/export')).status, 200);
assert.equal((await call('/snapshot', 'GET', null, { days: 14 })).status, 200);
assert.equal((await call('/tasks')).status, 200);

// 4. 反馈写入、查询、更新、公开查状态
r = await call('/feedback', 'POST', { rateKey: 'rk-fb', report: { category: 'download', note: '下载失败测试 cookie: SESSDATA=secret123', operation_id: 'op_test_1', work_id: 'BV1xx', env: { viewport: '400x800' }, trace: [{ stage: 'write-sink', outcome: 'failed', ms: 100 }] } });
assert.equal(r.status, 200, '/feedback create failed: ' + r.text);
const fbCode = r.json.feedbackCode;
assert.ok(fbCode.startsWith('FB-'));
const fbId = r.json.id;
const fbList = await call('/feedback/list', 'GET', null, { status: 'new' });
assert.equal(fbList.json.items.length, 1);
assert.ok(!JSON.stringify(fbList.json.items[0]).includes('secret123'), 'feedback note must be redacted in DO!');
const fbUpd = await call('/feedback/update', 'POST', { id: Number(fbId), status: 'triaged', adminNote: '内部备注', publicReply: '正在跟进' });
assert.equal(fbUpd.status, 200, 'feedback update failed: ' + fbUpd.text);
const fbPub = await call('/feedback/public', 'GET', null, { code: fbCode });
assert.equal(fbPub.status, 200);
assert.equal(fbPub.json.item.status, 'triaged');
assert.equal(fbPub.json.item.publicReply, '正在跟进');
assert.equal((await call('/feedback/export')).status, 200);

// 5. 告警评估与获取
const al = await call('/alerts/evaluate', 'POST', {});
assert.equal(al.status, 200, 'alerts evaluate failed: ' + al.text);
assert.equal((await call('/alerts')).status, 200);

// 6. 短缓存 / 限流计数器（替代 KV 高频写）：写入、读取、自增、删除、过期
r = await call('/cache/set', 'POST', { key: 'cache:bili:search:demo', value: JSON.stringify({ items: [1, 2, 3] }), ttlSec: 90 });
assert.equal(r.status, 200, '/cache/set failed: ' + r.text);
r = await call('/cache/get', 'POST', { key: 'cache:bili:search:demo' });
assert.equal(r.status, 200, '/cache/get failed: ' + r.text);
assert.deepEqual(JSON.parse(r.json.value), { items: [1, 2, 3] }, '缓存值应原样读回');
r = await call('/cache/get', 'POST', { key: 'cache:missing:key' });
assert.equal(r.json.value, null, '未命中返回 value:null');
// 过期即失效
r = await call('/cache/set', 'POST', { key: 'cache:expired', value: '"x"', ttlSec: 1 });
assert.equal(r.status, 200);
sql._db.prepare('UPDATE cache_kv SET exp = ? WHERE k = ?').run(Date.now() - 1, 'cache:expired');
r = await call('/cache/get', 'POST', { key: 'cache:expired' });
assert.equal(r.json.value, null, '过期缓存必须视为未命中');
// 限流计数：连续自增并保持窗口计数
for (const expect of [1, 2, 3]) {
  r = await call('/counter/incr', 'POST', { key: 'rl:test:1720000000', ttlSec: 60 });
  assert.equal(r.status, 200, '/counter/incr failed: ' + r.text);
  assert.equal(r.json.count, expect, '计数应为 ' + expect + '，实际 ' + r.json.count);
}
assert.equal((await call('/cache/delete', 'POST', { key: 'rl:test:1720000000' })).status, 200);
r = await call('/cache/get', 'POST', { key: 'rl:test:1720000000' });
assert.equal(r.json.value, null, '删除后应读不到');
// ttlSec = 0 → 永不过期（设置 / 账号等长期数据，读取不受时间影响）
r = await call('/cache/set', 'POST', { key: 'settings', value: '{"site":{"title":"t"}}', ttlSec: 0 });
assert.equal(r.status, 200, 'ttlSec=0 应允许（永不过期）: ' + r.text);
r = await call('/cache/get', 'POST', { key: 'settings' });
assert.equal(r.json.value, '{"site":{"title":"t"}}', '永不过期的值应能读回');
assert.equal(Number(r.json.exp), 0, 'exp 应为 0 表示永不过期');
// 清理不会删掉永不过期的行
sql._db.prepare('DELETE FROM cache_kv WHERE exp > 0 AND exp <= ?').run(Date.now());
r = await call('/cache/get', 'POST', { key: 'settings' });
assert.equal(r.json.value, '{"site":{"title":"t"}}', '过期清理不得删除 exp=0 的长期数据');
// 参数校验
assert.equal((await call('/cache/set', 'POST', { key: 'k', value: 'v', ttlSec: -1 })).status, 400);
assert.equal((await call('/cache/set', 'POST', { key: '', value: 'v', ttlSec: 10 })).status, 400);
assert.equal((await call('/counter/incr', 'POST', { key: 'rl:x', ttlSec: 0 })).status, 400, '计数器必须带正 TTL');

// 7. 重复删除错误接口
assert.equal((await call('/client-errors', 'DELETE')).status, 200);
console.log('ALL REAL SQLITE DO E2E CHECKS PASSED');
process.exit(0);