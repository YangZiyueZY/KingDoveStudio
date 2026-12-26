import type { Env } from './env';
import { sanitizeFilename } from './http';

const encoder = new TextEncoder();

export const MAX_SKEW_MS = 5 * 60 * 1000;
export const PROXY_TTL_SECONDS = 2 * 3600;

// 与主项目 src/lib/proxy.ts 的 B 站代理白名单保持一致。
const ALLOWED_HOSTS = [
  'bilivideo.com', 'bilivideo.cn', 'hdslb.com', 'biliimg.com', 'akamaized.net',
  'bilibili.com', 'biliapi.net', 'biliapi.com', 'szbdyd.com', 'b23.tv',
  'mountaintoys.cn', 'acgvideo.com',
];

export type BiliProxyKind = 'video' | 'audio' | 'file';

export interface ProxyTarget {
  url: string;
  kind: BiliProxyKind;
  filename?: string;
  download?: boolean;
  backups?: string[];
}

export interface SignedProxy {
  proxyUrl: string;
  exp: number;
}

export interface VerifiedTarget {
  url: string;
  kind: BiliProxyKind;
  filename: string;
  download: boolean;
  backups: string[];
}

export function secretOf(env: Env): string {
  return (env.BILI_PROXY_SECRET || env.PROXY_SECRET || '').trim();
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toHex(new Uint8Array(sig));
}

export function base64UrlEncode(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(text: string): Uint8Array | null {
  try {
    const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function timingSafeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

export interface InternalAuth {
  ts: string;
  sig: string;
}

/** 内部 API（issue / 统计回传）签名：HMAC-SHA256(secret, ts + "\n" + body)。 */
export async function signInternalRequest(secret: string, body: string): Promise<InternalAuth> {
  const ts = String(Date.now());
  return { ts, sig: await hmacSha256Hex(secret, ts + '\n' + body) };
}

export async function verifyInternalRequest(secret: string, ts: string, sig: string, body: string): Promise<boolean> {
  if (!secret || !ts || !sig) return false;
  const tsNumber = Number(ts);
  if (!Number.isFinite(tsNumber) || Math.abs(Date.now() - tsNumber) > MAX_SKEW_MS) return false;
  const expected = await hmacSha256Hex(secret, ts + '\n' + body);
  return timingSafeEqual(sig, expected);
}

function hostMatches(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith('.' + suffix);
}

export function isAllowedHost(hostname: string): boolean {
  const host = (hostname || '').toLowerCase();
  return ALLOWED_HOSTS.some((suffix) => hostMatches(host, suffix));
}

export function parseAllowedTarget(raw: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  // B 站 PCDN 节点会使用非标准端口（如 https://xxx.edge.mountaintoys.cn:4483/...），
  // 与主项目 /api/proxy 保持一致，端口不限；跨域范围仍由下方域名白名单约束。
  if (!isAllowedHost(parsed.hostname)) return null;
  return parsed;
}

/** 为一个已通过白名单校验的目标签发 2 小时有效的代理路径。 */
export async function signProxyTarget(secret: string, target: ProxyTarget): Promise<SignedProxy> {
  const u = base64UrlEncode(target.url);
  const exp = Math.floor(Date.now() / 1000) + PROXY_TTL_SECONDS;
  const dl = target.download === false ? '0' : '1';
  const fn = sanitizeFilename(target.filename || '', '');
  const backups = (Array.isArray(target.backups) ? target.backups : [])
    .filter((item): item is string => typeof item === 'string' && Boolean(parseAllowedTarget(item)))
    .slice(0, 3);
  const bk = backups.length ? base64UrlEncode(JSON.stringify(backups)) : '';
  const payload = [u, String(exp), dl, fn, target.kind, 'bilibili', bk].join('|');
  const sig = await hmacSha256Hex(secret, payload);
  const query = new URLSearchParams({ u, exp: String(exp), dl, fn, kind: target.kind, svc: 'bilibili', sig });
  if (bk) query.set('bk', bk);
  return { proxyUrl: `/api/proxy?${query.toString()}`, exp };
}

export async function verifyProxyRequest(secret: string, url: URL): Promise<VerifiedTarget | null> {
  const u = url.searchParams.get('u') || '';
  const expText = url.searchParams.get('exp') || '';
  const dl = url.searchParams.get('dl') || '0';
  const fn = url.searchParams.get('fn') || '';
  const rawKind = url.searchParams.get('kind') || 'file';
  const svc = url.searchParams.get('svc') || '';
  const bk = url.searchParams.get('bk') || '';
  const sig = url.searchParams.get('sig') || '';
  const exp = Number(expText);
  if (!u || !Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return null;
  if (svc !== 'bilibili') return null;
  const kind: BiliProxyKind | null = rawKind === 'video' || rawKind === 'audio' || rawKind === 'file' ? rawKind : null;
  if (!kind) return null;
  const expected = await hmacSha256Hex(secret, [u, expText, dl, fn, rawKind, svc, bk].join('|'));
  if (!timingSafeEqual(sig, expected)) return null;
  const decoded = base64UrlDecode(u);
  if (!decoded) return null;
  let targetUrl = '';
  try {
    targetUrl = new TextDecoder().decode(decoded);
  } catch {
    return null;
  }
  if (!parseAllowedTarget(targetUrl)) return null;
  const backups: string[] = [];
  if (bk) {
    const decodedBackups = base64UrlDecode(bk);
    if (!decodedBackups) return null;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(decodedBackups));
      if (!Array.isArray(parsed)) return null;
      for (const item of parsed.slice(0, 3)) {
        if (typeof item === 'string' && parseAllowedTarget(item)) backups.push(item);
      }
    } catch {
      return null;
    }
  }
  return { url: targetUrl, kind, filename: fn, download: dl === '1', backups };
}
