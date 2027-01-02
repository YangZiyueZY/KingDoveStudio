import type { Env } from '../env';
import { json, fail } from '../lib/http';
import { cacheSelfTest } from '../lib/cache-store';

const DIAG_VERSION = '2.1.7';

/** 公开轻量诊断辅助：GET /api/diag/edge 返回机房/国家/服务端时间（不泄露 IP），GET /api/diag/ping 返回 204。 */
export async function handleDiagRoutes(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  void env;
  void ctx;
  if (url.pathname === '/api/diag/ping') {
    if (request.method.toUpperCase() !== 'GET' && request.method.toUpperCase() !== 'HEAD') {
      return fail('请求方法不允许', 405, 'method_not_allowed');
    }
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }
  if (url.pathname === '/api/diag/edge') {
    if (request.method.toUpperCase() !== 'GET') return fail('请求方法不允许', 405, 'method_not_allowed');
    const cf = (request as unknown as { cf?: { colo?: unknown; country?: unknown } }).cf || {};
    const colo = typeof cf.colo === 'string' ? cf.colo.slice(0, 16) : '';
    const country = typeof cf.country === 'string' ? cf.country.slice(0, 8) : '';
    return json({ colo, country, serverTime: Date.now(), version: DIAG_VERSION }, { headers: { 'cache-control': 'no-store' } });
  }
  if (url.pathname === '/api/diag/cache') {
    if (request.method.toUpperCase() !== 'GET') return fail('请求方法不允许', 405, 'method_not_allowed');
    // 运维自检：短缓存 / 限流计数用的 Durable Object 是否可用（只回 ok 与错误摘要，不含业务数据）。
    const result = await cacheSelfTest(env);
    return json(result, { headers: { 'cache-control': 'no-store' } });
  }
  return null;
}
