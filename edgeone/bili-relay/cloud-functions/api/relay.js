// BetterStudio Bilibili API relay (EdgeOne Makers Cloud Function, Node.js 20).
// Only authenticated, signed GET requests to a small Bilibili host allowlist are forwarded.
import { createHmac, timingSafeEqual } from 'node:crypto';

const ALLOWED_HOSTS = new Set([
  'api.bilibili.com',
  'passport.bilibili.com',
  'comment.bilibili.com',
  'b23.tv',
  'bili2233.cn',
  'www.bilibili.com',
]);
const MAX_SKEW_MS = 5 * 60 * 1000;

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

  const headers = new Headers();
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
    if (value) headers.set(outgoing, value);
  }
  if (!headers.get('user-agent')) headers.set('user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36');

  let upstream;
  try {
    upstream = await fetch(target, { method: 'GET', headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  } catch (error) {
    return fail('upstream fetch failed', 502);
  }

  const body = await upstream.arrayBuffer();
  const outHeaders = new Headers();
  const skip = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie']);
  for (const [name, value] of upstream.headers) {
    if (skip.has(name.toLowerCase())) continue;
    outHeaders.set(name, value);
  }
  const setCookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
  for (const cookie of setCookies) outHeaders.append('set-cookie', cookie);
  outHeaders.set('cache-control', 'no-store');
  outHeaders.set('x-bili-final-url', encodeURIComponent(upstream.url || target));
  outHeaders.set('x-bili-relay', 'edgeone');
  return new Response(body, { status: upstream.status, headers: outHeaders });
}
