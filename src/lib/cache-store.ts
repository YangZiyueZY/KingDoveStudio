// 短缓存 / 计数器存储层：优先用 SQLite Durable Object，KV 只作兜底。
// 免费计划下 KV 只有 1000 次写/天，而限流计数（每个请求写一次）与上游响应短缓存（每次未命中写一次）
// 会把额度直接打满 → 全站报 “KV put() limit exceeded for the day”。DO 的免费额度远高于 KV，
// 且本项目已有一个 SQLite DO（Stats），这里复用同一份存储（实例名 'cache'，与统计用的 'global' 分开）。
// 没有 DO 绑定（本地 / 测试桩）或 DO 调用失败时回退 KV，行为与以前一致。
import type { Env } from '../env';

/** 缓存 / 计数器共用的 DO 实例名。 */
export const CACHE_OBJECT_NAME = 'cache';

type StoreEnv = { KV?: KVNamespace; STATS?: DurableObjectNamespace };

interface CacheDoResult { data: Record<string, unknown> | null; error: string }

async function callCacheDoDetailed(env: StoreEnv, path: string, payload: Record<string, unknown>): Promise<CacheDoResult> {
  const ns = env && env.STATS;
  if (!ns || typeof ns.idFromName !== 'function' || typeof ns.get !== 'function') return { data: null, error: '缺少 STATS 绑定' };
  try {
    const stub = ns.get(ns.idFromName(CACHE_OBJECT_NAME));
    const res = await stub.fetch('https://cache' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { data: null, error: 'HTTP ' + res.status + ' ' + text.slice(0, 160) };
    }
    const data = await res.json() as Record<string, unknown>;
    return data && data.ok === true ? { data, error: '' } : { data: null, error: '响应缺少 ok:true' };
  } catch (error) {
    return { data: null, error: error instanceof Error ? error.message : String(error) };
  }
}

async function callCacheDo(
  env: StoreEnv,
  path: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const result = await callCacheDoDetailed(env, path, payload);
  return result.data;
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

export interface CacheSelfTestResult {
  namespace: boolean;
  set: boolean;
  get: string;
  incr: number | null;
  remove: boolean;
  errors: string[];
}

/** 运维自检（/api/diag/cache）：跑一遍 DO 的写入 / 读取 / 自增 / 删除，返回可用性与错误摘要（不含业务数据）。 */
export async function cacheSelfTest(env: StoreEnv): Promise<CacheSelfTestResult> {
  const ns = env && env.STATS;
  const hasNamespace = Boolean(ns && typeof ns.idFromName === 'function' && typeof ns.get === 'function');
  if (!hasNamespace) return { namespace: false, set: false, get: '', incr: null, remove: false, errors: ['缺少 STATS 绑定'] };
  const errors: string[] = [];
  const stamp = Date.now();
  const key = 'cache:selftest:' + stamp;
  const setRes = await callCacheDoDetailed(env, '/cache/set', { key, value: '"selftest"', ttlSec: 30 });
  if (setRes.error) errors.push('set: ' + setRes.error);
  const getRes = await callCacheDoDetailed(env, '/cache/get', { key });
  if (getRes.error) errors.push('get: ' + getRes.error);
  const incrRes = await callCacheDoDetailed(env, '/counter/incr', { key: key + ':n', ttlSec: 30 });
  if (incrRes.error) errors.push('incr: ' + incrRes.error);
  const delRes = await callCacheDoDetailed(env, '/cache/delete', { key });
  if (delRes.error) errors.push('delete: ' + delRes.error);
  return {
    namespace: true,
    set: Boolean(setRes.data),
    get: getRes.data && typeof getRes.data.value === 'string' ? String(getRes.data.value) : '',
    incr: incrRes.data && Number.isFinite(Number(incrRes.data.count)) ? Number(incrRes.data.count) : null,
    remove: Boolean(delRes.data),
    errors,
  };
}

export type { Env as CacheStoreEnv };
