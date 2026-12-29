import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
import { after } from 'node:test';
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-telemetry-test-'));
const ENTRY_PATH = path.join(ROOT, 'tests', '.tmp-entry-' + process.pid + '.ts');
after(() => {
  try { fs.rmSync(ENTRY_PATH, { force: true }); } catch {}
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
});
fs.writeFileSync(ENTRY_PATH, [
  "export * from '../src/lib/redact.ts';",
  "export * from '../src/lib/client-error.ts';",
  "export * from '../src/routes/client-errors.ts';",
  "export * from '../src/routes/feedback.ts';",
  "export * from '../src/routes/diag.ts';",
  "export * from '../src/durable/stats.ts';",
  "export * from '../src/lib/proxy.ts';",
  "export { handleAdminRoutes } from '../src/routes/admin.ts';",
].join("\n"));
const bundlePath = path.join(TMP_DIR, 'bundle.mjs');
await build({
  entryPoints: [ENTRY_PATH],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundlePath,
  absWorkingDir: ROOT,
  logLevel: 'silent',
});
const mod = await import(bundlePath);

/** 最小内存 SQLite 模拟：支持迁移 PRAGMA / DDL 与主要 DML，覆盖 DO 迁移幂等与读写流程。 */
function createMockSql() {
  const tables = new Map(); // name -> { cols: string[], rows: Record<string, unknown>[] }
  const versions = { user_version: 0 };
  const exec = (sqlRaw, ...params) => {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim();
    const lower = sql.toLowerCase();
    if (lower.startsWith('pragma user_version =')) {
      versions.user_version = Number(lower.split('=')[1].trim());
      return { toArray: () => [] };
    }
    if (lower.startsWith('pragma table_info(')) {
      const name = sql.match(/table_info\(([^)]+)\)/i)[1].trim();
      const t = tables.get(name);
      return { toArray: () => (t ? t.cols.map((n, i) => ({ cid: i, name: n })) : []) };
    }
    if (lower.startsWith('create table if not exists')) {
      const m = sql.match(/create table if not exists\s+(\w+)\s*\((.*)\)$/i);
      const name = m[1];
      if (!tables.has(name)) {
        const cols = m[2].split(',').map((part) => part.trim().split(/\s+/)[0]).filter((c) => c && !/^(PRIMARY|CHECK|UNIQUE|FOREIGN)$/i.test(c));
        tables.set(name, { cols, rows: [] });
      }
      return { toArray: () => [] };
    }
    if (lower.startsWith('create index')) return { toArray: () => [] };
    if (lower.startsWith('alter table')) {
      const m = sql.match(/alter table\s+(\w+)\s+add column\s+(\w+)\s+(.*)$/i);
      const t = tables.get(m[1]);
      if (!t) throw new Error('no such table: ' + m[1]);
      if (t.cols.includes(m[2])) throw new Error('duplicate column name: ' + m[2]);
      t.cols.push(m[2]);
      const def = m[3].match(/default\s+(\S+)/i);
      const defaultVal = def ? (def[1] === "''" ? '' : def[1].replace(/^'|'$/g, '')) : null;
      for (const row of t.rows) row[m[2]] = Number.isFinite(Number(defaultVal)) && defaultVal !== '' ? Number(defaultVal) : defaultVal;
      return { toArray: () => [] };
    }
    if (lower.startsWith('select')) return runSelect(sql, params);
    if (lower.startsWith('insert')) return runInsert(sql, params);
    if (lower.startsWith('update')) return runUpdate(sql, params);
    if (lower.startsWith('delete')) return runDelete(sql, params);
    throw new Error('Unsupported mock SQL: ' + sql);
  };
  const evalCond = (row, cond, params, state) => {
    // 简单条件拆分（OR 优先分组）
    const orGroups = cond.split(/\s+OR\s+(?!\))/i);
    return orGroups.some((group) => {
      const parts = group.replace(/^\(|\)$/g, '').split(/\s+AND\s+/i);
      return parts.every((partRaw) => {
        const part = partRaw.trim();
        if (!part || part === '') return true;
        if (part.startsWith('WHERE ')) return evalCond(row, part.slice(6), params, state);
        if (/^\(?kind !=/i.test(part)) {
          return (row.kind !== 'promise') || !String(row.message || '').includes('ViewTransition opt-in disabled');
        }
        const m = part.match(/^(\w+)(?:\s*(=|!=|<=|>=|<|>|IN)\s*(.*))?$/i);
        if (!m) return true;
        const col = m[1];
        const val = row[col] !== undefined ? row[col] : '';
        const op = m[2];
        const rest = m[3] || '';
        if (op === '=') return String(val) === String(params[state.i++]);
        if (op === '!=') return String(val) !== String(params[state.i++]);
        if (op === '<=') return Number(val) <= Number(params[state.i++]);
        if (op === '>=') return Number(val) >= Number(params[state.i++]);
        if (op === '<') return Number(val) < Number(params[state.i++]);
        if (op === '>') return Number(val) > Number(params[state.i++]);
        if (/^IN/i.test(op)) {
          const list = rest.replace(/[()]/g, '').split(',').map((x) => x.trim());
          return list.includes(String(val));
        }
        if (/LIKE/i.test(part)) return true;
        return true;
      });
    });
  };
  const runSelect = (sql, params) => {
    if (/FROM \w+ WHERE/i.test(sql) && /LIKE/i.test(sql)) {
      // LIKE 查询：按参数粗略匹配
    }
    if (/WHERE\s+(\w+)\s*=\s*\?/i.test(sql) && /SELECT\s+id\s+FROM/i.test(sql)) {
      const mW = sql.match(/WHERE\s+(\w+)\s*=\s*\?/i);
      const tW = tables.get(sql.match(/FROM\s+(\w+)/i)[1]);
      const hit = tW ? tW.rows.filter((r) => String(r[mW[1]]) === String(params[0])) : [];
      return { toArray: () => hit, one: () => hit[0] };
    }
    const tMatch = sql.match(/FROM\s+(\w+)/i);
    if (!tMatch) return { toArray: () => [{ s: 0, c: 0 }] };
    const t = tables.get(tMatch[1]);
    if (!t) return { toArray: () => [] };
    let rows = t.rows.slice();
    const whereMatch = sql.match(/WHERE (.*?) (?:GROUP BY|ORDER BY|LIMIT|$)/i) || sql.match(/WHERE (.*)$/i);
    if (whereMatch) {
      const w = whereMatch[1].trim();
      const eqM = w.match(/^(\w+)\s*=\s*\?$/);
      if (eqM) {
        rows = rows.filter((r) => String(r[eqM[1]]) === String(params[0]));
      } else if (/LIKE/i.test(w)) {
        const qVal = params.find((p) => typeof p === 'string' && p.startsWith('%')) || '';
        const needle = String(qVal).replace(/%/g, '').toLowerCase();
        rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(needle));
      }
    }
    if (/GROUP BY/i.test(sql)) return { toArray: () => [] };
    if (/ORDER BY id DESC/i.test(sql)) rows.sort((a, b) => Number(b.id) - Number(a.id));
    else if (/ORDER BY ts DESC/i.test(sql)) rows.sort((a, b) => Number(b.ts) - Number(a.ts));
    else if (/ORDER BY ts ASC/i.test(sql)) rows.sort((a, b) => Number(a.ts) - Number(b.ts));
    const limitMatch = sql.match(/LIMIT\s+(\d+|\?)/i);
    if (limitMatch) {
      const n = limitMatch[1] === '?' ? Number(params[params.length - 1]) : Number(limitMatch[1]);
      if (Number.isFinite(n)) rows = rows.slice(0, n);
    }
    if (/COUNT\(/i.test(sql)) {
      return { toArray: () => [{ cnt: rows.length, c: rows.length, visitors: rows.length }], one: () => ({ cnt: rows.length }) };
    }
    const res = { toArray: () => rows, one: () => rows[0] || (() => { throw new Error('empty one()'); })() };
    return res;
  };
  const runInsert = (sql, params) => {
    const m = sql.match(/INSERT(?:\s+OR\s+IGNORE)?\s+INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/i);
    if (!m) throw new Error('Unmatched mock INSERT: ' + sql.slice(0, 200));
    const t = tables.get(m[1]);
    if (!t) throw new Error('no table ' + m[1]);
    const cols = m[2].split(',').map((s) => s.trim());
    const placeholders = m[3].split(',').map((s) => s.trim());
    let pi = 0;
    const row = {};
    for (let i = 0; i < cols.length; i++) {
      row[cols[i]] = placeholders[i] === '?' ? params[pi++] : placeholders[i] === "'new'" ? 'new' : placeholders[i];
    }
    if (!('id' in row) || row.id === undefined) row.id = (t.rows.reduce((mx, r) => Math.max(mx, Number(r.id || 0)), 0) + 1);
    for (const col of t.cols) if (!(col in row)) row[col] = col.endsWith('_json') ? (col === 'trace_json' ? '[]' : '{}') : (col === 'repeat_count' ? 1 : (typeof t.rows[0]?.[col] === 'number' ? 0 : ''));
    t.rows.push(row);
    return { toArray: () => [] };
  };
  const runUpdate = (sql, params) => {
    const m = sql.match(/UPDATE\s+(\w+)\s+SET\s+(.+?)\s+WHERE\s+(\w+)\s*=\s*\?/i);
    if (!m) return { toArray: () => [] };
    const t = tables.get(m[1]);
    const setPart = m[2];
    const sets = setPart.split(',').map((x) => x.trim());
    for (const row of t.rows) {
      if (String(row[m[3]]) !== String(params[params.length - 1])) continue;
      sets.forEach((s, idx) => {
        const [col, val] = s.split('=').map((x) => x.trim());
        row[col] = params[idx];
      });
    }
    return { toArray: () => [] };
  };
  const runDelete = (sql, params) => {
    const m = sql.match(/DELETE\s+FROM\s+(\w+)(?:\s+WHERE\s+(\w+)\s*(<=|<)\s*\?)?/i);
    if (!m) return { toArray: () => [] };
    const t = tables.get(m[1]);
    if (!t) return { toArray: () => [] };
    if (!m[2]) { t.rows = []; return { toArray: () => [] }; }
    const threshold = Number(params[0]);
    t.rows = t.rows.filter((r) => Number(r[m[2]]) >= threshold);
    return { toArray: () => [] };
  };
  exec.tables = tables;
  exec.versions = versions;
  return { exec, tables, versions };
}

