import type { Env } from './env';
import { hmacSha256Hex, secretOf } from './sign';

export interface ProxyStatEvent {
  action: 'download' | 'stream';
  ok: boolean;
  ms: number;
  bytes: number;
  detail: string;
}

function clampNumber(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.round(value)));
}

/** 可选：把代理下载用量回传给主项目 /api/internal/bili-proxy/stat；未配置 STATS_URL 或回传失败均不影响下载。 */
export function reportStat(env: Env, ctx: ExecutionContext | undefined, event: ProxyStatEvent): void {
  const endpoint = (env.STATS_URL || '').trim();
  const secret = secretOf(env);
  if (!endpoint || !secret) return;
  const payload = JSON.stringify({
    action: event.action,
    ok: event.ok === true,
    ms: clampNumber(event.ms, 1_000_000),
    bytes: clampNumber(event.bytes, 1_000_000_000_000),
    detail: (event.detail || '').slice(0, 200),
  });
  const task = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const ts = String(Date.now());
      const sig = await hmacSha256Hex(secret, ts + '\n' + payload);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-bili-proxy-ts': ts,
          'x-bili-proxy-sig': sig,
        },
        body: payload,
        signal: controller.signal,
      });
      if (!res.ok) await res.text();
    } catch {
      // 统计回传失败不能影响下载
    } finally {
      clearTimeout(timer);
    }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
  else void task;
}
