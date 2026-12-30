import type { Env } from './env';

export interface StatEvent {
  service: string;
  action: string;
  ok?: boolean;
  /** 非服务故障的细分结果（取消 / 客户端拒绝）；缺省由 ok 推导为 success / error。 */
  outcome?: StatOutcome;
  ms?: number;
  bytes?: number;
  detail?: string;
  /** 操作关联 ID：串联 recent / 错误 / 反馈时间线。 */
  opId?: string;
  /** 仅解析/搜索任务：记录用户原始输入与错误信息，供管理后台「检测」页使用。 */
  task?: {
    input?: string;
    outcome?: string;
    errorCode?: string;
    errorMessage?: string;
  };
}

export type StatOutcome = 'success' | 'error' | 'client' | 'cancelled';

/**
 * 统一计算非成功请求的统计结果分类：
 * - cancelled：客户端主动取消（如流被取消 stream_cancel）
 * - client：请求方问题（HTTP 4xx，或明确的 bad_request / method_not_allowed 等客户端错误码）
 * - error：服务端 / 上游故障（HTTP 5xx、502 上游错误、网络异常等）
 */
export function classifyFailureOutcome(opts: { cancelled?: boolean; status?: number; code?: string; detail?: string } = {}): StatOutcome {
  if (opts.cancelled) return 'cancelled';
  const status = Number(opts.status || 0);
  if (status >= 400 && status < 500) return 'client';
  const text = String(opts.code || opts.detail || '').trim().toLowerCase();
  const codeHead = text.split(':')[0] || '';
  if (codeHead === 'stream_cancel' || codeHead === 'cancelled' || codeHead === 'aborted') return 'cancelled';
  if (codeHead === 'bad_request' || codeHead === 'method_not_allowed' || codeHead === 'bad_json' || codeHead === 'bad_body') return 'client';
  return 'error';
}

/** 拼接「错误码 + 具体原因」详情，最多保留 200 字。 */
export function formatErrorDetail(code: string, message: string, maxLen = 200): string {
  const c = String(code || '').trim();
  const m = String(message || '').replace(/\s+/g, ' ').trim();
  if (!m || m === c) return c.slice(0, maxLen);
  return (c + ' · ' + m).slice(0, maxLen);
}

