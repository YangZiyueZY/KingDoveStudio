import type { Env } from '../env';
import { isAdmin } from '../auth';
import { sha256Hex } from '../lib/crypto';
import { fail, isCrossSiteTelemetryRequest, readJson, str } from '../lib/http';
import { clientIpHash, hitRateLimit } from '../lib/ratelimit';
import { recordVisit } from '../stats';

const PREFIX = '/api/visit';
/** 每个 IP 哈希每分钟最多 60 次活跃上报；超限返回 429（前端对上报失败静默忽略）。 */
export const VISIT_RATE_LIMIT = 60;
export const VISIT_RATE_WINDOW_SEC = 60;

/** 访客 ID：标准 UUID，或 16–64 位字母数字（含十六进制随机串）。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^[0-9a-zA-Z]{16,64}$/;

/** 常见爬虫/自动化 UA；正常浏览器不会命中。空 UA 也按 bot 处理。 */
const BOT_UA_RE = /bot|crawl|spider|slurp|bingpreview|headless|phantomjs|curl|wget|python-requests|python-urllib|go-http-client|node-fetch|undici|axios|okhttp|scrapy|libwww|facebookexternalhit|embedly|whatsapp|slackbot|discordbot|applebot|^node$/i;

function noContent(): Response {
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
}

export function isValidVisitorId(id: string): boolean {
  return UUID_RE.test(id) || ID_RE.test(id);
}

export function isBotUserAgent(ua: string): boolean {
  return !ua || BOT_UA_RE.test(ua);
}

/**
 * POST /api/visit：匿名访客活跃上报。
 * body { id: UUID | 16–64 位字母数字, event: 'open' | 'use' }。
 * 只保存 sha256Hex(id)，不保存原始 ID 与 IP；不调用 recordStat，不污染请求统计。
 * 同源校验（拒绝跨站伪造上报）+ 每 IP 哈希限流；管理员与常见 bot 静默跳过，仍返回 204。
 */
export async function handleVisitRoutes(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  if (url.pathname !== PREFIX && url.pathname !== PREFIX + '/') return null;
  if (request.method.toUpperCase() !== 'POST') return fail('请求方法不允许', 405, 'method_not_allowed');

  // 跨站上报（伪造 DAU/WAU）：与 client-error / feedback 同一套同源规则，直接拒绝。
  if (isCrossSiteTelemetryRequest(request, url)) return fail('请求来源不合法', 403, 'forbidden_origin');

  // 管理员访问不计入访客活跃（仍返回 204，前端无需区分）。
  if (await isAdmin(request, env)) return noContent();

  const ua = request.headers.get('user-agent') || '';
  if (isBotUserAgent(ua)) return noContent();

  // 限流：bucket 只含 IP 哈希（不落原始 IP），每 IP 每窗口 60 次。
  const ipHash = await clientIpHash(request);
  const limit = await hitRateLimit(env, 'visit:' + ipHash, VISIT_RATE_LIMIT, VISIT_RATE_WINDOW_SEC);
  if (!limit.ok) {
    return fail('请求过于频繁，请稍后再试', 429, 'rate_limited', {
      headers: { 'retry-after': String(limit.retryAfter), 'cache-control': 'no-store' },
    });
  }

  let raw: unknown;
  try {
    raw = await readJson<Record<string, unknown>>(request);
  } catch (error) {
    // 请求体过大（>64KB）按 413 返回，其余保持原 400 bad_json 契约。
    if (error && typeof error === 'object' && (error as { status?: number }).status === 413) {
      return fail('请求体过大', 413, 'payload_too_large');
    }
    return fail('请求体不是合法的 JSON', 400, 'bad_json');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('请求体格式不正确', 400, 'bad_body');
  }
  const body = raw as Record<string, unknown>;
  const id = str(body.id);
  if (!isValidVisitorId(id)) {
    return fail('访客 id 必须为 UUID 或 16–64 位字母数字', 400, 'bad_id');
  }
  const event = str(body.event);
  if (event !== 'open' && event !== 'use') {
    return fail('event 只支持 open 或 use', 400, 'bad_event');
  }
  const visitor = await sha256Hex(id);
  recordVisit(env, ctx, { visitor, event: event as 'open' | 'use' });
  return noContent();
}
