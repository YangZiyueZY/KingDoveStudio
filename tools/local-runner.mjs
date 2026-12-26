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
        rows.push({ ts: Date.now(), service: e.service, action: e.action, ok: e.ok !== false, ms: e.ms || 0, bytes: e.bytes || 0, detail: e.detail || '' });
        if (rows.length > 500) rows.splice(0, rows.length - 500);
        return Response.json({ ok: true });
      }
      if (u.pathname === '/client-error') {
        let e;
        try { e = JSON.parse(init.body || '{}'); } catch { e = null; }
        if (!e || typeof e !== 'object' || Array.isArray(e)) {
          return Response.json({ ok: false, error: { code: 'bad_json', message: '请求体不是合法的 JSON 对象' } }, { status: 400 });
        }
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
          ua: String(e.ua || ''),
          device,
          visitor: String(e.visitor || ''),
          app: String(e.app || ''),
          mode: String(e.mode || ''),
        };
        clientErrors.push(row);
        clientErrorTotal += 1;
        if (clientErrors.length > 1000) clientErrors.splice(0, clientErrors.length - 1000);
        return Response.json({ ok: true, id: row.id });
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
        return Response.json({
          generatedAt: Date.now(),
          limit,
          total: clientErrorTotal,
          retained: clientErrors.length,
          errors: clientErrors.slice().reverse().slice(0, limit),
        });
      }
      if (u.pathname === '/client-errors/export') {
        if (String(init.method || 'GET').toUpperCase() !== 'GET') {
          return Response.json({ ok: false, error: { code: 'method_not_allowed', message: '请求方法不允许' } }, { status: 405 });
        }
        return Response.json({
          generatedAt: Date.now(),
          limit: 1000,
          total: clientErrorTotal,
          retained: clientErrors.length,
          errors: clientErrors.slice().reverse(),
        });
      }
      if (u.pathname === '/snapshot') {
        const days = Math.max(1, Math.min(90, Number(u.searchParams.get('days') || 14)));
        const now = Date.now();
        const today = dayOf(now);
        const dayList = [];
        for (let i = days - 1; i >= 0; i--) {
          const d = new Date(Date.parse(today + 'T00:00:00Z') - i * 86400000).toISOString().slice(0, 10);
          dayList.push({ day: d, requests: 0, errors: 0, downloads: 0, bytes: 0, netease: 0, bilibili: 0, proxy: 0 });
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
          if (d) {
            d.requests++; if (!r.ok) d.errors++; if (r.action === 'download' || r.action === 'redirect') d.downloads++; d.bytes += r.bytes;
            if (r.service === 'netease') d.netease++; if (r.service === 'bilibili') d.bilibili++; if (r.service === 'proxy') d.proxy++;
          }
          const key = r.service + '|' + r.action;
          const a = actions.get(key) || { service: r.service, action: r.action, count: 0, errors: 0, bytes: 0 };
          a.count++; if (!r.ok) a.errors++; a.bytes += r.bytes;
          actions.set(key, a);
        }
        const rangeTotals = {
          requests: dayList.reduce((sum, d) => sum + d.requests, 0),
          errors: dayList.reduce((sum, d) => sum + d.errors, 0),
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
    const response = await worker.fetch(request, env, ctx);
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
