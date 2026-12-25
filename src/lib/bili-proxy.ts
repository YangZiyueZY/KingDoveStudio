import type { Env } from '../env';
import type { ProxyTarget } from './sign';
import { hmacSha256Hex } from './crypto';
import { proxySecret, signProxyUrl } from './sign';
import { fetchUpstream } from './upstream';

export type BiliProxyTarget = Omit<ProxyTarget, 'service'>;

/** 主项目与 B 站下载代理 Worker 共享的密钥：优先 BILI_PROXY_SECRET，否则沿用现有代理密钥。 */
export function biliProxySecret(env: Env): string {
  const explicit = (env.BILI_PROXY_SECRET || '').trim();
  return explicit || proxySecret(env);
}

function joinProxyUrl(base: string, pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  const suffix = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
  return `${base}${suffix}`;
}

async function issueViaProxyWorker(env: Env, base: string, targets: BiliProxyTarget[]): Promise<string[] | null> {
  try {
    const secret = biliProxySecret(env);
    if (!secret) return null;
    const body = JSON.stringify({
      items: targets.map((target) => ({
        url: target.url,
        kind: target.kind,
        filename: target.filename || '',
        download: target.download !== false,
        backups: Array.isArray(target.backups) ? target.backups.slice(0, 3) : [],
      })),
    });
    const ts = String(Date.now());
    const sig = await hmacSha256Hex(secret, ts + '\n' + body);
    const response = await fetchUpstream(`${base}/api/issue`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-bili-proxy-ts': ts,
        'x-bili-proxy-sig': sig,
      },
      body,
    }, 5000);
    const text = await response.text();
    if (!response.ok) {
      console.warn('B 站下载代理签发失败，回退本站 /api/proxy', response.status, text.slice(0, 160));
      return null;
    }
    let parsed: { ok?: boolean; data?: { items?: { proxyUrl?: unknown }[] } };
    try {
      parsed = JSON.parse(text);
    } catch {
      console.warn('B 站下载代理返回的不是 JSON，回退本站 /api/proxy');
      return null;
    }
    const items = parsed?.data?.items;
    if (parsed?.ok !== true || !Array.isArray(items) || items.length !== targets.length) {
      console.warn('B 站下载代理签发的链接数量不匹配，回退本站 /api/proxy');
      return null;
    }
    const urls = items.map((item) => (typeof item?.proxyUrl === 'string' ? item.proxyUrl.trim() : ''));
    if (urls.some((item) => !item)) {
      console.warn('B 站下载代理返回了空链接，回退本站 /api/proxy');
      return null;
    }
    return urls.map((item) => joinProxyUrl(base, item));
  } catch (error) {
    console.warn('B 站下载代理签发异常，回退本站 /api/proxy：', error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * 为 B 站下载目标签发代理链接：
 * 配置了管理后台「B 站下载代理接口」时，经独立 Worker 的 /api/issue 批量签发；
 * 未配置或调用失败时回退本站 /api/proxy。
 */
export async function signBiliProxyTargets(env: Env, proxyBase: string, targets: BiliProxyTarget[]): Promise<string[]> {
  if (targets.length === 0) return [];
  const base = (proxyBase || '').trim().replace(/\/+$/, '');
  if (base) {
    const issued = await issueViaProxyWorker(env, base, targets);
    if (issued) return issued;
  }
  return Promise.all(targets.map((target) => signProxyUrl(env, { ...target, service: 'bilibili' })));
}
