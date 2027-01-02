import type { Env } from '../env';
import { fetchUpstream } from './upstream';

/** 允许经 EdgeOne 中转的 B 站上游主机（只放行 API / 登录 / 弹幕 / 短链）。 */
const RELAY_HOSTS = new Set([
  'api.bilibili.com',
  'passport.bilibili.com',
  'comment.bilibili.com',
  'b23.tv',
  'bili2233.cn',
  'www.bilibili.com',
  // B 站 TV 端 API / 扫码登录（去水印解析用）。
  'api.snm0516.aisee.tv',
  'passport.snm0516.aisee.tv',
]);
const RELAY_PATH = '/api/relay';
const RELAY_DERIVE_LABEL = 'betterstudio-bili-relay-v1';

const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface BiliFetchOptions {
  /** 强制直连上游，不走 relay。 */
  direct?: boolean;
  /** relay 自身 infra 失败时是否回退直连一次（默认 true；412 风控绝不回退）。 */
  directFallback?: boolean;
  /** 回退直连超时（默认 4000ms）。 */
  directTimeoutMs?: number;
  /** 上游方法：缺省 GET（老的 v1 签名路径）；'POST' 走 v2 签名 + x-bili-body。 */
  method?: 'GET' | 'POST';
  /** POST 表单体（字符串 / URLSearchParams / Uint8Array）；base64 后放进 x-bili-body。 */
  body?: string | URLSearchParams | Uint8Array;
}

/** 标记为 relay 基础设施故障的 Response 头。 */
export function tagRelayInfraFailure(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('x-bili-relay-error', '1');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** 判断返回的非 2xx 是否为 relay 自身失败（而非上游 B 站返回的业务/风控响应）。 */
export function isRelayInfraFailure(response: Response): boolean {
  if (response.headers.get('x-bili-relay-error') === '1') return true;
  if (response.headers.get('x-bili-relay') === 'edgeone') return false;
  if (response.status === 412) return false;
  return response.status === 401 || response.status === 403 || response.status >= 500;
}

async function signHmac(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));
}

function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

/** 把 POST body 归一成字节；不认识的类型返回 null（调用方退化为空 body）。 */
function toBodyBytes(body: unknown): Uint8Array | null {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return encoder.encode(body);
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return encoder.encode(body.toString());
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return null;
}

/** EdgeOne 中转没有专用 Worker secret 时，从现有 PROXY_SECRET 派生一把专用 key。 */
async function relayKey(env: Env): Promise<string> {
  const explicit = (env.BILI_RELAY_SECRET || '').trim();
  if (explicit) return explicit;
  const proxySecret = (env.PROXY_SECRET || '').trim();
  if (!proxySecret) return '';
  return signHmac(proxySecret, RELAY_DERIVE_LABEL);
}

async function relayConfig(env: Env): Promise<{ url: string; key: string } | null> {
  const base = (env.BILI_RELAY_URL || '').trim().replace(/\/+$/, '');
  if (!base) return null;
  const key = await relayKey(env);
  if (!key) return null;
  return { url: base, key };
}

export function isRelayTarget(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && RELAY_HOSTS.has(parsed.hostname.toLowerCase());
  } catch (error) {
    return false;
  }
}

/**
 * B 站上游 GET；命中白名单且配置了 EdgeOne relay 时走中转，否则维持直连。
 * POST（options.method === 'POST'）走 relay 的签名 v2：仍以 GET 调 relay，上游方法/表单体
 * 放在 x-bili-method / x-bili-body，签名 x-bili-sig2 = HMAC(secret, ts\nPOST\ntarget\nsha256Hex(body))。
 * 仅在 relay 自身 infra 失败（网络异常/超时/无 x-bili-relay: edgeone 的 5xx）时回退一次直连；
 * 上游返回 412 风控时绝不换直连硬撞。
 */
export async function biliFetch(
  env: Env,
  url: string,
  init: RequestInit = {},
  timeoutMs = 6000,
  options: BiliFetchOptions = {},
): Promise<Response> {
  const method: 'GET' | 'POST' = String(options.method || init.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
  const rawBody = options.body !== undefined ? options.body : init.body;
  const bodyBytes = method === 'POST' ? toBodyBytes(rawBody) : null;
  // 直连回退用的 init：GET 时保持原引用不变（零回归）；POST 时补上 method/body。
  const directInit: RequestInit = method === 'POST'
    ? { ...init, method: 'POST', ...(bodyBytes ? { body: bodyBytes as unknown as BodyInit } : {}) }
    : init;
  const config = !options.direct && isRelayTarget(url) ? await relayConfig(env) : null;
  if (!config) return fetchUpstream(url, directInit, timeoutMs);
  const source = new Headers(init.headers);
  const ts = String(Date.now());
  const signature = await signHmac(config.key, ts + '\n' + url);
  const headers: Record<string, string> = {
    'x-bili-target': url,
    'x-bili-ts': ts,
    'x-bili-sig': signature,
    'x-bili-ua': source.get('user-agent') || '',
    'x-bili-referer': source.get('referer') || '',
    'x-bili-origin': source.get('origin') || '',
    'x-bili-accept': source.get('accept') || '',
    'x-bili-accept-language': source.get('accept-language') || '',
  };
  // TV 端设备指纹 / 表单头：调用方显式给了才透传，缺省不发。
  const passthrough: Array<[string, string]> = [
    ['buvid', 'x-bili-buvid'],
    ['app-key', 'x-bili-app-key'],
    ['env', 'x-bili-env'],
    ['content-type', 'x-bili-content-type'],
  ];
  for (const [incoming, outgoing] of passthrough) {
    const value = source.get(incoming);
    if (value) headers[outgoing] = value;
  }
  const cookie = source.get('cookie');
  if (cookie) headers['x-bili-cookie'] = cookie;
  if (method === 'POST') {
    const bytes = bodyBytes ?? new Uint8Array(0);
    const bodyHash = await sha256HexBytes(bytes);
    headers['x-bili-method'] = 'POST';
    headers['x-bili-body'] = base64Encode(bytes);
    headers['x-bili-sig2'] = await signHmac(config.key, ts + '\n' + 'POST' + '\n' + url + '\n' + bodyHash);
  }

  const allowDirect = options.directFallback !== false;
  const directTimeout = options.directTimeoutMs ?? 4000;
  try {
    const res = await fetchUpstream(config.url + RELAY_PATH, { method: 'GET', headers, redirect: 'follow' }, timeoutMs);
    if (isRelayInfraFailure(res)) {
      if (!allowDirect) return tagRelayInfraFailure(res);
      if (res.body) await res.body.cancel().catch(() => undefined);
      return await fetchUpstream(url, directInit, directTimeout);
    }
    return res;
  } catch (error) {
    if (!allowDirect) throw error;
    try {
      return await fetchUpstream(url, directInit, directTimeout);
    } catch (directError) {
      throw directError instanceof Error ? directError : error;
    }
  }
}

/** 读取 EdgeOne relay 回传的最终 URL（短链跳转后）；没有时退回 Response.url。 */
export function relayFinalUrl(response: Response, fallback = ''): string {
  const raw = response.headers.get('x-bili-final-url') || '';
  if (raw) {
    try { return decodeURIComponent(raw); } catch (error) { /* 忽略非法编码 */ }
  }
  return response.url || fallback;
}
