import type { Env } from './env';

export interface StatEvent {
  service: string;
  action: string;
  ok?: boolean;
  ms?: number;
  bytes?: number;
  detail?: string;
}

/** 写入用量统计。失败不影响主流程；有 ctx 时放到 waitUntil。 */
export function recordStat(env: Env, ctx: ExecutionContext | undefined, event: StatEvent): void {
  const payload = JSON.stringify({
    service: event.service,
    action: event.action,
    ok: event.ok !== false,
    ms: Math.max(0, Math.round(event.ms || 0)),
    bytes: Math.max(0, Math.round(event.bytes || 0)),
    detail: (event.detail || '').slice(0, 200),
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
