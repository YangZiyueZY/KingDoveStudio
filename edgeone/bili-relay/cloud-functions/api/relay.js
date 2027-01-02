// KingDove Studio Bilibili API relay (EdgeOne Makers Cloud Function, Node.js 20).
// Only authenticated, signed GET requests to a small Bilibili host allowlist are forwarded.
// POST is additionally supported (whitelist-only) via x-bili-method/x-bili-body + signature v2.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import https from 'node:https';

const ALLOWED_HOSTS = new Set([
  'api.bilibili.com',
  'passport.bilibili.com',
  'comment.bilibili.com',
  'b23.tv',
  'bili2233.cn',
  'www.bilibili.com',
  // B 站 TV 端 API / 扫码登录（去水印解析用）。
  'api.snm0516.aisee.tv',
  'passport.snm0516.aisee.tv',
  // 网易云音乐（API 链走同一 relay 时白名单收窄到这三个主机）。
  'music.163.com',
  'interface3.music.163.com',
  'interface.music.163.com',
]);
const MAX_SKEW_MS = 5 * 60 * 1000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
// POST 表单体上限（base64 解码后的字节数），防止被当成任意上传通道。
const MAX_BODY_BYTES = 64 * 1024;

/**
 * 失败响应分两类：
 * - 客户端/策略类错误（400/401/403/405/413/503）带 x-bili-relay: edgeone：Worker 端 isRelayInfraFailure()
 *   见到它就知道「这是 relay 的答复」，不会误判成 infra 故障而静默直连。
 * - 上游基础设施类错误（502 upstream fetch failed）不带该头（relayTag: false）：保持旧行为，
 *   Worker 判为 infra 后回退直连一次（relay 连不上 B 站时直连兜底有价值）。
 */
function fail(message, status, { relayTag = true } = {}) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (relayTag) headers['x-bili-relay'] = 'edgeone';
  return new Response(JSON.stringify({ error: message }), { status, headers });
}

function allowedTarget(target) {
  try {
    const url = new URL(target);
    return url.protocol === 'https:' && ALLOWED_HOSTS.has(url.hostname.toLowerCase());
  } catch (error) {
    return false;
  }
}

function sameSignature(expected, actual) {
  if (!expected || !actual || expected.length !== actual.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(actual, 'utf8'));
  } catch (error) {
    return false;
  }
}

/** 解码 x-bili-body（标准 base64）；非法编码返回 null。空字符串视为空 body。 */
function decodeBody(raw) {
  const text = String(raw || '').trim();
  if (!text) return Buffer.alloc(0);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  return Buffer.from(text, 'base64');
}

/**
 * 用 Node https 而不是 fetch：EdgeOne 运行时里的 fetch 会丢掉重复的 Set-Cookie 头，
 * 扫码成功后 SESSDATA 会丢，导致「登录成功但没有拿到 SESSDATA」。这里逐跳收集 raw set-cookie。
 * method/body 仅用于 POST（默认 GET，body 为 null 时与旧行为完全一致）。
 */
/** 跨主机跳转时必须剥离的鉴权头：账号 Cookie、Authorization、relay 内部 x-bili-*。 */
function stripSensitiveHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    if (lower === 'cookie' || lower === 'authorization' || lower.startsWith('x-bili-')) continue;
    out[name] = value;
  }
  return out;
}

function requestUpstream(target, headers, timeoutMs = 20000, method = 'GET', body = null) {
  return new Promise((resolve, reject) => {
    const collect = [];
    let hops = 0;
    let firstHost = '';
    try { firstHost = new URL(target).hostname.toLowerCase(); } catch (error) { firstHost = ''; }
    const visit = (url) => {
      let parsed;
      try { parsed = new URL(url); } catch (error) { reject(error); return; }
      if (parsed.protocol !== 'https:') { reject(new Error('https only')); return; }
      // 每一跳都重新校验主机白名单（审计 M3）：relay 不能被 302 当成通往任意主机的跳板。
      if (!allowedTarget(parsed.toString())) { reject(new Error('target not allowed')); return; }
      // 跨主机（与首跳不同 host）时剥离 Cookie / Authorization / x-bili-*，避免把账号凭据送给跳转目标。
      const hopHeaders = parsed.hostname.toLowerCase() === firstHost ? headers : stripSensitiveHeaders(headers);
      const req = https.request(parsed, { method, headers: hopHeaders }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const setCookie = Array.isArray(res.headers['set-cookie'])
            ? res.headers['set-cookie']
            : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []);
          for (const cookie of setCookie) collect.push(cookie);
          const status = res.statusCode || 0;
          const location = res.headers.location;
          // 只有 GET 才跟随跳转：POST 的 3xx 直接回给 Worker（避免把 body 转发到未知主机）。
          if (method === 'GET' && location && REDIRECT_STATUS.has(status) && hops < 5) {
            hops += 1;
            let nextUrl = '';
            try { nextUrl = new URL(location, url).toString(); } catch (error) { reject(error); return; }
            // 跳板目标先校验再跟随：下一跳主机不在白名单直接失败，不发出请求。
            let nextHost = '';
            try { nextHost = new URL(nextUrl).hostname.toLowerCase(); } catch (error) { nextHost = ''; }
            if (!nextHost || !ALLOWED_HOSTS.has(nextHost)) { reject(new Error('redirect target not allowed')); return; }
            visit(nextUrl);
            return;
          }
          resolve({ status, headers: res.headers, body: Buffer.concat(chunks), setCookies: collect, finalUrl: url });
        });
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('upstream timeout')));
      req.on('error', reject);
      if (body && body.length) req.write(body);
      req.end();
    };
    visit(target);
  });
}

