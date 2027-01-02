// 轻量限流：固定窗口（windowSec）+ KV 计数。bucket 由调用方拼好（含 IP 哈希/平台/接口名），
// 键空间 rl:<bucket>:<windowStart>，窗口结束自然过期，不保存原始 IP。
import type { Env } from '../env';
import { sha256Hex } from './crypto';
import { counterIncr } from './cache-store';

/** KV 计数键前缀（测试/清理脚本可复用）。 */
export const RATE_LIMIT_PREFIX = 'rl:';

/** Cloudflare KV 的 expirationTtl 最小 60 秒；窗口更短时按 60 秒存，不影响计数语义（键含窗口起点）。 */
const KV_MIN_TTL_SEC = 60;
const MAX_BUCKET_LEN = 120;

export interface RateLimitResult {
  /** true = 本次放行。 */
  ok: boolean;
  /** 本窗口剩余可用次数（已扣掉本次）。 */
  remaining: number;
  /** 被限流时距窗口重置的秒数；放行时为 0。 */
  retryAfter: number;
}

/**
 * 单次计数：同一个 bucket 在一个 windowSec 窗口内最多 limit 次。
 * 无 KV 绑定（本地/测试）或 KV 读写异常时放行（fail-open），绝不因限流设施故障阻断业务。
 */
export async function hitRateLimit(
  env: Env,
  bucket: string,
  limit: number,
  windowSec: number,
): Promise<RateLimitResult> {
  const max = Math.max(1, Math.floor(Number(limit) || 0) || 1);
  const win = Math.max(1, Math.floor(Number(windowSec) || 0) || 1);
  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = nowSec - (nowSec % win);
  const resetIn = Math.max(1, windowStart + win - nowSec);
  const table = env && (env as { KV?: KVNamespace }).KV;
  if (!table) return { ok: true, remaining: max, retryAfter: 0 };
  const key = RATE_LIMIT_PREFIX + String(bucket || 'unknown').slice(0, MAX_BUCKET_LEN) + ':' + windowStart;
  // 计数优先放 SQLite Durable Object：KV 免费额度只有 1000 次写/天，而限流是「每请求写一次」，
  // 会直接把额度打满（KV put() limit exceeded for the day）→ 全站报错。DO 不可用时回退 KV 计数。
  const counted = await counterIncr(env, key, Math.max(KV_MIN_TTL_SEC, resetIn + 1));
  if (counted !== null) {
    if (counted > max) return { ok: false, remaining: 0, retryAfter: resetIn };
    return { ok: true, remaining: Math.max(0, max - counted), retryAfter: 0 };
  }
  let used = 0;
  try {
    const raw = await table.get(key);
    const parsed = Number.parseInt(String(raw ?? ''), 10);
    used = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    used = 0;
  }
  const next = used + 1;
  if (next > max) return { ok: false, remaining: 0, retryAfter: resetIn };
  try {
    await table.put(key, String(next), { expirationTtl: Math.max(KV_MIN_TTL_SEC, resetIn + 1) });
  } catch {
    // KV 写失败（配额/临时故障）时放行，不阻断主流程。
  }
  return { ok: true, remaining: Math.max(0, max - next), retryAfter: 0 };
}

/**
 * 取客户端 IP 并只保留哈希：仅用于限流 bucket，不落库、不写日志。
 * 只用 Cloudflare 的 cf-connecting-ip（客户端可伪造 x-forwarded-for，不采用）。
 */
export async function clientIpHash(request: Request): Promise<string> {
  const ip = (request.headers.get('cf-connecting-ip') || '').trim();
  return sha256Hex('ip:' + (ip || 'unknown'));
}
