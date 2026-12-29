/**
 * BetterStudio 家中独立解析节点（纯 Node 内置模块，Node 20+ 零 npm 运行依赖）。
 *
 * 网络出口说明：
 *  - 本服务直接用 Node 原生 fetch 请求 api.bilibili.com，走当前机器网络直连出口（家宽）。
 *  - Node 20+ 原生 fetch（undici）默认【不读取】HTTP_PROXY / HTTPS_PROXY 环境变量；
 *    若系统开了全局 TUN 代理（如 Clash / mihomo / sing-box），请务必在代理规则里把
 *    api.bilibili.com、bilibili.com、bilivideo.com、b23.tv 设为 DIRECT（家宽直连），
 *    否则流量又绕回海外代理出口，失去大陆地域版权解除与独立风控隔离的意义。
 *
 * 安全隔离：
 *  - 只接受带 HMAC-SHA256 签名（±90s 时间窗 + nonce 防重放）的内部请求；
 *  - 只使用本机 HOME_COOKIE_FILE 里家中小号的 Cookie，绝不接收请求 body 传来的外部 Cookie。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '1.0.0';
const MAX_SKEW_MS = 90 * 1000;
const NONCE_TTL_MS = 120 * 1000;
const MAX_BODY_BYTES = 64 * 1024;

const ROUTE_ALLOWLIST = new Set([
  'POST /internal/v1/playinfo',
  'POST /internal/v1/resolve',
  'POST /internal/v1/search',
  'POST /internal/v1/collection',
  'POST /internal/v1/subtitles',
  'POST /internal/v1/qr/create',
  'POST /internal/v1/qr/poll',
  'POST /internal/account/status',
  'GET /internal/account/status',
]);

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function hmacHex(secret, text) {
  return crypto.createHmac('sha256', secret).update(text, 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('请求体过大'), { status: 413, code: 'payload_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({ raw: '', body: {} });
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON body 必须是对象'), { status: 400, code: 'bad_json' }));
          return;
        }
        resolve({ raw, body: parsed });
      } catch (e) {
        reject(Object.assign(new Error('JSON 解析失败'), { status: 400, code: 'bad_json' }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function sendJson(res, status, payload, extraHeaders) {
  const text = JSON.stringify(payload);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...(extraHeaders || {}),
  };
  res.writeHead(status, headers);
  res.end(text);
}

function readLocalCookie(cookieFile) {
  if (!cookieFile) return '';
  try {
    const raw = fs.readFileSync(cookieFile, 'utf8').trim();
    if (!raw || !/(?:^|;\s*)SESSDATA=/.test(raw)) return '';
    return raw;
  } catch (e) {
    return '';
  }
}

function maskName(name) {
  const s = String(name || '');
  if (!s) return '';
  if (s.length <= 2) return s[0] + '*';
  return s.slice(0, 2) + '***' + s.slice(-1);
}

function createMemoryKv() {
  const map = new Map();
  return {
    async get(key) {
      const hit = map.get(key);
      if (!hit) return null;
      if (hit.exp && hit.exp < Date.now()) {
        map.delete(key);
        return null;
      }
      return hit.value;
    },
    async put(key, value, opts) {
      const ttlMs = opts && opts.expirationTtl ? opts.expirationTtl * 1000 : 0;
      map.set(key, { value: String(value), exp: ttlMs ? Date.now() + ttlMs : 0 });
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

export function createHomeServer(options = {}) {
  const secret = options.secret !== undefined ? options.secret : (process.env.HOME_HMAC_SECRET || '');
  const cookieFile = options.cookieFile !== undefined
    ? options.cookieFile
    : (process.env.HOME_COOKIE_FILE || path.join(process.cwd(), 'home-cookie.txt'));
  const guestOnly = options.guestOnly !== undefined
    ? Boolean(options.guestOnly)
    : process.env.HOME_GUEST_ONLY === 'true';
  const maxConcurrent = Number(options.maxConcurrent || process.env.HOME_MAX_CONCURRENCY) || 4;
  const ratePerMin = Number(options.ratePerMin || process.env.HOME_RATE_PER_MIN) || 40;

  if (!options.core) {
    throw new Error('createHomeServer 需要传入 core（dist/bili-core.mjs 模块命名空间）');
  }
  const core = options.core;
  const startedAt = Date.now();
  const nonces = new Map(); // nonce -> expireAt
  const rateHits = [];     // 滑动窗口时间戳
  let active = 0;
  let lastUpstreamOkAt = 0;
  const memKv = createMemoryKv();
  // 传给 bilibili.ts 的 env 最小桩：不设 BILI_RELAY_URL，确保家中走家宽直连上游 API
  const envStub = { KV: memKv };

  const nonceCleaner = setInterval(() => {
    const now = Date.now();
    for (const [nonce, exp] of nonces.entries()) {
      if (exp <= now) nonces.delete(nonce);
    }
  }, 30 * 1000);
  if (typeof nonceCleaner.unref === 'function') nonceCleaner.unref();

  function chooseCookie(cookieMode) {
    const mode = String(cookieMode || 'auto');
    if (guestOnly || mode === 'guest') {
      return { cookie: '', headerMode: 'guest', mode: 'guest' };
    }
    // vip / auto：优先读家中本地小号 Cookie；缺失时回退游客
    const local = readLocalCookie(cookieFile);
    if (local) return { cookie: local, headerMode: mode === 'vip' ? 'vip' : 'auto', mode };
    return { cookie: '', headerMode: 'guest_fallback', mode: 'guest' };
  }

  async function dispatchCore(routeKey, body, cookie) {
    switch (routeKey) {
      case 'POST /internal/v1/playinfo': {
        const params = body.params && typeof body.params === 'object' ? body.params : {};
        return core.biliPlayinfo(envStub, cookie, params);
      }
      case 'POST /internal/v1/resolve': {
        const source = String(body.source || body.url || '').slice(0, 2000);
        if (!source) throw Object.assign(new Error('缺少 source'), { status: 400, code: 'bad_request', biliCode: 0, kind: 'bad_param' });
        return core.biliResolve(envStub, cookie, source);
      }
      case 'POST /internal/v1/search': {
        const params = body.params && typeof body.params === 'object' ? body.params : {};
        return core.biliSearch(envStub, cookie, params);
      }
      case 'POST /internal/v1/collection': {
        const query = body.query && typeof body.query === 'object' ? body.query : {};
        return core.biliCollection(envStub, cookie, query);
      }
      case 'POST /internal/v1/subtitles': {
        const params = body.params && typeof body.params === 'object' ? body.params : {};
        return core.biliSubtitles(envStub, cookie, params);
      }
      case 'POST /internal/v1/qr/create':
        return core.createBiliQr(envStub);
      case 'POST /internal/v1/qr/poll':
        return core.pollBiliQr(envStub, String(body.key || ''));
      case 'POST /internal/account/status':
      case 'GET /internal/account/status': {
        const local = readLocalCookie(cookieFile);
        const nav = await core.biliNav(envStub, local || '');
        return {
          hasCookie: Boolean(local),
          isLogin: Boolean(nav && nav.isLogin),
          vipStatus: nav && nav.vipStatus !== undefined ? nav.vipStatus : 0,
          vipLabel: (nav && nav.vipLabel) || '普通账号',
          mid: nav && nav.mid !== undefined ? nav.mid : undefined,
          unameMasked: maskName(nav && nav.name),
          message: (nav && nav.message) || '',
        };
      }
      default:
        throw Object.assign(new Error('not found'), { status: 404, code: 'not_found' });
    }
  }

  const server = http.createServer(async (req, res) => {
    const reqStart = Date.now();
    let routeKey = '';
    try {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();
      routeKey = method + ' ' + pathname;

      // 健康检查：不需要签名、不受并发/限流限制，绝不触发对 B 站的请求
      if (method === 'GET' && pathname === '/internal/health') {
        const hasCookie = Boolean(readLocalCookie(cookieFile));
        if (!secret) {
          sendJson(res, 503, { ok: false, service: 'betterstudio-home-node', error: 'HOME_HMAC_SECRET not configured' });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          service: 'betterstudio-home-node',
          version: VERSION,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          busy: active >= maxConcurrent,
          active,
          maxConcurrent,
          activeCookieMode: hasCookie ? 'vip' : 'guest',
          lastUpstreamOkAt,
        });
        return;
      }

      if (!pathname.startsWith('/internal/')) {
        sendJson(res, 404, { ok: false, error: { code: 'not_found' } });
        return;
      }

      // 未配置 HMAC 密钥：拒绝一切非健康路由
      if (!secret) {
        sendJson(res, 503, { ok: false, error: { code: 'secret_not_configured' } });
        return;
      }

      if (!ROUTE_ALLOWLIST.has(routeKey)) {
        sendJson(res, 404, { ok: false, error: { code: 'not_found' } });
        return;
      }

      // 鉴权头预检（GET 没有 body 时也在读完空流后统一验签）
      const tsHeader = String(req.headers['x-home-ts'] || '');
      const nonceHeader = String(req.headers['x-home-nonce'] || '');
      const sigHeader = String(req.headers['x-home-sig'] || '');
      const tsNum = Number(tsHeader);
      if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > MAX_SKEW_MS) {
        sendJson(res, 401, { ok: false, error: { code: 'unauthorized' } });
        return;
      }
      if (!/^[0-9a-f]{16,64}$/.test(nonceHeader)) {
        sendJson(res, 401, { ok: false, error: { code: 'unauthorized' } });
        return;
      }
      if (nonces.has(nonceHeader)) {
        sendJson(res, 401, { ok: false, error: { code: 'replay_detected' } });
        return;
      }

      let rawBody = '';
      let body = {};
      try {
        const readResult = await readJsonBody(req);
        rawBody = readResult.raw;
        body = readResult.body;
      } catch (bodyErr) {
        sendJson(res, bodyErr.status || 400, { ok: false, error: { code: bodyErr.code || 'bad_body' } });
        return;
      }

      // 验签串必须与 Worker 端 callHomeApi / signHomePayload 完全一致：
      // ts + '\n' + nonce + '\n' + METHOD + '\n' + pathname + '\n' + sha256Hex(rawBody)
      const expectedSig = hmacHex(secret, [tsHeader, nonceHeader, method, pathname, sha256Hex(rawBody)].join('\n'));
      if (!safeEqualHex(expectedSig, sigHeader)) {
        sendJson(res, 401, { ok: false, error: { code: 'unauthorized' } });
        return;
      }
      nonces.set(nonceHeader, Date.now() + NONCE_TTL_MS);

      // 安全：显式丢弃 body 中任何外部传入的 Cookie/SESSDATA 字段，绝不透传给 B 站
      delete body.cookie;
      delete body.cookies;
      delete body.sessdata;
      delete body.SESSDATA;

      // 并发与滑动窗口限流（不排队，超限立即 429）
      if (active >= maxConcurrent) {
        sendJson(res, 429, { ok: false, error: { code: 'home_busy', message: '家中节点并发已满' } });
        return;
      }
      const now = Date.now();
      while (rateHits.length && rateHits[0] < now - 60_000) rateHits.shift();
      if (rateHits.length >= ratePerMin) {
        sendJson(res, 429, { ok: false, error: { code: 'home_rate_limited', message: '家中节点触发每分钟频率限制' } });
        return;
      }
      rateHits.push(now);
      active += 1;

      const cookieMode = String(body.cookieMode || 'auto');
      const selected = chooseCookie(cookieMode);
      const logTag = body.bvid || (body.params && (body.params.bvid || body.params.cid || body.params.ep_id)) || body.source || '';
      try {
        const data = await dispatchCore(routeKey, body, selected.cookie);
        lastUpstreamOkAt = Date.now();
        sendJson(res, 200, { ok: true, data }, { 'x-home-cookie-mode': selected.headerMode });
        console.log('[home]', routeKey, (Date.now() - reqStart) + 'ms', '200', 'mode:' + selected.headerMode, String(logTag).slice(0, 60));
      } catch (coreErr) {
        const status = Number(coreErr && coreErr.status) || 502;
        const httpStatus = Number(coreErr && coreErr.httpStatus) || 0;
        const biliCode = Number(coreErr && coreErr.biliCode) || 0;
        const errCode = String((coreErr && coreErr.code) || 'bilibili_error');
        const kind = String((coreErr && coreErr.kind) || (status === 400 ? 'bad_param' : (biliCode === -352 || httpStatus === 412 ? 'risk' : 'biz')));
        const message = String((coreErr && coreErr.message) || '家中解析失败').slice(0, 200);
        // B 站业务错误统一用 HTTP 502（-101/-352/-10403 等放 error 字段透传），Worker 不会误判为 Tunnel 故障
        const outStatus = status === 429 ? 429 : (status >= 400 && status < 500 ? status : 502);
        sendJson(res, outStatus, {
          ok: false,
          error: { code: errCode, message, biliCode, kind, httpStatus },
        }, { 'x-home-cookie-mode': selected.headerMode });
        console.log('[home]', routeKey, (Date.now() - reqStart) + 'ms', String(outStatus), 'bili:' + biliCode, kind);
      } finally {
        active -= 1;
      }
    } catch (error) {
      sendJson(res, 500, { ok: false, error: { code: 'internal_error', message: 'internal error' } });
      console.error('[home] internal error', error instanceof Error ? error.message : String(error));
    }
  });

  server.on('close', () => {
    clearInterval(nonceCleaner);
  });

  return server;
}

async function main() {
  const { biliPlayinfo, biliResolve, biliSearch, biliCollection, biliSubtitles, biliDanmaku, biliNav, createBiliQr, pollBiliQr } =
    await import(pathToFileURL(path.join(dir, 'dist', 'bili-core.mjs')).href);
  const core = {
    biliPlayinfo, biliResolve, biliSearch, biliCollection, biliSubtitles, biliDanmaku, biliNav, createBiliQr, pollBiliQr,
  };
  const host = process.env.HOME_BIND_HOST || '127.0.0.1';
  const port = Number(process.env.HOME_PORT) || 8788;
  const server = createHomeServer({ core });
  server.listen(port, host, () => {
    const hasSecret = Boolean(process.env.HOME_HMAC_SECRET);
    console.log('[home] 家中解析服务已监听 http://' + host + ':' + port + '（HMAC 密钥：' + (hasSecret ? '已配置' : '未配置，非健康接口将返回 503') + '）');
    if (!hasSecret) {
      console.warn('[home] 请先 export HOME_HMAC_SECRET=$(openssl rand -hex 32) 再启动，或写入 /etc/betterstudio-home/env');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[home] 启动失败：', err);
    process.exit(1);
  });
}