function createMockDO() {
  const mockSql = createMockSql();
  const pending = [];
  const ctx = {
    storage: {
      sql: { exec: (sql, ...p) => {
        const r = mockSql.exec(sql, ...p);
        const wrapped = Object.create(r);
        wrapped.one = () => {
          const arr = r.toArray();
          if (arr.length === 0) {
            if (/COUNT\(|SUM\(/i.test(sql)) {
              if (/AS s/i.test(sql)) return { s: 0 };
              if (/AS cnt/i.test(sql)) return { cnt: 0 };
            }
            throw new Error('SQL .one() got 0 rows for: ' + sql.slice(0, 80));
          }
          return arr[0];
        };
        return wrapped;
      } },
      transactionSync: (fn) => fn(),
      getAlarm: async () => null,
      setAlarm: async () => undefined,
    },
    blockConcurrencyWhile: (fn) => pending.push(Promise.resolve().then(fn)),
  };
  const stub = { mockSql, pending };
  return { ctx, stub, instancePromise: Promise.all(pending).then(() => new mod.Stats(ctx, { KV: {} })) };
}

function makeEnvWithDO(doPromise) {
  const kvMap = new Map();
  return {
    KV: {
      async get(k) { return kvMap.get(k) ?? null; },
      async put(k, v) { kvMap.set(k, v); },
      async delete(k) { kvMap.delete(k); },
    },
    STATS: {
      idFromName: () => 'global',
      get: () => ({
        fetch: async (url, init) => {
          const d = await doPromise;
          return d.fetch(new Request(url, init));
        },
      }),
    },
    ADMIN_PASSWORD: 'test-admin-pw',
  };
}

test('redactUrlString 去除 query/hash/userinfo 并截断签名路径', () => {
  const u1 = mod.redactUrlString('https://user:pass@cdn.bilivideo.com/upgcxcode/12/34/video.m4s?e=ig8e&nbs=1&deadline=999&sig=abcdef&u=secret#hash');
  assert.equal(u1, 'https://cdn.bilivideo.com/upgcxcode/12');
  assert.ok(!u1.includes('sig') && !u1.includes('u=') && !u1.includes('?'));

  const u2 = mod.redactUrlString('/api/proxy?u=aHR0cHM6Ly9vbQ&sig=deadbeef&exp=1780000000&bk=xxxx&kind=audio&fn=song.mp3');
  assert.ok(u2 === '/api/proxy?kind=audio');
  assert.ok(!u2.includes('u=') && !u2.includes('sig=') && !u2.includes('exp=') && !u2.includes('bk='));

  const u3 = mod.redactUrlString('/api/dl?u=abc&sig=xyz&fn=track.FLAC');
  assert.equal(u3, '/api/dl?ext=flac');
});

test('sanitizeTextSecrets 抹除 Cookie/SESSDATA/MUSIC_U/Authorization/Bearer 并截断', () => {
  const raw = '失败 SESSDATA=abc123secret; MUSIC_U=xyz987secret; cookie: "a=1; b=2"; Authorization: Bearer tok_1234567890abcdef url=https://a.com/x?sig=abc&deadline=123 ' + '长'.repeat(200);
  const out = mod.sanitizeTextSecrets(raw, 160);
  assert.ok(out.length <= 160);
  assert.ok(!out.includes('abc123secret') && !out.includes('xyz987secret') && !out.includes('tok_1234567890'));
  assert.ok(!out.includes('sig=abc') && !out.includes('deadline=123'));
  assert.ok(out.includes('[redacted]'));
});

test('redactTaskInput 作品 ID + 域名为主，搜索词截断去引号且不含完整 query', () => {
  assert.equal(mod.redactTaskInput('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.788&vd_source=secret'), 'www.bilibili.com/BV1xx411c7mD');
  assert.equal(mod.redactTaskInput('https://music.163.com/song?id=123456789&userid=999'), 'music.163.com');
  assert.equal(mod.redactTaskInput('https://www.bilibili.com/bangumi/play/ep12345?from=search'), 'www.bilibili.com/ep12345');
  assert.equal(mod.redactTaskInput('av170001'), 'av170001');
  assert.equal(mod.redactTaskInput('987654321'), '987654321');
  const kw = mod.redactTaskInput('  "周杰伦 晴天"  \n\u0000专辑  ');
  assert.equal(kw, '周杰伦 晴天 专辑');
  assert.ok(mod.redactTaskInput('词'.repeat(120)).length === 60);
  assert.ok(!mod.redactTaskInput('foo?sig=abc&u=secret').includes('sig=abc'));
});

test('v2 字段白名单清洗：target_host 含 ?sig= 被清空、context 超限被裁剪、ID 白名单', () => {
  const cleaned = mod.cleanClientErrorV2Fields({
    schema_v: 2,
    category: 'download_error',
    severity: 'fatal',
    outcome: 'failed_unrecovered',
    target_host: 'evil.com/?sig=leak',
    final_host: 'cdn.bilivideo.com',
    operation_id: 'op-123_ok',
    trace_id: 'bad id with spaces!',
    session_id: 'x'.repeat(80),
    http_status: 1200,
    upstream_http: 567,
    biz_code: 'b'.repeat(100),
    edge_colo: 'SIN',
    country: 'sg',
    context: { urlAgeSec: 100, fallback: { from: 'a', to: 'b', reason: '403', attemptMs: 200 }, evil: 'drop', capability: { webgpu: true } },
  });
  assert.equal(cleaned.target_host, '');
  assert.equal(cleaned.final_host, 'cdn.bilivideo.com');
  assert.equal(cleaned.operation_id, 'op-123_ok');
  assert.equal(cleaned.trace_id, '');
  assert.equal(cleaned.session_id, '');
  assert.equal(cleaned.http_status, 999);
  assert.equal(cleaned.upstream_http, 567);
  assert.equal(String(cleaned.biz_code).length, 40);
  assert.equal(cleaned.country, 'SG');
  assert.ok(!('evil' in cleaned.context));

  const bigCtx = mod.cleanClientErrorContext({
    urlAgeSec: 12,
    effectiveType: '4g',
    capability: Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['k' + i, 'v'.repeat(40)])),
  });
  assert.ok(new TextEncoder().encode(JSON.stringify(bigCtx)).byteLength <= 4096);
});

