import type { Env } from '../env';
import { fail } from '../lib/http';
import { verifyProxyUrl } from '../lib/sign';
import { imageFetch, proxyFetch } from '../lib/proxy';

export async function handleProxyRoutes(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response | null> {
  if (url.pathname === '/api/proxy') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return fail('只支持 GET / HEAD', 405, 'method_not_allowed');
    }
    const target = await verifyProxyUrl(env, url);
    if (!target) return fail('代理链接无效或已过期', 403, 'bad_signature');
    const response = await proxyFetch(request, env, ctx, target);
    const cf = (request as unknown as { cf?: { colo?: unknown } }).cf || {};
    if (!response.headers.has('x-edge-colo') && typeof cf.colo === 'string' && cf.colo) {
      try {
        response.headers.set('x-edge-colo', cf.colo.slice(0, 16));
      } catch {
        const headers = new Headers(response.headers);
        headers.set('x-edge-colo', cf.colo.slice(0, 16));
        return new Response(response.body, { status: response.status, headers });
      }
    }
    return response;
  }
  if (url.pathname === '/api/img') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return fail('只支持 GET / HEAD', 405, 'method_not_allowed');
    }
    return imageFetch(request, env, ctx, url.searchParams.get('url') || '');
  }
  return null;
}
