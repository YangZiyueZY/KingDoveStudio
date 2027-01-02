// 短缓存 / 计数器存储层：优先用 SQLite Durable Object，KV 只作兜底。
// 免费计划下 KV 只有 1000 次写/天，而限流计数（每个请求写一次）与上游响应短缓存（每次未命中写一次）
// 会把额度直接打满 → 全站报 “KV put() limit exceeded for the day”。DO 的免费额度远高于 KV，
// 且本项目已有一个 SQLite DO（Stats），这里复用同一份存储（实例名 'cache'，与统计用的 'global' 分开）。
// 没有 DO 绑定（本地 / 测试桩）或 DO 调用失败时回退 KV，行为与以前一致。
import type { Env } from '../env';

/** 缓存 / 计数器共用的 DO 实例名。 */
export const CACHE_OBJECT_NAME = 'cache';

type StoreEnv = { KV?: KVNamespace; STATS?: DurableObjectNamespace };

async function callCacheDo(
  env: StoreEnv,
  path: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const ns = env && env.STATS;
  if (!ns || typeof ns.idFromName !== 'function' || typeof ns.get !== 'function') return null;
  try {
    const stub = ns.get(ns.idFromName(CACHE_OBJECT_NAME));
    const res = await stub.fetch('https://cache' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      await res.text().catch(() => '');
      return null;
    }
    const data = await res.json() as Record<string, unknown>;
    return data && data.ok === true ? data : null;
  } catch {
    return null;
  }
}

/** 读 JSON 短缓存：先问 DO，未命中或 DO 不可用时再读 KV；都失败返回 null。 */
export async function cacheGetJson<T>(env: StoreEnv, key: string): Promise<T | null> {
  const name = String(key || '');
  if (!name) return null;
  const data = await callCacheDo(env, '/cache/get', { key: name });
  if (data && typeof data.value === 'string' && data.value) {
    try { return JSON.parse(data.value) as T; } catch { return null; }
  }
  try {
    if (!env || !env.KV || typeof env.KV.get !== 'function') return null;
    const raw = await env.KV.get(name);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 写 JSON 短缓存：DO 成功即不再写 KV（这是省下 KV 每日写入额度的关键）；任何失败都吞掉。 */
export async function cacheSetJson(env: StoreEnv, key: string, value: unknown, ttlSec: number): Promise<void> {
  const name = String(key || '');
  if (!name) return;
  const ttl = Math.max(1, Math.floor(Number(ttlSec) || 0) || 60);
  let payload: string;
  try { payload = JSON.stringify(value); } catch { return; }
  const data = await callCacheDo(env, '/cache/set', { key: name, value: payload, ttlSec: ttl });
  if (data) return;
  try {
    if (!env || !env.KV || typeof env.KV.put !== 'function') return;
    await env.KV.put(name, payload, { expirationTtl: ttl });
  } catch {
    // 缓存写失败不影响主流程
  }
}

/** 删缓存键（熔断计数清零等）：DO 与 KV 都清（KV 里可能还留着旧键）。 */
export async function cacheDelete(env: StoreEnv, key: string): Promise<void> {
  const name = String(key || '');
  if (!name) return;
  await callCacheDo(env, '/cache/delete', { key: name });
  try {
    if (env && env.KV && typeof env.KV.delete === 'function') await env.KV.delete(name);
  } catch {
    // 忽略
  }
}

/** 计数器自增（限流）：返回最新计数；DO 不可用时返回 null，由调用方决定是否回退 KV。 */
export async function counterIncr(env: StoreEnv, key: string, ttlSec: number): Promise<number | null> {
  const name = String(key || '');
  if (!name) return null;
  const ttl = Math.max(1, Math.floor(Number(ttlSec) || 0) || 60);
  const data = await callCacheDo(env, '/counter/incr', { key: name, ttlSec: ttl });
  const count = data ? Number(data.count) : NaN;
  return Number.isFinite(count) && count > 0 ? count : null;
}

export type { Env as CacheStoreEnv };