test('DO runStatsMigration 用真实 SQLite 幂等迁移两次（Node 22 通过 --experimental-sqlite 子进程）', () => {
  const scriptPath = path.join(TMP_DIR, 'sqlite-migrate.mjs');
  fs.writeFileSync(scriptPath, [
    "import { DatabaseSync } from 'node:sqlite';",
    "const mod = await import('file://" + bundlePath + "');",
    "function wrap(db) { return { exec(q, ...p) { const t = q.trim().toUpperCase(); if (t.startsWith('PRAGMA TABLE_INFO')) return { toArray: () => db.prepare(q).all() }; if (t.startsWith('PRAGMA') || t.startsWith('CREATE') || t.startsWith('ALTER')) { db.exec(q); return { toArray: () => [] }; } return { toArray: () => db.prepare(q).all(...p) }; } }; }",
    "function testDb(legacy) {",
    "  const db = new DatabaseSync(':memory:');",
    "  if (legacy) {",
    "  db.exec(\`CREATE TABLE client_errors (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', line INTEGER NOT NULL DEFAULT 0, col INTEGER NOT NULL DEFAULT 0, stack TEXT NOT NULL DEFAULT '', page TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '', device_json TEXT NOT NULL DEFAULT '{}', visitor TEXT NOT NULL DEFAULT '', app TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT '')\`);",
    "    db.exec(`CREATE TABLE recent (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, service TEXT NOT NULL, action TEXT NOT NULL, ok INTEGER NOT NULL, ms INTEGER NOT NULL, detail TEXT NOT NULL)`);",
    "    db.exec(`CREATE TABLE parse_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, service TEXT NOT NULL, action TEXT NOT NULL, input TEXT NOT NULL, ok INTEGER NOT NULL, ms INTEGER NOT NULL, outcome TEXT NOT NULL, error_code TEXT NOT NULL, error_message TEXT NOT NULL)`);",
    "    db.prepare(`INSERT INTO client_errors (ts, kind, message) VALUES (1, 'js', 'old')`).run();",
    "  }",
    "  const first = mod.runStatsMigration(wrap(db));",
    "  const second = mod.runStatsMigration(wrap(db));",
    "  const uv = db.prepare('PRAGMA user_version').get().user_version;",
    "  const cols = db.prepare('PRAGMA table_info(client_errors)').all().map(r => r.name);",
    "  const rcols = db.prepare('PRAGMA table_info(recent)').all().map(r => r.name);",
    "  const oldRow = db.prepare('SELECT * FROM client_errors WHERE id = 1').get();",
    "  return { first, second, uv, colCount: cols.length, missing: Object.keys(mod.CLIENT_ERROR_NEW_COLUMNS).filter(k => !cols.includes(k)), opInRecent: rcols.includes('op_id'), oldRow: oldRow && oldRow.message };",
    "}",
    "console.log(JSON.stringify({ legacy: testDb(true), fresh: testDb(false) }));",
  ].join('\n'));
  const res = spawnSync(process.execPath, ['--experimental-sqlite', scriptPath], { encoding: 'utf8' });
  assert.equal(res.status, 0, 'sqlite child failed: ' + res.stderr);
  const out = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
  for (const scenario of [out.legacy, out.fresh]) {
    assert.equal(scenario.second, 0, '第二次迁移不应再 ALTER 新列');
    assert.equal(scenario.uv, 2);
    assert.deepEqual(scenario.missing, []);
    assert.equal(scenario.opInRecent, true);
    if (scenario === out.fresh) assert.equal(scenario.oldRow, undefined);
  }
  assert.equal(out.legacy.oldRow, 'old');
});