/** 写入用量统计。失败不影响主流程；有 ctx 时放到 waitUntil。 */
export function recordStat(env: Env, ctx: ExecutionContext | undefined, event: StatEvent): void {
  const taskMeta = event.task && typeof event.task === 'object'
    ? {
        input: String(event.task.input || ''),
        outcome: String(event.task.outcome || ''),
        errorCode: String(event.task.errorCode || ''),
        errorMessage: String(event.task.errorMessage || ''),
      }
    : null;
  const payload = JSON.stringify({
    service: event.service,
    action: event.action,
    ok: event.ok !== false,
    outcome: event.outcome || (event.ok !== false ? 'success' : classifyFailureOutcome({ detail: event.detail })),
    ms: Math.max(0, Math.round(event.ms || 0)),
    bytes: Math.max(0, Math.round(event.bytes || 0)),
    detail: (event.detail || '').slice(0, 200),
    opId: typeof event.opId === 'string' ? event.opId.slice(0, 64) : '',
    ...(taskMeta ? { task: taskMeta } : {}),
  });
  const task = (async () => {
    try {
      const stub = env.STATS.get(env.STATS.idFromName('global'));
      const res = await stub.fetch('https://stats/inc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      });
      if (!res.ok) await res.text();
    } catch {
      // 统计失败不能影响业务请求
    }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
  else void task;
}

export interface VisitEvent {
  /** 访客标识的 SHA-256 十六进制哈希（不保存原始 ID / IP）。 */
  visitor: string;
  event: 'open' | 'use';
  ts?: number;
}

/**
 * 写入匿名访客活跃（open=打开页面，use=成功使用业务接口）。
 * 与 recordStat 分离，不污染请求统计；失败不影响主流程；有 ctx 时放到 waitUntil。
 */
export function recordVisit(env: Env, ctx: ExecutionContext | undefined, event: VisitEvent): void {
  const payload = JSON.stringify({
    visitor: event.visitor,
    event: event.event,
    ...(typeof event.ts === 'number' && Number.isFinite(event.ts) ? { ts: event.ts } : {}),
  });
  const task = (async () => {
    try {
      const stub = env.STATS.get(env.STATS.idFromName('global'));
      const res = await stub.fetch('https://stats/visit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      });
      if (!res.ok) await res.text();
    } catch {
      // 访客统计失败不能影响业务请求
    }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
  else void task;
}

export interface ClientErrorInput {
  kind: string;
  message: string;
  source?: string;
  line?: number;
  col?: number;
  stack?: string;
  page?: string;
  ua?: string;
  device?: Record<string, string>;
  visitor?: string;
  app?: string;
  mode?: string;
  [key: string]: unknown;
}

/** 同步批量写入 Stats DO（由路由 await 以获取真实 accepted/dropped 条数），失败返回 null。 */
export async function submitClientErrors(
  env: Env,
  events: ClientErrorInput[],
  meta?: { rateKey?: string; edgeColo?: string; country?: string },
): Promise<{ ok: boolean; accepted: number; dropped: number; noise?: number } | null> {
  try {
    const stub = env.STATS.get(env.STATS.idFromName('global'));
    const res = await stub.fetch('https://stats/client-error', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events, rateKey: meta?.rateKey || '', edgeColo: meta?.edgeColo || '', country: meta?.country || '' }),
    });
    if (!res.ok) {
      await res.text();
      return null;
    }
    const text = await res.text();
    if (text && text.trim()) {
      try {
        const data = JSON.parse(text) as { ok?: boolean; accepted?: number; dropped?: number; noise?: number };
        if (data && data.ok === true) {
          return {
            ok: true,
            accepted: Math.max(0, Number(data.accepted) || 0),
            dropped: Math.max(0, Number(data.dropped) || 0),
            noise: Math.max(0, Number(data.noise) || 0),
          };
        }
      } catch {
        // 非 JSON 响应走 header 兜底（local-runner 返回 204 + x-telemetry-*）
      }
    }
    const hdrAccepted = Number(res.headers.get('x-telemetry-accepted'));
    const hdrDropped = Number(res.headers.get('x-telemetry-dropped'));
    return {
      ok: true,
      accepted: Number.isFinite(hdrAccepted) ? hdrAccepted : 0,
      dropped: Number.isFinite(hdrDropped) ? hdrDropped : 0,
    };
  } catch {
    return null;
  }
}

/**
 * 写入前端错误日志（匿名，不保存 IP / Cookie）。
 * 失败不影响主流程；有 ctx 时放到 waitUntil。
 */
export function recordClientError(env: Env, ctx: ExecutionContext | undefined, event: ClientErrorInput): void {
  const payload = JSON.stringify({
    kind: event.kind,
    message: event.message,
    source: event.source || '',
    line: typeof event.line === 'number' && Number.isFinite(event.line) ? event.line : 0,
    col: typeof event.col === 'number' && Number.isFinite(event.col) ? event.col : 0,
    stack: event.stack || '',
    page: event.page || '',
    ua: event.ua || '',
    device: event.device && typeof event.device === 'object' ? event.device : {},
    visitor: event.visitor || '',
    app: event.app || '',
    mode: event.mode || '',
    ...(event as Record<string, unknown>),
  });
  const task = (async () => {
    try {
      const stub = env.STATS.get(env.STATS.idFromName('global'));
      const res = await stub.fetch('https://stats/client-error', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      });
      if (!res.ok) await res.text();
    } catch {
      // 错误日志写入失败不能影响上报请求
    }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
  else void task;
}
