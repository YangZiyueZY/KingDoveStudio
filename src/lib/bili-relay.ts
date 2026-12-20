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

/** B 站上游 GET；命中白名单且配置了 EdgeOne relay 时走中转，否则维持直连。 */
export async function biliFetch(env: Env, url: string, init: RequestInit = {}, timeoutMs = 20000): Promise<Response> {
  const config = isRelayTarget(url) ? await relayConfig(env) : null;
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
  return fetchUpstream(config.url + RELAY_PATH, { method: 'GET', headers, redirect: 'follow' }, timeoutMs + 2000);
}

/** 读取 EdgeOne relay 回传的最终 URL（短链跳转后）；没有时退回 Response.url。 */
export function relayFinalUrl(response: Response, fallback = ''): string {
  const raw = response.headers.get('x-bili-final-url') || '';
  if (raw) {
    try { return decodeURIComponent(raw); } catch (error) { /* 忽略非法编码 */ }
  }
  return response.url || fallback;
}
