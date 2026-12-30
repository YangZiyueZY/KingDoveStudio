#!/usr/bin/env node
// 本机预览备用运行器：当本机 workerd 因内存限制无法启动时使用。
// 用 esbuild 打包同一份 src/index.ts Worker 代码，在 Node HTTP 服务器上模拟 Workers 运行时；
// KV 与用量统计使用内存模拟（不持久化），仅用于本机 / 局域网预览，不是真实 Cloudflare 运行时。
// 用法：SEED=1 PORT=8792 node tools/local-runner.mjs
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8792);
const HOST = process.env.HOST || '0.0.0.0';
const OUT = path.join(ROOT, '.local-runner', 'worker.mjs');
fs.mkdirSync(path.dirname(OUT), { recursive: true });

await build({
  entryPoints: [path.join(ROOT, 'src/index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: OUT,
  logLevel: 'error',
});
const worker = (await import('file://' + OUT + '?t=' + Date.now())).default;

function readVars(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}
const vars = readVars(path.join(ROOT, '.dev.vars'));

class MemoryKV {
  constructor() { this.map = new Map(); }
  async get(key, options) {
    const value = this.map.get(key);
    if (value === undefined) return null;
    const type = typeof options === 'string' ? options : options?.type;
    if (type === 'json') return JSON.parse(value);
    return value;
  }
  async put(key, value) { this.map.set(key, typeof value === 'string' ? value : String(value)); }
  async delete(key) { this.map.delete(key); }
  async list() { return { keys: [...this.map.keys()].map((name) => ({ name })), list_complete: true }; }
}

function makeStats() {
  const rows = [];
  // 访客活跃模拟：key = day|visitor，与真实 Stats DO 的 visitor_days 同口径。
  const visitors = new Map();
  // 前端错误日志模拟：内存保留最近 1000 条，仅用于本机预览。
  const clientErrors = [];
  let clientErrorSeq = 0;
  let clientErrorTotal = 0;
  const feedbacks = [];
  let feedbackSeq = 0;
  const alertRules = [
    { ruleKey: 'dl_fail_spike', status: 'ok', value: 0, lastFiredAt: 0, message: '下载失败率突增' },
    { ruleKey: 'js_exception_spike', status: 'ok', value: 0, lastFiredAt: 0, message: '脚本异常上报激增' },
    { ruleKey: 'capability_missing', status: 'ok', value: 0, lastFiredAt: 0, message: '浏览器关键能力缺失告警' },
  ];
  const noiseStats = { viewTransition: 0, rateLimitedDropped: 0 };
  function makeFeedbackRow(b) {
    const codeChars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    let suffix = '';
    for (let i = 0; i < 6; i++) suffix += codeChars[Math.floor(Math.random() * codeChars.length)];
    const now = Date.now();
    return {
      id: String(++feedbackSeq) + '-' + Math.random().toString(36).slice(2, 8),
      ts: now,
      feedback_code: 'FB-' + suffix,
      status: 'new',
      category: b.category || 'other',
      note: String(b.note || '').slice(0, 1000),
      app: String(b.app || ''),
      ua: String(b.ua || ''),
      page: String(b.page || ''),
      visitor: String(b.visitor || ''),
      operation_id: String(b.operationId || b.operation_id || ''),
      trace: Array.isArray(b.trace) ? b.trace : [],
      trace_json: JSON.stringify(Array.isArray(b.trace) ? b.trace : []),
      env: b.env && typeof b.env === 'object' ? b.env : {},
      env_json: JSON.stringify(b.env || {}),
      admin_note: '',
      public_reply: '',
      work_id: String(b.workId || b.work_id || ''),
    };
  }
  function pushClientErrorRow(e, headersObj) {
    const device = e.device && typeof e.device === 'object' && !Array.isArray(e.device) ? e.device : {};
    const row = {
      id: ++clientErrorSeq,
      ts: Date.now(),
      kind: String(e.kind || ''),
      message: String(e.message || ''),
      source: String(e.source || ''),
      line: Number(e.line) || 0,
      col: Number(e.col) || 0,
      stack: String(e.stack || ''),
      page: String(e.page || ''),
      ua: String(e.ua || (headersObj && typeof headersObj.get === 'function' ? headersObj.get('user-agent') : '') || ''),
      device,
      visitor: String(e.visitor || ''),
      app: String(e.app || ''),
      mode: String(e.mode || ''),
    };
    const extraKeys = ['schema_v', 'category', 'severity', 'outcome', 'stage', 'service', 'action', 'save_mode', 'channel', 'http_status', 'biz_code', 'upstream_http', 'target_host', 'final_host', 'edge_colo', 'country', 'operation_id', 'trace_id', 'session_id', 'dedup_key', 'repeat_count', 'first_ts', 'app_build', 'context'];
    for (const k of extraKeys) if (e[k] !== undefined) row[k] = e[k];
    if (e.context !== undefined && row.context_json === undefined) { try { row.context_json = JSON.stringify(e.context); } catch (err) {} }
    if (!row.dedup_key) row.dedup_key = String(row.kind) + '|' + String(row.message).slice(0, 80);
    clientErrors.push(row);
    clientErrorTotal += Math.max(1, Number(row.repeat_count) || 1);
    if (clientErrors.length > 1000) clientErrors.splice(0, clientErrors.length - 1000);
    return row;
  }
  const dayOf = (ts) => new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const shiftDay = (day, delta) => new Date(Date.parse(day + 'T00:00:00Z') + delta * 86400000).toISOString().slice(0, 10);
  const stub = {
    async fetch(url, init = {}) {
      const u = new URL(typeof url === 'string' ? url : url.url);
      if (u.pathname === '/visit') {
        let e;
        try { e = JSON.parse(init.body || '{}'); } catch { e = null; }
        if (!e || typeof e !== 'object' || Array.isArray(e)) {
          return Response.json({ ok: false, error: { code: 'bad_json', message: '请求体不是合法的 JSON 对象' } }, { status: 400 });
        }
        const visitor = String(e.visitor ?? '').trim().toLowerCase();
        if (!/^[0-9a-f]{16,64}$/.test(visitor)) {
          return Response.json({ ok: false, error: { code: 'bad_visitor', message: 'visitor 必须为 16–64 位十六进制字符串' } }, { status: 400 });
        }
        if (e.event !== 'open' && e.event !== 'use') {
          return Response.json({ ok: false, error: { code: 'bad_event', message: 'event 只支持 open 或 use' } }, { status: 400 });
        }
        const now = Date.now();
        let ts = now;
        if (e.ts !== undefined && e.ts !== null) {
          const n = Number(e.ts);
          if (!Number.isFinite(n) || n <= 0) {
            return Response.json({ ok: false, error: { code: 'bad_ts', message: 'ts 必须为毫秒时间戳' } }, { status: 400 });
          }
          ts = Math.min(Math.floor(n), now);
        }
        const day = dayOf(ts);
        const key = day + '|' + visitor;
        const row = visitors.get(key) || { day, visitor, visits: 0, uses: 0, firstTs: ts, lastTs: ts };
        if (e.event === 'open') row.visits++; else row.uses++;
        row.firstTs = Math.min(row.firstTs, ts);
        row.lastTs = Math.max(row.lastTs, ts);
        visitors.set(key, row);
        return Response.json({ ok: true, day });
      }
      if (u.pathname === '/inc') {
        const e = JSON.parse(init.body);
        const detail = e.detail || '';
        const okFlag = e.ok !== false;
        const outcome = !okFlag
          ? (['success', 'error', 'client', 'cancelled'].includes(e.outcome) && e.outcome !== 'success' ? e.outcome
            : (detail.startsWith('stream_cancel') ? 'cancelled'
              : (['method_not_allowed', 'bad_request', 'bad_json', 'bad_body'].includes(detail.split(/[:： ·]/)[0]) ? 'client' : 'error')))
          : 'success';
        rows.push({ ts: Date.now(), service: e.service, action: e.action, ok: okFlag, outcome, ms: e.ms || 0, bytes: e.bytes || 0, detail });
        if (rows.length > 500) rows.splice(0, rows.length - 500);
        return Response.json({ ok: true });
      }
      if (u.pathname === '/client-error') {
        let e;
        try { e = JSON.parse(init.body || '{}'); } catch { e = null; }
        if (!e || typeof e !== 'object') {
          return Response.json({ ok: false, error: { code: 'bad_json', message: '请求体不是合法的 JSON 对象' } }, { status: 400 });
        }
        const list = Array.isArray(e.events) ? e.events : [e];
        let accepted = 0;
        let dropped = 0;
        for (const item of list.slice(0, 50)) {
          if (!item || typeof item !== 'object' || (!item.message && !item.kind)) { dropped++; continue; }
          const msg = String(item.message || '');
          if (/Transition was aborted because of invalid state|ViewTransition opt-in disabled|Skipping view transition/i.test(msg)) { noiseStats.viewTransition++; dropped++; continue; }
          pushClientErrorRow(item, init.headers);
          accepted++;
        }
        return new Response(null, { status: 204, headers: { 'x-telemetry-accepted': String(accepted), 'x-telemetry-dropped': String(dropped) } });
      }
      if (u.pathname === '/client-errors') {
        const method = String(init.method || 'GET').toUpperCase();
        if (method === 'DELETE') {
          const cleared = clientErrors.length;
          clientErrors.length = 0;
          clientErrorTotal = 0;
          return Response.json({ ok: true, cleared });
        }
        const limit = Math.max(1, Math.min(300, Number(u.searchParams.get('limit') || 100) || 100));
        const offset = Math.max(0, Number(u.searchParams.get('cursor') || 0) || 0);
        const sev = u.searchParams.get('severity') || '';
        const cat = u.searchParams.get('category') || '';
        const stage = u.searchParams.get('stage') || '';
        const q = (u.searchParams.get('q') || '').toLowerCase();
        const hideNoise = u.searchParams.get('hideNoise') === '1';
        const list = clientErrors.slice().reverse().filter((r) => {
          if (sev && (r.severity || 'error') !== sev) return false;
          if (cat && (r.category || '') !== cat) return false;
          if (stage && (r.stage || '') !== stage) return false;
          if (hideNoise && /Transition was aborted because of invalid state|Skipping view transition/i.test(r.message)) return false;
          if (q && !(String(r.message) + String(r.source) + String(r.page) + String(r.biz_code || '')).toLowerCase().includes(q)) return false;
          return true;
        });
        const pageRows = list.slice(offset, offset + limit);
        const nextOffset = offset + limit;
        const out = {
          generatedAt: Date.now(), limit, total: clientErrorTotal, retained: clientErrors.length, errors: pageRows,
          nextCursor: nextOffset < list.length ? String(nextOffset) : null, hasMore: nextOffset < list.length,
        };
        if (u.searchParams.get('group') === '1') {
          const map = new Map();
          for (const r of list) {
            const key = r.dedup_key || r.message;
            let g = map.get(key);
            if (!g) { g = { dedupKey: key, key, category: r.category || '', severity: r.severity || '', stage: r.stage || '', bizCode: r.biz_code, httpStatus: r.http_status, targetHost: r.target_host || '', message: r.message, sampleMessage: r.message, totalCount: 0, count: 0, visitors: 0, firstTs: r.ts, lastTs: r.ts, _vis: new Set() }; map.set(key, g); }
            g.totalCount += Math.max(1, Number(r.repeat_count) || 1); g.count = g.totalCount;
            if (r.visitor) g._vis.add(r.visitor);
            g.visitors = g._vis.size || 1;
            g.firstTs = Math.min(g.firstTs, r.ts); g.lastTs = Math.max(g.lastTs, r.ts);
          }
          out.groups = Array.from(map.values()).map((g) => ({ dedupKey: g.dedupKey, key: g.key, category: g.category, severity: g.severity, stage: g.stage, bizCode: g.bizCode, httpStatus: g.httpStatus, targetHost: g.targetHost, message: g.message, sampleMessage: g.message, totalCount: g.totalCount, count: g.count, visitors: g.visitors, firstTs: g.firstTs, lastTs: g.lastTs }));
        }
        return Response.json(out);
      }
      if (u.pathname === '/client-errors/export') {
        return Response.json({ generatedAt: Date.now(), limit: 1000, total: clientErrorTotal, retained: clientErrors.length, errors: clientErrors.slice().reverse() });
      }
      if (u.pathname === '/feedback' || u.pathname === '/feedback/list' || u.pathname === '/feedback/update') {
        const method = String(init.method || 'GET').toUpperCase();
        if (u.pathname === '/feedback' && method === 'POST') {
          let b = {}; try { b = JSON.parse(init.body || '{}'); } catch { b = {}; }
          const row = makeFeedbackRow(b);
          feedbacks.push(row);
          return Response.json({ ok: true, feedbackCode: row.feedback_code, id: row.id });
        }
        if (u.pathname === '/feedback/update' || (u.pathname === '/feedback' && method === 'POST')) {
          let b = {}; try { b = JSON.parse(init.body || '{}'); } catch { b = {}; }
          const row = feedbacks.find((f) => f.id === b.id || f.feedback_code === b.id);
          if (row) {
            if (b.status) row.status = b.status;
            if (b.adminNote !== undefined) row.admin_note = b.adminNote;
            if (b.publicReply !== undefined) row.public_reply = b.publicReply;
          }
          return Response.json({ updated: !!row });
        }
        const status = u.searchParams.get('status') || '';
        const list = feedbacks.slice().reverse().filter((f) => !status || f.status === status);
        return Response.json({ items: list, total: list.length, nextCursor: null });
      }
      if (u.pathname === '/feedback/public') {
        const code = u.searchParams.get('code') || '';
        const row = feedbacks.find((f) => f.feedback_code === code);
        if (!row) return Response.json({ error: { code: 'not_found', message: '未找到该反馈编号' } }, { status: 404 });
        return Response.json({ ok: true, item: { feedbackCode: row.feedback_code, status: row.status, publicReply: row.public_reply, ts: row.ts } });
      }
      if (u.pathname === '/feedback/export') {
        return Response.json({ exportedAt: new Date().toISOString(), items: feedbacks.slice().reverse() });
      }
      if (u.pathname === '/operation') {
        const opId = u.searchParams.get('opId') || '';
        return Response.json({
          clientErrors: clientErrors.filter((r) => r.operation_id === opId).slice().reverse(),
          recent: rows.slice(-30).reverse(),
          feedback: feedbacks.filter((f) => f.operation_id === opId),
        });
      }
      if (u.pathname === '/alerts' || u.pathname === '/alerts/evaluate') {
        return Response.json({ alerts: alertRules, noise: { viewTransitionFiltered: noiseStats.viewTransition, rateLimitedDropped: 0 } });
      }
      if (u.pathname.startsWith('/operations/')) {
        const opId = decodeURIComponent(u.pathname.slice('/operations/'.length)) || u.searchParams.get('opId') || '';
        return Response.json({
          clientErrors: clientErrors.filter((r) => r.operation_id === opId).slice().reverse(),
          recent: rows.slice(-30).reverse(),
          feedback: feedbacks.filter((f) => f.operation_id === opId),
        });
      }
      if (u.pathname === '/snapshot') {
        const days = Math.max(1, Math.min(90, Number(u.searchParams.get('days') || 14)));
        const now = Date.now();
        const today = dayOf(now);
        const dayList = [];
        for (let i = days - 1; i >= 0; i--) {
          const d = new Date(Date.parse(today + 'T00:00:00Z') - i * 86400000).toISOString().slice(0, 10);
          dayList.push({ day: d, requests: 0, errors: 0, downloads: 0, bytes: 0, netease: 0, bilibili: 0, proxy: 0, clientRejected: 0, cancelled: 0 });
        }
        const byDay = new Map(dayList.map((d) => [d.day, d]));
        // 访客活跃汇总：90 天保留、DAU/WAU/MAU 与 tool 用户同真实 DO。
        const keepFrom = shiftDay(today, -89);
        for (const [key, v] of visitors) if (v.day < keepFrom) visitors.delete(key);
        const vByDay = new Map(dayList.map((d) => [d.day, { visitors: 0, visits: 0, toolUsers: 0 }]));
        for (const v of visitors.values()) {
          const agg = vByDay.get(v.day);
          if (!agg) continue;
          agg.visitors++; agg.visits += v.visits;
          if (v.uses > 0) agg.toolUsers++;
        }
        const todayRows = [...visitors.values()].filter((v) => v.day === today);
        const distinctVisitors = (from, to, toolOnly) => {
          const set = new Set();
          for (const v of visitors.values()) {
            if (v.day < from || v.day > to) continue;
            if (toolOnly && !(v.uses > 0)) continue;
            set.add(v.visitor);
          }
          return set.size;
        };
        const visitorsSummary = {
          today,
          dau: todayRows.length,
          dauYesterday: [...visitors.values()].filter((v) => v.day === shiftDay(today, -1)).length,
          wau: distinctVisitors(shiftDay(today, -6), today, false),
          mau: distinctVisitors(shiftDay(today, -29), today, false),
          visitsToday: todayRows.reduce((sum, v) => sum + v.visits, 0),
          toolDau: todayRows.filter((v) => v.uses > 0).length,
          toolWau: distinctVisitors(shiftDay(today, -6), today, true),
          daily: dayList.map((d) => ({ day: d.day, ...vByDay.get(d.day) })),
        };
        const actions = new Map();
        for (const r of rows) {
          const d = byDay.get(dayOf(r.ts));
          const isErr = !r.ok && (r.outcome || 'error') === 'error';
          const isClient = !r.ok && r.outcome === 'client';
          const isCancel = !r.ok && r.outcome === 'cancelled';
          if (d) {
            d.requests++; if (isErr) d.errors++; if (isClient) d.clientRejected++; if (isCancel) d.cancelled++; if (r.action === 'download' || r.action === 'redirect') d.downloads++; d.bytes += r.bytes;
            if (r.service === 'netease') d.netease++; if (r.service === 'bilibili') d.bilibili++; if (r.service === 'proxy') d.proxy++;
          }
          const key = r.service + '|' + r.action;
          const a = actions.get(key) || { service: r.service, action: r.action, count: 0, errors: 0, bytes: 0, clientRejected: 0, cancelled: 0 };
          a.count++; if (isErr) a.errors++; if (isClient) a.clientRejected++; if (isCancel) a.cancelled++; a.bytes += r.bytes;
          actions.set(key, a);
        }
        const rangeTotals = {
          requests: dayList.reduce((sum, d) => sum + d.requests, 0),
          errors: dayList.reduce((sum, d) => sum + d.errors, 0),
          clientRejected: dayList.reduce((sum, d) => sum + d.clientRejected, 0),
          cancelled: dayList.reduce((sum, d) => sum + d.cancelled, 0),
          downloads: dayList.reduce((sum, d) => sum + d.downloads, 0),
          bytes: dayList.reduce((sum, d) => sum + d.bytes, 0),
        };
        return Response.json({
          days, generatedAt: now, today, totals: rangeTotals, daily: dayList,
          visitors: visitorsSummary,
          actions: [...actions.values()].sort((a, b) => b.count - a.count).slice(0, 30),
          recent: rows.slice(-50).reverse(),
        });
      }
      return new Response('not found', { status: 404 });
    },
  };
  return { idFromName: (n) => n, get: () => stub };
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
};
const PUBLIC = path.join(ROOT, 'public');
const assets = {
  async fetch(request) {
    const url = new URL(request.url);
    let p = decodeURIComponent(url.pathname);
    if (p === '/' || p === '') p = '/index.html';
    // 模拟 Workers Assets 的 html_handling：/about -> /about.html
    let file = path.join(PUBLIC, p);
    if (!/\.[a-zA-Z0-9]+$/.test(p) && !p.endsWith('/')) {
      const htmlFile = path.join(PUBLIC, p + '.html');
      if (fs.existsSync(htmlFile)) file = htmlFile;
    }
    if (!file.startsWith(PUBLIC)) return new Response('forbidden', { status: 403 });
    try {
      const data = await fs.promises.readFile(file);
      return new Response(data, { headers: { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' } });
    } catch {
      return new Response('not found', { status: 404 });
    }
  },
};

function previewCookie(service, cookie) {
  const map = {};
  for (const part of cookie.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) map[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  const v = service === 'netease' ? (map.MUSIC_U || '') : (map.SESSDATA || '');
  const masked = v.length > 12 ? v.slice(0, 6) + '...' + v.slice(-4) : (v ? v.slice(0, 2) + '***' : '');
  return (service === 'netease' ? 'MUSIC_U=' : 'SESSDATA=') + masked;
}
const kv = new MemoryKV();
function firstCookieFile(dir) {
  try {
    const name = fs.readdirSync(dir).find((item) => item.endsWith('.cookie'));
    return name ? path.join(dir, name) : '';
  } catch {
    return '';
  }
}
if (process.env.SEED === '1') {
  const now = Date.now();
  // 可选：从相邻旧项目的 accounts/ 或环境变量指定的文件读取 Cookie；仓库不包含任何 Cookie。
  const neFile = process.env.NETEASE_COOKIE_FILE || firstCookieFile(path.join(ROOT, '..', 'WangYiMusic', 'accounts'));
  const blFile = process.env.BILIBILI_COOKIE_FILE || firstCookieFile(path.join(ROOT, '..', 'BiliBiliDown', 'accounts'));
  if (neFile && fs.existsSync(neFile)) {
    const neCookie = fs.readFileSync(neFile, 'utf8').trim();
    await kv.put('account:netease:ne_test', neCookie);
    await kv.put('accounts:netease', JSON.stringify([{ id: 'ne_test', service: 'netease', name: '网易云账号', enabled: true, cookiePreview: previewCookie('netease', neCookie), createdAt: now, verifyOk: true, verifyMessage: 'Cookie 可用', lastVerifiedAt: now }]));
    await kv.put('default:netease', 'ne_test');
  }
  if (blFile && fs.existsSync(blFile)) {
    const blCookie = fs.readFileSync(blFile, 'utf8').trim();
    await kv.put('account:bilibili:bl_test', blCookie);
    await kv.put('accounts:bilibili', JSON.stringify([{ id: 'bl_test', service: 'bilibili', name: 'B 站账号', enabled: true, cookiePreview: previewCookie('bilibili', blCookie), createdAt: now, verifyOk: true, verifyMessage: '验证通过', lastVerifiedAt: now }]));
    await kv.put('default:bilibili', 'bl_test');
  }
}
const env = {
  ASSETS: assets,
  KV: kv,
  STATS: makeStats(),
  ADMIN_PASSWORD: vars.ADMIN_PASSWORD,
  SESSION_SECRET: vars.SESSION_SECRET,
  PROXY_SECRET: vars.PROXY_SECRET,
  BILI_RELAY_URL: process.env.BILI_RELAY_URL || '',
  BILI_RELAY_SECRET: process.env.BILI_RELAY_SECRET || '',
  BILI_PROXY_SECRET: process.env.BILI_PROXY_SECRET || vars.BILI_PROXY_SECRET || '',
};

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
      else if (v !== undefined) headers.set(k, v);
    }
    const request = new Request(`http://${req.headers.host || ('127.0.0.1:' + PORT)}${req.url}`, { method: req.method, headers, body });
    const pending = [];
    const ctx = { waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); }, passThroughOnException() {} };
    let response = await worker.fetch(request, env, ctx);
    // 本地预览兼容：后端新路由尚未合入返回 404 时，由 STATS 内存桩直接响应
    if (response.status === 404) {
      const pu = new URL(request.url);
      const ap = pu.pathname;
      if (ap.startsWith('/api/admin/feedback') || ap.startsWith('/api/admin/alerts') || ap.startsWith('/api/admin/operations/')) {
        let stubPath = ap.replace(/^\/api\/admin/, '');
        if (stubPath === '/feedback/export') stubPath = '/feedback/list';
        else if (stubPath.startsWith('/feedback') && (request.method === 'POST' || request.method === 'PUT')) stubPath = '/feedback/update';
        const init2 = { method: stubPath.endsWith('/update') ? 'POST' : request.method, headers: headers };
        if (init2.method === 'POST') init2.body = body ? Buffer.from(body).toString('utf8') : '{}';
        const statsStub = env.STATS.get(env.STATS.idFromName('global'));
        const stubRes = await statsStub.fetch('https://stats' + stubPath + pu.search, init2);
        const stubJson = await stubRes.json().catch(() => ({}));
        let wrapped = stubJson;
        if (ap === '/api/admin/feedback/export') wrapped = { exportedAt: new Date().toISOString(), items: stubJson.items || [] };
        response = Response.json({ ok: true, data: wrapped }, { status: 200 });
      }
    }
    res.statusCode = response.status;
    for (const [k, v] of response.headers) { if (k.toLowerCase() !== 'set-cookie') res.setHeader(k, v); }
    const cookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    if (cookies.length) res.setHeader('set-cookie', cookies);
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) await once(res, 'drain');
      }
    }
    res.end();
    await Promise.all(pending);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.statusCode = 500;
    res.end(String(error));
  }
});
server.listen(PORT, HOST, () => {
  const addresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) addresses.push(info.address);
    }
  }
  console.log('KingDove Studio local runner listening on port ' + PORT);
  console.log('  http://127.0.0.1:' + PORT + '/');
  for (const addr of addresses) console.log('  http://' + addr + ':' + PORT + '/');
  if (!vars.ADMIN_PASSWORD) console.warn('  ADMIN_PASSWORD 未设置，管理后台不可登录');
});
