import type { Env } from './env';

export interface StatEvent {
  service: string;
  action: string;
  ok?: boolean;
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