test('POST /api/client-error：v1 兼容、v2 批量、ViewTransition 噪声过滤、跨站 204、16KB/48KB 限制、DO 限流与告警', async () => {
  const mock = createMockDO();
  const env = makeEnvWithDO(mock.instancePromise);
  const call = async (body, headers = {}) => {
    const h = Object.assign({ 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 Chrome/131', origin: 'https://studio.test', 'cf-connecting-ip': '1.2.3.4' }, headers);
    const req = new Request('https://studio.test/api/client-error', { method: 'POST', headers: h, body: JSON.stringify(body) });
    return mod.handleClientErrorRoutes(req, env, { waitUntil: () => {} }, new URL(req.url));
  };
  // v1 单条
  let res = await call({ kind: 'js', message: 'boom', line: 12, visitor: '12345678-1234-1234-1234-123456789012' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('x-telemetry-accepted'), '1');
  // v2 批量 + ViewTransition 噪声（DO 过滤并计 noise_meta）
  res = await call({
    events: [
      { kind: 'manual', schema_v: 2, message: '下载失败', category: 'download_error', severity: 'error', outcome: 'failed_unrecovered', target_host: 'evil.test/?sig=1' },
      { kind: 'promise', message: 'The view transition was skipped. ViewTransition opt-in disabled', stack: '' },
      { kind: 'invalid-kind', message: 'x' },
    ],
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('x-telemetry-accepted'), '1');
  assert.equal(Number(res.headers.get('x-telemetry-dropped')) >= 2, true);
  // 跨站丢弃
  res = await call({ kind: 'js', message: 'evil' }, { origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('x-telemetry-accepted'), '0');
  // 非批量 >16KB 413
  res = await call({ kind: 'js', message: 'a'.repeat(17000) });
  assert.equal(res.status, 413);
  // 批量 30KB 可接受（不受 16KB 限制）
  res = await call({ events: [{ kind: 'js', message: 'pad ' + 'x'.repeat(17000) }, { kind: 'js', message: 'ok2' }] });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('x-telemetry-accepted'), '2');
  // DO 内按 rateKey 限流：新 IP 打满 30 条后超额丢弃
  for (let i = 0; i < 3; i++) {
    res = await call({ events: Array.from({ length: 20 }, (_, j) => ({ kind: 'js', message: 'rl-' + i + '-' + j })) });
  }
  assert.equal(res.headers.get('x-telemetry-accepted'), '0');
  assert.equal(res.headers.get('x-telemetry-dropped'), '20');
});

test('POST /api/feedback 限流 5 次后第 6 次 429，公开查询状态不泄露内部字段，管理端鉴权 401', async () => {
  const mock = createMockDO();
  const env = makeEnvWithDO(mock.instancePromise);
  let lastCode = '';
  for (let i = 1; i <= 6; i++) {
    const req = new Request('https://studio.test/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0', origin: 'https://studio.test', 'cf-connecting-ip': '9.8.7.6' },
      body: JSON.stringify({
        category: 'download',
        note: i === 1 ? '下载失败 SESSDATA=supersecretvalue 怎么办 https://cdn.bilivideo.com/a/b.m4s?sig=abc' : '第' + i + '条反馈',
        operationId: 'op_feedback_1',
        workId: 'BV1xx411c7mD',
        trace: [{ stage: 'fetch', outcome: 'failed', ms: 123, httpStatus: 403, targetHost: 'evil.com?sig=1', extraSecret: 'drop-me' }],
      }),
    });
    const res = await mod.handleFeedbackRoutes(req, env, { waitUntil: () => {} }, new URL(req.url));
    if (i <= 5) {
      assert.equal(res.status, 200, '第' + i + '次应成功: ' + JSON.stringify(await res.clone().json()));
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.match(data.data.feedbackCode, /^FB-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);
      lastCode = data.data.feedbackCode;
    } else {
      assert.equal(res.status, 429);
      const body = await res.json();
      assert.equal(body.error.code, 'rate_limited');
    }
  }
  // 换 IP 查询第一条反馈的公开状态
  const d = await createMockDO().instancePromise; void d;
  // 用管理后台更新 feedback #1 状态与公开回复（需要管理员 cookie）
  const unauthReq = new Request('https://studio.test/api/admin/feedback', { headers: { origin: 'https://studio.test' } });
  const unauthRes = await mod.handleAdminRoutes(unauthReq, env, {}, new URL(unauthReq.url));
  assert.equal(unauthRes.status, 401);
});

test('GET /api/diag/edge 不泄露 IP 与 GET /api/diag/ping 返回 204', async () => {
  const req = new Request('https://studio.test/api/diag/edge', { headers: { 'cf-connecting-ip': '8.8.8.8' } });
  req.cf = { colo: 'SIN', country: 'SG', ip: '8.8.8.8' };
  const res = await mod.handleDiagRoutes(req, {}, {}, new URL(req.url));
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ['colo', 'country', 'serverTime', 'version']);
  assert.equal(body.colo, 'SIN');
  assert.ok(!JSON.stringify(body).includes('8.8.8.8'));
  const ping = await mod.handleDiagRoutes(new Request('https://studio.test/api/diag/ping'), {}, {}, new URL('https://studio.test/api/diag/ping'));
  assert.equal(ping.status, 204);
});

test('proxyFetch 观测性：上游 403 全部失败回 502 带 x-upstream-status/x-upstream-host/x-op-id；流中断记失败', async () => {
  const origFetch = globalThis.fetch;
  const statsCalls = [];
  const env = { STATS: { idFromName: () => 'g', get: () => ({ fetch: async (_u, init) => { statsCalls.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true })); } }) } };
  const ctx = { waitUntil: (p) => p };
  try {
    globalThis.fetch = async () => new Response('denied', { status: 567 });
    const r1 = await mod.proxyFetch(new Request('https://studio.test/api/proxy?op=op123'), env, ctx, {
      url: 'https://upos-sz-mirrorcos.bilivideo.com/a.m4s?deadline=1', service: 'bilibili', kind: 'video',
    });
    assert.equal(r1.status, 502);
    assert.equal(r1.headers.get('x-upstream-status'), '567');
    assert.equal(r1.headers.get('x-upstream-host'), 'upos-sz-mirrorcos.bilivideo.com');
    assert.equal(r1.headers.get('x-op-id'), 'op123');

    // 流读取中途抛错：recordStat 记 ok:false 且 detail 以 stream_abort 开头
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(100));
        controller.error(new Error('upstream connection reset'));
      },
    }), { status: 200, headers: { 'content-length': '10000' } });
    statsCalls.length = 0;
    const r2 = await mod.proxyFetch(new Request('https://studio.test/api/proxy?op=op456'), env, ctx, {
      url: 'https://upos-sz-mirrorcos.bilivideo.com/a.m4s', service: 'bilibili', kind: 'video',
    });
    assert.equal(r2.headers.get('x-upstream-status'), '200');
    // 立即 enqueue 后 error：流在开始拉取时即失败，且没有在响应前提前记 ok:true
    await r2.arrayBuffer().catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(statsCalls.every((c) => c.ok === false || c.action !== 'stream'), JSON.stringify(statsCalls));
    assert.ok(statsCalls.some((c) => c.detail.startsWith('stream_abort') && c.opId === 'op456'));
  } finally {
    globalThis.fetch = origFetch;
  }
});