export async function onRequest(context) {
  const request = context.request;
  if (request.method !== 'GET') return fail('method not allowed', 405);
  const secret = (context.env && context.env.BILI_RELAY_SECRET) || '';
  if (!secret) return fail('relay not configured', 503);
  const target = request.headers.get('x-bili-target') || '';
  const ts = request.headers.get('x-bili-ts') || '';
  const signature = request.headers.get('x-bili-sig') || '';
  const signature2 = request.headers.get('x-bili-sig2') || '';
  // relay 自身始终被 Worker 以 GET 调用；上游方法由 x-bili-method 指定（缺省 GET = 老的 v1 路径）。
  const methodHeader = (request.headers.get('x-bili-method') || 'GET').toUpperCase();
  if (methodHeader !== 'GET' && methodHeader !== 'POST') return fail('method not allowed', 405);
  if (!allowedTarget(target)) return fail('target not allowed', 403);
  const tsNumber = Number(ts);
  if (!Number.isFinite(tsNumber) || Math.abs(Date.now() - tsNumber) > MAX_SKEW_MS) return fail('expired', 401);
  let bodyBytes = null;
  if (methodHeader === 'POST') {
    bodyBytes = decodeBody(request.headers.get('x-bili-body') || '');
    if (!bodyBytes) return fail('bad body', 400);
    if (bodyBytes.length > MAX_BODY_BYTES) return fail('body too large', 413);
    // 签名 v2：HMAC-SHA256(secret, ts + '\n' + method + '\n' + target + '\n' + sha256Hex(bodyBytes))
    const bodyHash = createHash('sha256').update(bodyBytes).digest('hex');
    const expected2 = createHmac('sha256', secret).update(ts + '\n' + 'POST' + '\n' + target + '\n' + bodyHash).digest('hex');
    if (!sameSignature(expected2, signature2)) return fail('bad signature', 401);
  } else {
    // GET / v1 签名，逐字保持不变。
    const expected = createHmac('sha256', secret).update(ts + '\n' + target).digest('hex');
    if (!sameSignature(expected, signature)) return fail('bad signature', 401);
  }

  const requestHeaders = {};
  const pairs = [
    ['x-bili-cookie', 'cookie'],
    ['x-bili-ua', 'user-agent'],
    ['x-bili-referer', 'referer'],
    ['x-bili-origin', 'origin'],
    ['x-bili-accept', 'accept'],
    ['x-bili-accept-language', 'accept-language'],
    ['x-bili-buvid', 'buvid'],
    ['x-bili-app-key', 'app-key'],
    ['x-bili-env', 'env'],
    ['x-bili-content-type', 'content-type'],
  ];
  for (const [incoming, outgoing] of pairs) {
    const value = request.headers.get(incoming);
    if (value) requestHeaders[outgoing] = value;
  }
  if (!requestHeaders['user-agent']) requestHeaders['user-agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
  if (methodHeader === 'POST') {
    // Node 的 https.request 写 body 需要显式 content-length（否则走 chunked，部分网关会拒）。
    requestHeaders['content-length'] = String(bodyBytes.length);
    if (!requestHeaders['content-type']) requestHeaders['content-type'] = 'application/x-www-form-urlencoded; charset=utf-8';
  }

  let upstream;
  try {
    upstream = await requestUpstream(target, requestHeaders, 20000, methodHeader, bodyBytes);
  } catch (error) {
    // 502 是 relay 自身连不上上游：不带 x-bili-relay，让 Worker 判 infra 后回退直连一次。
    return fail('upstream fetch failed', 502, { relayTag: false });
  }

  const outHeaders = new Headers();
  const skip = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie']);
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (skip.has(name.toLowerCase())) continue;
    if (Array.isArray(value)) {
      for (const item of value) outHeaders.append(name, String(item));
    } else if (value !== undefined) {
      outHeaders.set(name, String(value));
    }
  }
  for (const cookie of upstream.setCookies) outHeaders.append('set-cookie', cookie);
  // 某些运行时/网关只保留第一个 Set-Cookie；用自定义头把 name=value 列表带过去（去掉属性以缩小体积），Worker 端优先读取。
  const cookieMap = new Map();
  for (const line of upstream.setCookies) {
    const pair = String(line).split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) cookieMap.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  const compactCookies = Array.from(cookieMap.entries()).map(([name, value]) => name + '=' + value);
  outHeaders.set('x-bili-set-cookie', encodeURIComponent(JSON.stringify(compactCookies)));
  outHeaders.set('cache-control', 'no-store');
  outHeaders.set('x-bili-final-url', encodeURIComponent(upstream.finalUrl || target));
  outHeaders.set('x-bili-relay', 'edgeone');
  return new Response(new Uint8Array(upstream.body), { status: upstream.status, headers: outHeaders });
}
