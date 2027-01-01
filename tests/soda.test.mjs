import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** esbuild 打包单个入口后 import（Node 无法直接 import .ts）。 */
async function loadModule(entry) {
  const result = await build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true, format: 'esm', platform: 'node', target: 'node22', write: false, logLevel: 'silent',
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'bs-soda-test-'));
  const file = path.join(dir, 'mod.mjs');
  writeFileSync(file, result.outputFiles[0].contents);
  const mod = await import('file://' + file);
  rmSync(dir, { recursive: true, force: true });
  return mod;
}

const { Stats } = await loadModule('src/durable/stats.ts');
const { handleSodaRoutes, takeSodaQuota, getSodaQuota, beijingDay } = await loadModule('src/routes/soda.ts');
const { verifyProxyUrl } = await loadModule('src/lib/sign.ts');
const { isAllowedProxyHost } = await loadModule('src/lib/proxy.ts');

const TEST_VID = 'v10ad6g50000da5sbdfog65llf93093g';
const TEST_KEY = 'test-key';
const TEST_API_URL = 'https://soda.example.test/';

// ===== 真实 SQLite Durable Object 场记 ===== //
/** 用 node:sqlite 模拟 Durable Object SQL 存储，跑真实的配额 upsert/take 语句。 */
function makeStatsDo() {
  const db = new DatabaseSync(':memory:');
  const exec = (sql, ...params) => {
    const stmt = db.prepare(sql);
    // INSERT ... RETURNING 也要走 all() 才能拿到行（与 Cloudflare DO 的 sql.exec 行为一致）。
    if (/^\s*(SELECT|WITH)/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return {
        toArray: () => rows,
        one: () => { if (!rows[0]) throw new Error('SQL .one() got 0 rows'); return rows[0]; },
      };
    }
    stmt.run(...params);
    return { toArray: () => [], one: () => { throw new Error('non-select .one()'); } };
  };
  const alarms = [];
  const storage = {
    sql: { exec },
    setAlarm: async (t) => { alarms.push(t); },
    getAlarm: async () => alarms[0] || null,
    transactionSync: (fn) => {
      db.exec('BEGIN IMMEDIATE');
      try { const out = fn(); db.exec('COMMIT'); return out; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  const ctx = { storage, blockConcurrencyWhile: (fn) => { fn(); } };
  return { doInstance: new Stats(ctx, {}), db };
}

/** 组装一份测试环境：KV 设置 + 汽水音乐上游 secret + 把 STATS 绑定到真实 DO 实例。 */
function makeHarness(options = {}) {
  const settings = options.settings || { soda: { enabled: true, dailyLimit: 50 } };
  const store = new Map([['settings', JSON.stringify(settings)]]);
  const { doInstance, db } = makeStatsDo();
  const pending = [];
  const stats = {
    idFromName: () => 'global',
    get: () => ({
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        return doInstance.fetch(request);
      },
    }),
  };
  const env = {
    KV: {
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async put(key, value) { store.set(key, value); },
      async delete(key) { store.delete(key); },
    },
    PROXY_SECRET: 'test-secret',
    SODA_API_URL: 'apiUrl' in options ? options.apiUrl : TEST_API_URL,
    SODA_API_KEY: 'apiKey' in options ? options.apiKey : TEST_KEY,
    STATS: stats,
  };
  const ctx = { waitUntil(promise) { pending.push(Promise.resolve(promise)); }, passThroughOnException() {} };
  return {
    env, ctx, db, doInstance,
    /** 等待 recordStat 等 waitUntil 里的统计写入落地。 */
    async flush() {
      const list = pending.splice(0, pending.length);
      await Promise.all(list);
    },
  };
}

async function waitReady() {
  // 构造函数里的 blockConcurrencyWhile 迁移是同步的，留一拍让 alarm 初始化落地。
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function callUrl(h, body) {
  const request = new Request('https://studio.example.test/api/soda/url', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const response = await handleSodaRoutes(request, h.env, h.ctx, new URL(request.url));
  await h.flush();
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}

async function callQuota(h) {
  const request = new Request('https://studio.example.test/api/soda/quota', { method: 'GET' });
  const response = await handleSodaRoutes(request, h.env, h.ctx, new URL(request.url));
  await h.flush();
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}

function jsonResponse(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** 替换全局 fetch 并在结束后恢复；返回调用记录数组。 */
async function withFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    return handler(String(url), init || {}, calls.length);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const OK_PAYLOAD = {
  url: [
    { quality: 'original', url: 'https://sf6-cdn-tos.douyinstatic.com/a.flac' },
    { quality: 'highest', url: 'https://sf6-cdn-tos.douyinstatic.com/b.m4a' },
  ],
  ekey: '',
};

// ===== 1. vid 校验 ===== //
test('非法或缺失 vid → 400 bad_vid，不请求上游、不扣配额', async () => {
  const h = makeHarness();
  await waitReady();
  await withFetch(async () => jsonResponse(OK_PAYLOAD), async (calls) => {
    for (const vid of ['', '10ad6g50000da5sbdfog65llf93093g', 'v123', 'x10ad6g50000da5sbdfog65llf93093g', 12345, null]) {
      const result = await callUrl(h, { vid });
      assert.equal(result.status, 400, 'vid=' + JSON.stringify(vid) + ' 应当 400：' + result.text);
      assert.equal(result.body.ok, false);
      assert.equal(result.body.error.code, 'bad_vid');
      assert.equal(result.body.error.message, 'vid 格式不对：汽水音乐 vid 以 v 开头，例如 v10ad6g50000da5sbdfog65llf93093g');
    }
    assert.equal(calls.length, 0, '非法 vid 不应触发上游请求');
  });
  const quota = await callQuota(h);
  assert.equal(quota.body.data.used, 0, '非法 vid 不应扣配额');
  assert.equal(quota.body.data.remaining, 50);
});

// ===== 2. 正常解析 ===== //
test('正常解析：tiers 顺序/标签/扩展名/proxyUrl 正确，响应不含上游地址、卡密与 CDN 直链', async () => {
  const h = makeHarness();
  await waitReady();
  const dayBefore = beijingDay();
  await withFetch(async () => jsonResponse(OK_PAYLOAD), async (calls) => {
    const result = await callUrl(h, { vid: TEST_VID });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.body.ok, true);
    const data = result.body.data;
    assert.equal(data.vid, TEST_VID);
    assert.equal(data.tiers.length, 2);
    assert.deepEqual(data.tiers.map((t) => t.quality), ['original', 'highest'], '顺序必须与上游一致（高→低）');
    assert.deepEqual(data.tiers.map((t) => t.label), ['原始音质', '极高音质']);
    assert.deepEqual(data.tiers.map((t) => t.ext), ['flac', 'm4a']);
    for (const tier of data.tiers) {
      assert.ok(tier.proxyUrl.startsWith('/api/proxy?'), 'proxyUrl 必须是本站签名中转链接：' + tier.proxyUrl);
      assert.deepEqual(Object.keys(tier).sort(), ['ext', 'label', 'proxyUrl', 'quality']);
    }
    const fn = new URL(data.tiers[0].proxyUrl, 'https://studio.example.test').searchParams.get('fn');
    assert.equal(fn, `汽水音乐_${TEST_VID}_original.flac`);
    const svc = new URL(data.tiers[0].proxyUrl, 'https://studio.example.test').searchParams.get('svc');
    assert.equal(svc, 'soda');
    assert.deepEqual(data.quota, { day: dayBefore, used: 1, limit: 50, remaining: 49 });
    // 上游请求本身：地址参数 + bearer 卡密
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://soda.example.test/?songid=' + TEST_VID + '&platform=qs');
    const headers = new Headers(calls[0].init.headers);
    assert.equal(headers.get('authorization'), 'bearer ' + TEST_KEY);
    // 敏感信息与上游直链绝不外泄
    assert.ok(!result.text.includes('106.55.0.102'), '响应不能出现上游 API 地址');
    assert.ok(!result.text.includes(TEST_KEY), '响应不能出现卡密');
    assert.ok(!result.text.includes('soda.example.test'), '响应不能出现上游 API 地址');
    assert.ok(!result.text.includes('douyinstatic'), '响应不能出现上游 CDN 直链');
    assert.ok(!result.text.includes('/a.flac') && !result.text.includes('/b.m4a'), '响应不能出现上游文件名');
  });
  assert.equal(beijingDay(), dayBefore, '测试期间没有跨天');
});

// ===== 3. 空响应体 ===== //
test('上游响应体为空 → 502 soda_auth，且配额照样被扣', async () => {
  const h = makeHarness();
  await waitReady();
  await withFetch(async () => new Response('   \n ', { status: 200 }), async (calls) => {
    const result = await callUrl(h, { vid: TEST_VID });
    assert.equal(result.status, 502, result.text);
    assert.equal(result.body.error.code, 'soda_auth');
    assert.equal(result.body.error.message, '外部汽水接口鉴权失败（卡密不可用或已过期）');
    assert.equal(calls.length, 1, '确实发出过一次上游请求');
  });
  const quota = await callQuota(h);
  assert.equal(quota.body.data.used, 1, '上游失败也要计数（请求已经发出去了）');
  assert.equal(quota.body.data.remaining, 49);
});

// ===== 4. 超配额 ===== //
test('超配额 → 429 quota_exceeded，且不再请求上游', async () => {
  const h = makeHarness({ settings: { soda: { enabled: true, dailyLimit: 2 } } });
  await waitReady();
  await withFetch(async () => jsonResponse(OK_PAYLOAD), async (calls) => {
    const first = await callUrl(h, { vid: TEST_VID });
    assert.equal(first.status, 200, first.text);
    const second = await callUrl(h, { vid: TEST_VID });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.body.data.quota.used, 2);
    assert.equal(second.body.data.quota.remaining, 0);
    const third = await callUrl(h, { vid: TEST_VID });
    assert.equal(third.status, 429, third.text);
    assert.equal(third.body.error.code, 'quota_exceeded');
    assert.equal(third.body.error.message, '今日汽水音乐解析配额已用完（2/2），明天 0 点（北京时间）重置');
    assert.equal(calls.length, 2, '超限后不得再发上游请求');
  });
  const quota = await callQuota(h);
  assert.equal(quota.body.data.used, 2, '超限那次请求不能把计数继续加');
  assert.equal(quota.body.data.remaining, 0);
});

// ===== 5. 配额查询 ===== //
test('GET /api/soda/quota 只读：形状正确、不扣配额、不打上游', async () => {
  const h = makeHarness();
  await waitReady();
  await withFetch(async () => jsonResponse(OK_PAYLOAD), async (calls) => {
    const before = await callQuota(h);
    assert.equal(before.status, 200, before.text);
    assert.equal(before.body.ok, true);
    assert.deepEqual(Object.keys(before.body.data).sort(), ['dailyLimit', 'day', 'enabled', 'limit', 'remaining', 'used']);
    assert.equal(before.body.data.day, beijingDay());
    assert.equal(before.body.data.used, 0);
    assert.equal(before.body.data.limit, 50);
    assert.equal(before.body.data.dailyLimit, 50);
    assert.equal(before.body.data.remaining, 50);
    assert.equal(before.body.data.enabled, true);
    assert.equal(calls.length, 0, '查配额绝不能打上游');
    // 解析一次后再查：used 变化，且查询本身不再增加计数
    await callUrl(h, { vid: TEST_VID });
    const after = await callQuota(h);
    assert.equal(after.body.data.used, 1);
    assert.equal(after.body.data.remaining, 49);
    assert.equal((await callQuota(h)).body.data.used, 1, '查询不得扣配额');
  });
});

// ===== 6. 空直链 ===== //
test('上游 url 为空数组 → ok:true 且 tiers 为空（配额仍被扣）', async () => {
  const h = makeHarness();
  await waitReady();
  await withFetch(async () => jsonResponse({ url: [], ekey: '' }), async (calls) => {
    const result = await callUrl(h, { vid: TEST_VID });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.data.vid, TEST_VID);
    assert.deepEqual(result.body.data.tiers, []);
    assert.equal(result.body.data.quota.used, 1);
    assert.equal(calls.length, 1);
  });
});

// ===== 7. 上游其它语义 ===== //
test('上游返回 {"msg":"..."} → 400 soda_bad_param（message 用上游原文）', async () => {
  const h = makeHarness();
  await waitReady();
  await withFetch(async () => jsonResponse({ msg: '歌曲不存在或需要会员' }), async () => {
    const result = await callUrl(h, { vid: TEST_VID });
    assert.equal(result.status, 400, result.text);
    assert.equal(result.body.error.code, 'soda_bad_param');
    assert.equal(result.body.error.message, '歌曲不存在或需要会员');
  });
});

test('上游返回非 JSON → 502 soda_error', async () => {
  const h = makeHarness();
  await waitReady();
  await withFetch(async () => new Response('<html>bad gateway</html>', { status: 200 }), async () => {
    const result = await callUrl(h, { vid: TEST_VID });
    assert.equal(result.status, 502, result.text);
    assert.equal(result.body.error.code, 'soda_error');
    assert.ok(result.body.error.message.startsWith('外部汽水接口返回了无法解析的数据（HTTP 200，响应：'), result.body.error.message);
  });
});

test('非 https 档位被跳过；未知 quality 用原样标签 + m4a', async () => {
  const h = makeHarness();
  await waitReady();
  const payload = {
    url: [
      { quality: 'lossless', url: 'http://sf6-cdn-tos.douyinstatic.com/a.flac' },
      { quality: 'weird', url: 'https://sf6-cdn-tos.douyinstatic.com/c.bin' },
      { quality: 'medium', url: 'https://sf6-cdn-tos.douyinstatic.com/d.m4a' },
    ],
    ekey: '',
  };
  await withFetch(async () => jsonResponse(payload), async () => {
    const result = await callUrl(h, { vid: TEST_VID });
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(result.body.data.tiers.map((t) => t.quality), ['weird', 'medium'], 'http 档位必须被跳过');
    assert.equal(result.body.data.tiers[0].label, 'weird');
    assert.equal(result.body.data.tiers[0].ext, 'm4a');
    assert.equal(result.body.data.tiers[1].label, '标准音质');
  });
});

// ===== 8. 配置与开关 ===== //
test('缺少 SODA_API_KEY / SODA_API_URL → 503 soda_not_configured，且不扣配额', async () => {
  for (const options of [{ apiKey: '' }, { apiUrl: '' }, { apiKey: '', apiUrl: '' }]) {
    const h = makeHarness(options);
    await waitReady();
    await withFetch(async () => jsonResponse(OK_PAYLOAD), async (calls) => {
      const result = await callUrl(h, { vid: TEST_VID });
      assert.equal(result.status, 503, result.text);
      assert.equal(result.body.error.code, 'soda_not_configured');
      assert.equal(result.body.error.message, '汽水音乐服务未配置（缺少 SODA_API_KEY / SODA_API_URL）');
      assert.equal(calls.length, 0);
    });
    const quota = await callQuota(h);
    assert.equal(quota.body.data.used, 0, '未配置时不应扣配额');
  }
});

test('服务停用 → 503 service_disabled，且不扣配额、不打上游', async () => {
  const h = makeHarness({ settings: { soda: { enabled: false, dailyLimit: 50 } } });
  await waitReady();
  await withFetch(async () => jsonResponse(OK_PAYLOAD), async (calls) => {
    const result = await callUrl(h, { vid: TEST_VID });
    assert.equal(result.status, 503, result.text);
    assert.equal(result.body.error.code, 'service_disabled');
    assert.equal(calls.length, 0);
  });
  const quota = await callQuota(h);
  assert.equal(quota.body.data.used, 0);
  assert.equal(quota.body.data.enabled, false);
});

// ===== 9. 配额 DO 的原子性与北京时间 ===== //
test('配额 take 走真实 SQLite upsert：刚好到达上限后开始拒绝，计数不越界', async () => {
  const h = makeHarness();
  await waitReady();
  const results = [];
  for (let i = 0; i < 4; i += 1) results.push(await takeSodaQuota(h.env, '2027-01-01', 3));
  assert.deepEqual(results, [
    { allowed: true, used: 1, limit: 3 },
    { allowed: true, used: 2, limit: 3 },
    { allowed: true, used: 3, limit: 3 },
    { allowed: false, used: 3, limit: 3 },
  ]);
  assert.equal(await getSodaQuota(h.env, '2027-01-01'), 3);
  assert.equal(await getSodaQuota(h.env, '2027-01-02'), 0, '不同自然日互相独立');
  assert.deepEqual(await takeSodaQuota(h.env, '2027-01-02', 3), { allowed: true, used: 1, limit: 3 });
});

test('并发 take 同一自然日：投入 12 次、上限 5 次 → 恰好成功 5 次', async () => {
  const h = makeHarness();
  await waitReady();
  const results = await Promise.all(
    Array.from({ length: 12 }, () => takeSodaQuota(h.env, '2027-03-05', 5)),
  );
  const allowed = results.filter((r) => r.allowed);
  assert.equal(allowed.length, 5, '允许次数必须等于 limit：' + JSON.stringify(results));
  assert.equal(await getSodaQuota(h.env, '2027-03-05'), 5);
  assert.deepEqual(allowed.map((r) => r.used).sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test('配额按北京时间（UTC+8）日期分桶，而不是 UTC 日期', async () => {
  // UTC 2026-12-31T16:30Z = 北京时间 2027-01-01 00:30
  const ts = Date.UTC(2026, 11, 31, 16, 30);
  assert.equal(beijingDay(ts), '2027-01-01');
  assert.equal(beijingDay(Date.UTC(2026, 11, 31, 15, 59)), '2026-12-31');
  // UTC 2027-01-01T00:00Z 时北京已是 1 月 1 日 08:00，仍属同一天
  assert.equal(beijingDay(Date.UTC(2027, 0, 1, 0, 0)), '2027-01-01');
});

// ===== 10. 与 /api/proxy 的衔接：签名可验、域名白名单放行 ===== //
test('汽水音乐签名可被 verifyProxyUrl 校验通过，且 CDN 域名在 soda 白名单内', async () => {
  const h = makeHarness();
  await waitReady();
  let proxyUrl = '';
  await withFetch(async () => jsonResponse(OK_PAYLOAD), async () => {
    const result = await callUrl(h, { vid: TEST_VID });
    assert.equal(result.status, 200, result.text);
    proxyUrl = result.body.data.tiers[0].proxyUrl;
  });
  const parsed = new URL(proxyUrl, 'https://studio.example.test');
  const target = await verifyProxyUrl(h.env, parsed);
  assert.ok(target, '签出来的 proxyUrl 必须能通过验签');
  assert.equal(target.service, 'soda');
  assert.equal(target.kind, 'audio');
  assert.equal(target.download, true);
  assert.equal(target.filename, `汽水音乐_${TEST_VID}_original.flac`);
  assert.equal(target.url, 'https://sf6-cdn-tos.douyinstatic.com/a.flac');
  // /api/proxy 拉取前的域名白名单
  assert.equal(isAllowedProxyHost('sf6-cdn-tos.douyinstatic.com', 'soda'), true);
  assert.equal(isAllowedProxyHost('douyinstatic.com', 'soda'), true);
  assert.equal(isAllowedProxyHost('evil.douyinstatic.com.attacker.test', 'soda'), false);
  assert.equal(isAllowedProxyHost('sf6-cdn-tos.douyinstatic.com', 'netease'), false, '不能顺手放宽 netease 白名单');
  assert.equal(isAllowedProxyHost('sf6-cdn-tos.douyinstatic.com', 'bilibili'), false);
  // 篡改签名/换 service 一律拒绝
  const tampered = new URL(proxyUrl, 'https://studio.example.test');
  tampered.searchParams.set('svc', 'netease');
  assert.equal(await verifyProxyUrl(h.env, tampered), null);
});
// ===== 11. 管理后台设置校验（soda.enabled / soda.dailyLimit）===== //
test('admin 保存设置：soda 合法值可保存，非法值 400 bad_settings', async () => {
  const { handleAdminRoutes } = await loadModule('src/routes/admin.ts');
  const { createAdminSession } = await loadModule('src/auth.ts');
  const h = makeHarness();
  await waitReady();
  h.env.ADMIN_PASSWORD = 'admin-pw-for-test';
  h.env.SESSION_SECRET = 'session-secret-for-test';

  const cookieHeader = (await createAdminSession(h.env, false)).split(';')[0];
  async function saveSettings(body) {
    const request = new Request('https://studio.example.test/api/admin/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify(body),
    });
    const response = await handleAdminRoutes(request, h.env, h.ctx, new URL(request.url));
    await h.flush();
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) };
  }

  const saved = await saveSettings({ soda: { enabled: false, dailyLimit: 30 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.data.soda, { enabled: false, dailyLimit: 30 });
  // 只改一个字段时另一个保持原值
  const partial = await saveSettings({ soda: { dailyLimit: 12 } });
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  assert.deepEqual(partial.body.data.soda, { enabled: false, dailyLimit: 12 });
  // 保存后的设置立刻影响配额接口
  const quota = await callQuota(h);
  assert.equal(quota.body.data.enabled, false);
  assert.equal(quota.body.data.limit, 12);
  assert.equal(quota.body.data.dailyLimit, 12);

  for (const bad of [0, 501, -1, 1.5, '50', null, true]) {
    const result = await saveSettings({ soda: { dailyLimit: bad } });
    assert.equal(result.status, 400, 'dailyLimit=' + JSON.stringify(bad) + ' 应当被拒绝：' + JSON.stringify(result.body));
    assert.equal(result.body.error.code, 'bad_settings');
  }
  for (const bad of ['true', 1, null]) {
    const result = await saveSettings({ soda: { enabled: bad } });
    assert.equal(result.status, 400, 'enabled=' + JSON.stringify(bad) + ' 应当被拒绝：' + JSON.stringify(result.body));
    assert.equal(result.body.error.code, 'bad_settings');
  }
  assert.equal((await saveSettings({ soda: [] })).status, 400, 'soda 必须是对象');
  assert.equal((await saveSettings({ soda: { dailyLimit: 500 } })).status, 200, '上限 500 合法');
  assert.equal((await saveSettings({ soda: { dailyLimit: 1 } })).status, 200, '下限 1 合法');
  // 被拒绝的写入不能污染已存设置
  const badWrite = await saveSettings({ soda: { dailyLimit: 9999 } });
  assert.equal(badWrite.status, 400);
  assert.equal((await callQuota(h)).body.data.limit, 1);
});
