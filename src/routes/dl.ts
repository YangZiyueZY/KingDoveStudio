import type { Env } from '../env';
import { fail } from '../lib/http';
import { isAllowedDirectHost } from '../lib/proxy';
import { biliDirectAllowedHost, isMcdnHost } from '../lib/bili-direct';
import { verifyProxyUrl } from '../lib/sign';
import { getSettings } from '../store';
import { recordStat } from '../stats';

const MAX_TARGET_URL_LENGTH = 8192;
/** C0 控制字符与 DEL：含 CR/LF，避免响应头注入与 URL 解析歧义。 */
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function redirectResponse(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-length': '0',
    },
  });
}

/**
 * /api/dl（GET/HEAD）：下载 302 直连入口（网易云 + 显式开启的 B 站）。
 * 复用 /api/proxy 的签名（载荷不含 path），只放行 download=true 的签名目标。
 * - 对应 direct 开关关闭：302 回 /api/proxy + 原始 query（旧行为，不记 redirect）。
 * - 开启：302 到原始 target.url（不重建 query），GET 成功记 action='redirect'。
 */
export async function handleDlRoutes(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response | null> {
  if (url.pathname !== '/api/dl') return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return fail('只支持 GET / HEAD', 405, 'method_not_allowed');
  }
  const started = Date.now();
  const target = await verifyProxyUrl(env, url);
  if (!target) return fail('下载链接无效或已过期', 403, 'bad_signature');
  if (!target.download) return fail('该链接不支持下载', 403, 'not_download');
  if (target.url.length > MAX_TARGET_URL_LENGTH) return fail('目标地址过长', 403, 'url_too_long');
  if (CONTROL_CHAR_RE.test(target.url)) return fail('目标地址包含非法控制字符', 403, 'bad_target');
  let parsed: URL;
  try {
    parsed = new URL(target.url);
  } catch {
    return fail('目标地址不合法', 403, 'bad_target');
  }
  if (parsed.protocol !== 'https:') return fail('直连仅支持 https 地址', 403, 'bad_protocol');
  if (parsed.username || parsed.password) return fail('目标地址不允许携带用户信息', 403, 'bad_userinfo');
  if (parsed.port && parsed.port !== '443') return fail('目标地址端口不受支持', 403, 'bad_port');
  if (target.service === 'bilibili') {
    if (!biliDirectAllowedHost(parsed.hostname)) {
      return fail(`目标域名不在 B 站直连白名单内（${parsed.hostname}）`, 403, 'host_not_allowed');
    }
  } else if (!isAllowedDirectHost(parsed.hostname, target.service)) {
    return fail(`目标域名不在直连白名单内（${parsed.hostname}）`, 403, 'host_not_allowed');
  }

  const settings = await getSettings(env);
  const directEnabled = target.service === 'bilibili'
    ? settings.bilibili.biliDirect === true
    : settings.netease.direct === true;
  if (!directEnabled) {
    // 功能关闭：退回原有代理路径，签名与 query 原样保留；此跳转不记 redirect 统计。
    return redirectResponse(`/api/proxy${url.search}`);
  }

  if (request.method === 'GET') {
    // 302 发出即记一次 redirect（bytes=0）；HEAD 不记，失败分支也不记。
    recordStat(env, ctx, {
      service: target.service,
      action: 'redirect',
      ok: true,
      ms: Date.now() - started,
      bytes: 0,
      detail: `${target.kind}:${parsed.hostname}${target.service === 'bilibili' && isMcdnHost(parsed.hostname) ? ':mcdn' : ''}`,
    });
  }
  return redirectResponse(target.url);
}
