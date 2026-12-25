import type { Env } from './env';
import { sanitizeFilename, fail, ok, preflightResponse } from './http';
import { handleProxy } from './proxy';
import {
  parseAllowedTarget,
  secretOf,
  signProxyTarget,
  verifyInternalRequest,
} from './sign';
import type { BiliProxyKind, ProxyTarget } from './sign';

export const VERSION = '1.0.0';

const MAX_BODY_BYTES = 200_000;
const MAX_ISSUE_ITEMS = 50;

interface IssueItem {
  url?: unknown;
  kind?: unknown;
  filename?: unknown;
  download?: unknown;
  backups?: unknown;
}

function normalizeKind(raw: unknown): BiliProxyKind | null {
  if (raw === undefined || raw === null || raw === '') return 'video';
  return raw === 'video' || raw === 'audio' || raw === 'file' ? raw : null;
}

/** 主项目调用：批量签发 B 站代理下载链接。请求体签名见 verifyInternalRequest。 */
async function handleIssue(request: Request, env: Env): Promise<Response> {
  const secret = secretOf(env);
  if (!secret) return fail('B 站下载代理未配置共享密钥（PROXY_SECRET）', 503, 'not_configured');
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return fail('请求体过大', 413, 'too_large');
  const ts = request.headers.get('x-bili-proxy-ts') || '';
  const sig = request.headers.get('x-bili-proxy-sig') || '';
  if (!(await verifyInternalRequest(secret, ts, sig, raw))) {
    return fail('签名无效或已过期', 401, 'bad_signature');
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail('请求体不是合法的 JSON', 400, 'bad_json');
  }
  const items = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as { items?: unknown }).items
    : null;
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ISSUE_ITEMS) {
    return fail(`items 必须是 1–${MAX_ISSUE_ITEMS} 项的数组`, 400, 'bad_items');
  }
  const signed: { proxyUrl: string; exp: number }[] = [];
  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return fail('items 中存在非法项', 400, 'bad_items');
    }
    const item = rawItem as IssueItem;
    const targetUrl = typeof item.url === 'string' ? item.url.trim() : '';
    if (!parseAllowedTarget(targetUrl)) {
      return fail('目标地址不在 B 站 CDN 白名单内', 403, 'host_not_allowed');
    }
    const kind = normalizeKind(item.kind);
    if (!kind) return fail('kind 只支持 video / audio / file', 400, 'bad_kind');
    const target: ProxyTarget = {
      url: targetUrl,
      kind,
      filename: typeof item.filename === 'string' ? sanitizeFilename(item.filename, '') : '',
      download: item.download !== false,
      backups: Array.isArray(item.backups)
        ? item.backups.filter((value): value is string => typeof value === 'string' && Boolean(parseAllowedTarget(value))).slice(0, 3)
        : [],
    };
    signed.push(await signProxyTarget(secret, target));
  }
  return ok({ items: signed });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === 'OPTIONS') return preflightResponse();
      if (url.pathname === '/api/health') {
        if (request.method !== 'GET') return fail('请求方法不允许', 405, 'method_not_allowed');
        return ok({
          service: 'betterstudio-bili-proxy',
          version: VERSION,
          time: Date.now(),
          configured: Boolean(secretOf(env)),
          stats: Boolean((env.STATS_URL || '').trim()),
        });
      }
      if (url.pathname === '/api/issue') {
        if (request.method !== 'POST') return fail('请求方法不允许', 405, 'method_not_allowed');
        return await handleIssue(request, env);
      }
      if (url.pathname === '/api/proxy') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return fail('只支持 GET / HEAD', 405, 'method_not_allowed');
        }
        return await handleProxy(request, env, ctx, url);
      }
      if (url.pathname === '/' && request.method === 'GET') {
        return ok({ service: 'betterstudio-bili-proxy', version: VERSION });
      }
      return fail('接口不存在', 404, 'not_found');
    } catch (error) {
      console.error('bili-proxy error', url.pathname, error instanceof Error ? error.message : String(error));
      return fail('服务器内部错误', 500, 'internal_error');
    }
  },
} satisfies ExportedHandler<Env>;
