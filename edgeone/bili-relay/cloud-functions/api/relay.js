// KingDove Studio Bilibili API relay (EdgeOne Makers Cloud Function, Node.js 20).
// Only authenticated, signed GET requests to a small Bilibili host allowlist are forwarded.
import { createHmac, timingSafeEqual } from 'node:crypto';
import https from 'node:https';

const ALLOWED_HOSTS = new Set([
  'api.bilibili.com',
  'passport.bilibili.com',
  'comment.bilibili.com',
  'b23.tv',
  'bili2233.cn',
  'www.bilibili.com',
]);
const MAX_SKEW_MS = 5 * 60 * 1000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function fail(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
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

/**
 * 用 Node https 而不是 fetch：EdgeOne 运行时里的 fetch 会丢掉重复的 Set-Cookie 头，
 * 扫码成功后 SESSDATA 会丢，导致「登录成功但没有拿到 SESSDATA」。这里逐跳收集 raw set-cookie。
 */
function requestUpstream(target, headers, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const collect = [];
    let hops = 0;
    const visit = (url) => {
      let parsed;
      try { parsed = new URL(url); } catch (error) { reject(error); return; }
      if (parsed.protocol !== 'https:') { reject(new Error('https only')); return; }
      const req = https.request(parsed, { method: 'GET', headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const setCookie = Array.isArray(res.headers['set-cookie'])
            ? res.headers['set-cookie']
            : (res.headers['set-cookie'] ? [res.headers['set-cookie']] : []);
          for (const cookie of setCookie) collect.push(cookie);
          const status = res.statusCode || 0;
          const location = res.headers.location;
          if (location && REDIRECT_STATUS.has(status) && hops < 5) {
            hops += 1;
            try { visit(new URL(location, url).toString()); } catch (error) { reject(error); }
            return;
          }
          resolve({ status, headers: res.headers, body: Buffer.concat(chunks), setCookies: collect, finalUrl: url });
        });
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('upstream timeout')));
      req.on('error', reject);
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
  if (!allowedTarget(target)) return fail('target not allowed', 403);
  const tsNumber = Number(ts);
  if (!Number.isFinite(tsNumber) || Math.abs(Date.now() - tsNumber) > MAX_SKEW_MS) return fail('expired', 401);
  const expected = createHmac('sha256', secret).update(ts + '\n' + target).digest('hex');
  if (!sameSignature(expected, signature)) return fail('bad signature', 401);

  const requestHeaders = {};
  const pairs = [
    ['x-bili-cookie', 'cookie'],
    ['x-bili-ua', 'user-agent'],
    ['x-bili-referer', 'referer'],
    ['x-bili-origin', 'origin'],
    ['x-bili-accept', 'accept'],
    ['x-bili-accept-language', 'accept-language'],
  ];
  for (const [incoming, outgoing] of pairs) {
    const value = request.headers.get(incoming);
    if (value) requestHeaders[outgoing] = value;
  }
  if (!requestHeaders['user-agent']) requestHeaders['user-agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

  let upstream;
  try {
    upstream = await requestUpstream(target, requestHeaders);
  } catch (error) {
    return fail('upstream fetch failed', 502);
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
