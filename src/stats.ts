import type { Env } from './env';

export interface StatEvent {
  service: string;
  action: string;
  ok?: boolean;
  ms?: number;
  bytes?: number;
  detail?: string;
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
