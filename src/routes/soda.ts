import type { Env } from '../env';
import { HttpError, errorResponse, fail, ok, readJson, sanitizeFilename } from '../lib/http';
import { signProxyUrl } from '../lib/sign';
import { classifyFailureOutcome, formatErrorDetail, recordStat } from '../stats';
import { getSettings } from '../store';
import { assertSodaVid, fetchSodaUrls, readSodaConfig, sodaTierOf } from '../services/soda';

const SERVICE = 'soda';
const TZ_OFFSET_MS = 8 * 3600 * 1000; // 北京时间（UTC+8，无夏令时）
const STATS_DO_ORIGIN = 'https://stats';
const QUOTA_UNAVAILABLE_MESSAGE = '汽水音乐配额服务暂不可用，请稍后重试';

interface HandlerResult {
  data: unknown;
  detail?: string;
}

type RouteHandler = () => Promise<HandlerResult>;

// ===== 时间与配额 ===== //

/**
 * 北京时间（UTC+8）的日期字符串 YYYY-MM-DD。
 * 配额按北京时间的自然日重置，所以绝不能用 UTC 日期（UTC 0 点时北京已经 08:00）。
 */
export function beijingDay(ts: number = Date.now()): string {
  return new Date(ts + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function statsStub(env: Env): { fetch(request: RequestInfo | URL, init?: RequestInit): Promise<Response> } {
  return env.STATS.get(env.STATS.idFromName('global')) as unknown as {
    fetch(request: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

/** 读取当天已用配额（不扣次数、不打上游）。DO 不可用时 503，不编造配额数字。 */
export async function getSodaQuota(env: Env, day: string): Promise<number> {
  let response: Response;
  try {
    response = await statsStub(env).fetch(`${STATS_DO_ORIGIN}/soda-quota/get?day=${encodeURIComponent(day)}`);
  } catch {
    throw new HttpError(QUOTA_UNAVAILABLE_MESSAGE, 503, 'quota_unavailable');
  }
  if (!response.ok) {
    try {
      await response.text();
    } catch {
      // 释放响应体失败不影响错误返回
    }
    throw new HttpError(QUOTA_UNAVAILABLE_MESSAGE, 503, 'quota_unavailable');
  }
  let data: { used?: unknown } | null = null;
  try {
    const parsed = await response.json();
    data = parsed && typeof parsed === 'object' ? (parsed as { used?: unknown }) : null;
  } catch {
    data = null;
  }
  const used = Number(data?.used);
  return Number.isFinite(used) && used > 0 ? Math.trunc(used) : 0;
}

/**
 * 原子占用一次配额（Stats DO 里单条 upsert 语句完成比较与自增）。
 * DO 不可用时直接 503：宁可解析失败，也不在算不出配额时越额打上游。
 */
export async function takeSodaQuota(
  env: Env,
  day: string,
  limit: number,
): Promise<{ allowed: boolean; used: number; limit: number }> {
  let response: Response;
  try {
    response = await statsStub(env).fetch(`${STATS_DO_ORIGIN}/soda-quota/take`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ day, limit }),
    });
  } catch {
    throw new HttpError(QUOTA_UNAVAILABLE_MESSAGE, 503, 'quota_unavailable');
  }
  if (!response.ok) {
    try {
      await response.text();
    } catch {
      // 忽略
    }
    throw new HttpError(QUOTA_UNAVAILABLE_MESSAGE, 503, 'quota_unavailable');
  }
  let data: { allowed?: unknown; used?: unknown; limit?: unknown } | null = null;
  try {
    const parsed = await response.json();
    data = parsed && typeof parsed === 'object' ? (parsed as { allowed?: unknown; used?: unknown; limit?: unknown }) : null;
  } catch {
    data = null;
  }
  if (!data || typeof data.allowed !== 'boolean') throw new HttpError(QUOTA_UNAVAILABLE_MESSAGE, 503, 'quota_unavailable');
  const usedRaw = Number(data.used);
  const limitRaw = Number(data.limit);
  return {
    allowed: data.allowed,
    used: Number.isFinite(usedRaw) && usedRaw > 0 ? Math.trunc(usedRaw) : 0,
    limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : limit,
  };
}

// ===== 统一分发（方法校验 → 执行 → 记用量 → 统一信封） ===== //

function urlOpParam(request: Request): string {
  try {
    return new URL(request.url).searchParams.get('op') || '';
  } catch {
    return '';
  }
}

async function dispatch(
  action: string,
  methods: string[],
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  handler: RouteHandler,
): Promise<Response> {
  const started = Date.now();
  const opHeader = (request.headers.get('x-op-id') || urlOpParam(request) || '').slice(0, 64);
  const opId = /^[a-zA-Z0-9_-]{1,64}$/.test(opHeader) ? opHeader : '';
  if (!methods.includes(request.method.toUpperCase())) {
    recordStat(env, ctx, {
      service: SERVICE,
      action,
      ok: false,
      outcome: 'client',
      ms: Date.now() - started,
      detail: 'method_not_allowed · 仅支持 ' + methods.join(' / ') + '，实际为 ' + request.method.toUpperCase(),
    });
    return fail('请求方法不允许', 405, 'method_not_allowed');
  }
  try {
    const result = await handler();
    recordStat(env, ctx, {
      service: SERVICE,
      action,
      ok: true,
      ms: Date.now() - started,
      detail: result.detail || '',
      ...(opId ? { opId } : {}),
    });
    const okRes = ok(result.data);
    if (opId) okRes.headers.set('x-op-id', opId);
    return okRes;
  } catch (error) {
    const code = error instanceof HttpError ? error.code : 'internal_error';
    // 服务停用 / 未配置是预期内的拒绝，不计入错误统计与最近活动。
    if (code === 'service_disabled' || code === 'soda_not_configured') return errorResponse(error);
    const errorMessage = error instanceof Error ? error.message : '未知错误';
    recordStat(env, ctx, {
      service: SERVICE,
      action,
      ok: false,
      outcome: classifyFailureOutcome({ status: error instanceof HttpError ? error.status : 500, code }),
      ms: Date.now() - started,
      detail: formatErrorDetail(code, errorMessage),
      ...(opId ? { opId } : {}),
    });
    if (!(error instanceof HttpError)) {
      console.error('Soda route error', action, error instanceof Error ? error.message : String(error));
    }
    const errRes = errorResponse(error);
    if (opId) errRes.headers.set('x-op-id', opId);
    return errRes;
  }
}

// ===== 接口实现 ===== //

/** 下载文件名：汽水音乐_<vid>_<quality>.<ext>，做安全清洗。 */
function sodaFilename(vid: string, quality: string, ext: string): string {
  const safeQuality = quality.replace(/[^0-9A-Za-z._-]/g, '') || 'unknown';
  return sanitizeFilename(`汽水音乐_${vid}_${safeQuality}.${ext}`, `soda_${vid}.${ext}`);
}

/** POST /api/soda/url：解析 vid 的直链档位，按北京时间每日配额计数。 */
async function handleUrl(request: Request, env: Env): Promise<HandlerResult> {
  const body = await readJson<Record<string, unknown>>(request);
  // vid 校验必须在扣配额之前：非法 vid 不消耗配额、不请求上游。
  const vid = assertSodaVid(body.vid);
  const settings = await getSettings(env);
  if (!settings.soda.enabled) throw new HttpError('汽水音乐服务已停用', 503, 'service_disabled');
  // 上游配置缺失同样在扣配额之前拒绝（缺 SODA_API_KEY / SODA_API_URL → 503）。
  readSodaConfig(env);
  const day = beijingDay();
  const limit = settings.soda.dailyLimit;
  const quota = await takeSodaQuota(env, day, limit);
  if (!quota.allowed) {
    // 显示「已用完」的分子：超限时按上限展示，避免把历史上调过配额的旧计数泄露给前端。
    const shown = quota.used > 0 ? Math.min(quota.used, quota.limit) : quota.limit;
    throw new HttpError(
      `今日汽水音乐解析配额已用完（${shown}/${quota.limit}），明天 0 点（北京时间）重置`,
      429,
      'quota_exceeded',
    );
  }
  // 配额已在请求上游之前扣掉：上游失败（卡密失效、超时等）也照样计数。
  const items = await fetchSodaUrls(env, vid);
  const tiers: Array<{ quality: string; label: string; ext: string; proxyUrl: string }> = [];
  for (const item of items) {
    // 只签 https 直链，非 https 的档位直接跳过（响应里不会出现上游 CDN 直链）。
    if (!/^https:\/\//i.test(item.url)) continue;
    const meta = sodaTierOf(item.quality);
    const filename = sodaFilename(vid, item.quality, meta.ext);
    const proxyUrl = await signProxyUrl(env, {
      url: item.url,
      service: 'soda',
      kind: 'audio',
      filename,
      download: true,
    });
    tiers.push({ quality: item.quality, label: meta.label, ext: meta.ext, proxyUrl });
  }
  return {
    data: {
      vid,
      tiers,
      quota: { day, used: quota.used, limit: quota.limit, remaining: Math.max(0, quota.limit - quota.used) },
    },
    detail: `tiers:${tiers.length}`,
  };
}

/** GET /api/soda/quota：只读当天配额，不扣次数、不打上游。 */
async function handleQuota(env: Env): Promise<HandlerResult> {
  const settings = await getSettings(env);
  const day = beijingDay();
  const limit = settings.soda.dailyLimit;
  const used = await getSodaQuota(env, day);
  return {
    data: {
      day,
      used,
      limit,
      // dailyLimit 与 limit 同值：前者对齐管理后台字段名，后者对齐接口契约。
      dailyLimit: limit,
      remaining: Math.max(0, limit - used),
      enabled: settings.soda.enabled,
    },
    detail: `used:${used} limit:${limit} enabled:${settings.soda.enabled}`,
  };
}

export async function handleSodaRoutes(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  if (path !== '/api/soda' && !path.startsWith('/api/soda/')) return null;
  switch (path) {
    case '/api/soda/url':
      return dispatch('url', ['POST'], request, env, ctx, () => handleUrl(request, env));
    case '/api/soda/quota':
      return dispatch('quota', ['GET'], request, env, ctx, () => handleQuota(env));
    default:
      return null;
  }
}
