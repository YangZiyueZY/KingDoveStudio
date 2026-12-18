import type { Env } from '../env';
import { base64UrlDecode, base64UrlEncode, hmacSha256Hex, timingSafeEqual } from './crypto';
import { sanitizeFilename } from './http';

export interface ProxyTarget {
  url: string;
  service: 'netease' | 'bilibili';
  kind: 'audio' | 'video' | 'file';
  filename?: string;
  download?: boolean;
  /** 备用上游地址（同一文件的其它 CDN 节点），主地址失败时由 /api/proxy 依次尝试。 */
  backups?: string[];
}

export function proxySecret(env: Env): string {
  const secret = env.PROXY_SECRET || env.SESSION_SECRET || env.ADMIN_PASSWORD || '';
  if (!secret) throw new Error('未配置 PROXY_SECRET / SESSION_SECRET / ADMIN_PASSWORD，无法签发代理链接');
  return secret;
}

export async function signProxyUrl(env: Env, target: ProxyTarget): Promise<string> {
  const u = base64UrlEncode(target.url);
  const exp = Math.floor(Date.now() / 1000) + 2 * 3600;
  const dl = target.download === false ? '0' : '1';
  const fn = sanitizeFilename(target.filename || '', '');
  const backups = (Array.isArray(target.backups) ? target.backups : [])
    .filter((item) => typeof item === 'string' && /^https?:\/\//i.test(item))
    .slice(0, 3);
  const bk = backups.length ? base64UrlEncode(JSON.stringify(backups)) : '';
  const payload = [u, String(exp), dl, fn, target.kind, target.service, bk].join('|');
  const sig = await hmacSha256Hex(proxySecret(env), payload);
  const query = new URLSearchParams({ u, exp: String(exp), dl, fn, kind: target.kind, svc: target.service, sig });
  if (bk) query.set('bk', bk);
  return `/api/proxy?${query.toString()}`;
}

export async function verifyProxyUrl(env: Env, url: URL): Promise<{
  url: string;
  service: 'netease' | 'bilibili';
  kind: string;
  filename: string;
  download: boolean;
  backups: string[];
} | null> {
  const u = url.searchParams.get('u') || '';
  const expText = url.searchParams.get('exp') || '';
  const dl = url.searchParams.get('dl') || '0';
  const fn = url.searchParams.get('fn') || '';
  const kind = url.searchParams.get('kind') || 'file';
  const svc = url.searchParams.get('svc') || '';
  const bk = url.searchParams.get('bk') || '';
  const sig = url.searchParams.get('sig') || '';
  const exp = Number(expText);
  if (!u || !Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return null;
  if (svc !== 'netease' && svc !== 'bilibili') return null;
  const expected = await hmacSha256Hex(proxySecret(env), [u, expText, dl, fn, kind, svc, bk].join('|'));
  if (!timingSafeEqual(sig, expected)) return null;
  let targetUrl = '';
  try {
    targetUrl = new TextDecoder().decode(base64UrlDecode(u));
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  const backups: string[] = [];
  if (bk) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(base64UrlDecode(bk)));
      if (!Array.isArray(parsed)) return null;
      for (const item of parsed.slice(0, 3)) {
        if (typeof item === 'string' && /^https?:\/\//i.test(item)) backups.push(item);
      }
    } catch {
      return null;
    }
  }
  return { url: targetUrl, service: svc, kind, filename: fn, download: dl === '1', backups };
}
