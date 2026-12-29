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
  const config = !options.direct && isRelayTarget(url) ? await relayConfig(env) : null;
  if (!config) return fetchUpstream(url, init, timeoutMs);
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
  const cookie = source.get('cookie');
  if (cookie) headers['x-bili-cookie'] = cookie;

  const allowDirect = options.directFallback !== false;
  const directTimeout = options.directTimeoutMs ?? 4000;
  try {
    const res = await fetchUpstream(config.url + RELAY_PATH, { method: 'GET', headers, redirect: 'follow' }, timeoutMs);
    if (isRelayInfraFailure(res)) {
      if (!allowDirect) return tagRelayInfraFailure(res);
      if (res.body) await res.body.cancel().catch(() => undefined);
      return await fetchUpstream(url, init, directTimeout);
    }
    return res;
  } catch (error) {
    if (!allowDirect) throw error;
    try {
      return await fetchUpstream(url, init, directTimeout);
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