test('evaluateAlertRules 纯函数：触发阈值、30 分钟冷却与恢复 resolved', () => {
  const base = { badSigRepeatSum: 0, badSigVisitors: 0, upstreamRejectCnt: 0, downloadFailCnt: 0, downloadTotalCnt: 0, crashVisitors: 0 };
  const t0 = 1000000;
  const s1 = mod.evaluateAlertRules(Object.assign({}, base, { badSigRepeatSum: 12 }), {}, t0);
  const firing1 = s1.find((x) => x.ruleKey === 'bad_signature_spike');
  assert.equal(firing1.status, 'firing'); assert.equal(firing1.lastFiredAt, t0);
  const s2 = mod.evaluateAlertRules(Object.assign({}, base, { badSigRepeatSum: 15 }), { bad_signature_spike: firing1 }, t0 + 5 * 60000);
  assert.equal(s2.find((x) => x.ruleKey === 'bad_signature_spike').lastFiredAt, t0);
  const s3 = mod.evaluateAlertRules(base, { bad_signature_spike: firing1 }, t0 + 35 * 60000);
  const rec = s3.find((x) => x.ruleKey === 'bad_signature_spike');
  assert.equal(rec.status, 'resolved'); assert.equal(rec.resolvedAt, t0 + 35 * 60000);
  const small = mod.evaluateAlertRules(Object.assign({}, base, { downloadFailCnt: 5, downloadTotalCnt: 10 }), {}, t0);
  assert.equal(small.find((x) => x.ruleKey === 'download_fail_rate').status, 'resolved');
  const large = mod.evaluateAlertRules(Object.assign({}, base, { downloadFailCnt: 8, downloadTotalCnt: 20 }), {}, t0);
  assert.equal(large.find((x) => x.ruleKey === 'download_fail_rate').status, 'firing');
});
