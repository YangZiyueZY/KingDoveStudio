import type { Env } from '../env';
import { hmacSha256Hex, sha256Hex, timingSafeEqual } from './crypto';
import { BiliUpstreamError } from '../services/bilibili';
import type { BiliErrorKind } from '../services/bilibili';

export type HomeCookieMode = 'auto' | 'vip' | 'guest';

export interface HomeHealth {
  ok: boolean;
  ts: number;
  tunnelMs?: number;
  reason?: string;
}

interface HomeCircuit {
  failures: number;
  openUntil: number;
  openCount?: number;
  cookieFails?: Record<string, number>;
}

const HEALTH_KV_KEY = 'home:health';
const HEALTH_KV_TTL_SEC = 120;
const HEALTH_MEM_TTL_MS = 20_000;
const HEALTH_STALE_MS = 90_000;

const CIRCUIT_KV_KEY = 'home:circuit';
const CIRCUIT_KV_TTL_SEC = 3600;
const CIRCUIT_MEM_TTL_MS = 10_000;

const COOKIE_COOLDOWN_PREFIX = 'home:cookie-cooldown:';
const COOKIE_COOLDOWN_SEC = 30 * 60;

const HOME_TIMEOUT_MS = 4000;

// isolate 内存缓存（减少 KV 读写与请求延迟）
let healthMem: { cacheKey: string; at: number; value: HomeHealth } | null = null;
let circuitMem: { cacheKey: string; at: number; value: HomeCircuit } | null = null;
const cookieFailMem = new Map<string, { count: number; resetAt: number; cooldownUntil: number }>();

/** 测试或调试时清空内存缓存。 */
export function resetHomeMemoryCache(): void {
  healthMem = null;
  circuitMem = null;
  cookieFailMem.clear();
}

function homeConfig(env: Env): { base: string; secret: string } | null {
  if ((env.HOME_NODE_ENABLED || '').trim().toLowerCase() === 'false') return null;
  const base = (env.HOME_TUNNEL_URL || '').trim().replace(/\/+$/, '');
  const secret = (env.HOME_TUNNEL_SECRET || '').trim();
  if (!base || !secret) return null;
  return { base, secret };
}

export function isHomeConfigured(env: Env): boolean {
  return homeConfig(env) !== null;
}

async function hmacHeaders(
  env: Env,
  secret: string,
  method: string,
  path: string,
  rawBody: string,
  opId = '',
): Promise<Record<string, string>> {
  const ts = String(Date.now());
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = Array.from(nonceBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  const sig = await signHomePayload(secret, ts, nonce, method, path, rawBody);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-home-ts': ts,
    'x-home-nonce': nonce,
    'x-home-sig': sig,
  };
  if (env.HOME_ACCESS_CLIENT_ID) headers['CF-Access-Client-Id'] = env.HOME_ACCESS_CLIENT_ID;
  if (env.HOME_ACCESS_CLIENT_SECRET) headers['CF-Access-Client-Secret'] = env.HOME_ACCESS_CLIENT_SECRET;
  if (opId) headers['x-op-id'] = opId;
  return headers;
}

/** 计算家中 HMAC 签名：HMAC-SHA256(secret, ts\nnonce\nMETHOD\npath\nsha256Hex(rawBody))。 */
export async function signHomePayload(
  secret: string,
  ts: string,
  nonce: string,
  method: string,
  path: string,
  rawBody: string,
): Promise<string> {
  const bodyHash = await sha256Hex(rawBody);
  return hmacSha256Hex(secret, [ts, nonce, method.toUpperCase(), path, bodyHash].join('\n'));
}

/** 校验签名（导出供测试或工具脚本交叉验证使用）。 */
export async function verifyHomePayload(
  secret: string,
  ts: string,
  nonce: string,
  method: string,
  path: string,
  rawBody: string,
  sig: string,
): Promise<boolean> {
  if (!secret || !ts || !nonce || !sig) return false;
  const expected = await signHomePayload(secret, ts, nonce, method, path, rawBody);
  return timingSafeEqual(expected, sig);
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function kvGetJson<T>(env: Env, key: string): Promise<T | null> {
  try {
    if (!env.KV || typeof env.KV.get !== 'function') return null;
    const raw = await env.KV.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch (e) {
    return null;
  }
}

async function kvPutJson(env: Env, key: string, value: unknown, ttl: number): Promise<void> {
  try {
    if (!env.KV || typeof env.KV.put !== 'function') return;
    await env.KV.put(key, JSON.stringify(value), { expirationTtl: ttl });
  } catch (e) {
    // KV 写入失败不影响主流程，内存缓存仍在
  }
}

/** 探测家中健康（只请求 /internal/health，家中不会为此打 B 站 API）。 */
export async function checkHomeHealth(env: Env, options: { force?: boolean } = {}): Promise<HomeHealth> {
  const cfg = homeConfig(env);
  if (!cfg) return { ok: false, ts: Date.now(), reason: 'not_configured' };
  const cacheKey = cfg.base;
  if (!options.force && healthMem && healthMem.cacheKey === cacheKey && Date.now() - healthMem.at < HEALTH_MEM_TTL_MS) {
    return healthMem.value;
  }
  const started = Date.now();
  let value: HomeHealth;
  try {
    const headers = await hmacHeaders(env, cfg.secret, 'GET', '/internal/health', '');
    const res = await fetchWithTimeout(cfg.base + '/internal/health', { method: 'GET', headers }, 3000);
    if (res.body) await res.body.cancel().catch(() => undefined);
    value = { ok: res.ok, ts: Date.now(), tunnelMs: Date.now() - started, ...(res.ok ? {} : { reason: 'http_' + res.status }) };
  } catch (error) {
    value = {
      ok: false,
      ts: Date.now(),
      tunnelMs: Date.now() - started,
      reason: error instanceof Error ? error.message.slice(0, 60) : 'fetch_error',
    };
  }
  healthMem = { cacheKey, at: Date.now(), value };
  await kvPutJson(env, HEALTH_KV_KEY, value, HEALTH_KV_TTL_SEC);
  return value;
}

async function readCircuit(env: Env): Promise<HomeCircuit> {
  const cfg = homeConfig(env);
  const cacheKey = cfg ? cfg.base : 'none';
  if (circuitMem && circuitMem.cacheKey === cacheKey && Date.now() - circuitMem.at < CIRCUIT_MEM_TTL_MS) {
    return circuitMem.value;
  }
  const stored = (await kvGetJson<HomeCircuit>(env, CIRCUIT_KV_KEY)) || { failures: 0, openUntil: 0 };
  circuitMem = { cacheKey, at: Date.now(), value: stored };
  return stored;
}

async function writeCircuit(env: Env, next: HomeCircuit): Promise<void> {
  const cfg = homeConfig(env);
  circuitMem = { cacheKey: cfg ? cfg.base : 'none', at: Date.now(), value: next };
  await kvPutJson(env, CIRCUIT_KV_KEY, next, CIRCUIT_KV_TTL_SEC);
}

/** 家中 Tunnel 熔断器是否处于冷却期。 */
export async function isHomeCircuitOpen(env: Env): Promise<boolean> {
  const circuit = await readCircuit(env);
  return Boolean(circuit.openUntil && circuit.openUntil > Date.now());
}

async function recordTunnelInfraFailure(env: Env): Promise<void> {
  const circuit = await readCircuit(env);
  const failures = (circuit.failures || 0) + 1;
  const next: HomeCircuit = { ...circuit, failures };
  if (failures >= 3) {
    const prevCount = circuit.openUntil && circuit.openUntil > Date.now() - 300_000 ? (circuit.openCount || 1) : 0;
    const nextCount = prevCount + 1;
    // 冷却 60s → 120s → 240s → 300s 封顶
    const cooldownMs = Math.min(300_000, 60_000 * Math.pow(2, nextCount - 1));
    next.openUntil = Date.now() + cooldownMs;
    next.openCount = nextCount;
  }
  await writeCircuit(env, next);
}

async function recordTunnelSuccess(env: Env): Promise<void> {
  const circuit = await readCircuit(env);
  if (!circuit.failures && !circuit.openUntil) return;
  await writeCircuit(env, { failures: 0, openUntil: 0, openCount: 0 });
}

/** 该 cookieMode 是否因连续 412/-352 处于 30 分钟冷却期。 */
export async function isCookieModeCoolingDown(env: Env, mode: HomeCookieMode): Promise<boolean> {
  const mem = cookieFailMem.get(mode);
  if (mem && mem.cooldownUntil > Date.now()) return true;
  const kvHit = await kvGetJson<{ until?: number }>(env, COOKIE_COOLDOWN_PREFIX + mode);
  return Boolean(kvHit && kvHit.until && kvHit.until > Date.now());
}

async function recordCookieRisk(env: Env, mode: HomeCookieMode): Promise<void> {
  const prev = cookieFailMem.get(mode);
  const baseCount = prev && prev.resetAt > Date.now() ? prev.count : 0;
  const count = baseCount + 1;
  if (count >= 2) {
    const until = Date.now() + COOKIE_COOLDOWN_SEC * 1000;
    cookieFailMem.set(mode, { count: 0, resetAt: Date.now() + 10 * 60_000, cooldownUntil: until });
    await kvPutJson(env, COOKIE_COOLDOWN_PREFIX + mode, { until }, COOKIE_COOLDOWN_SEC);
  } else {
    cookieFailMem.set(mode, { count, resetAt: Date.now() + 10 * 60_000, cooldownUntil: 0 });
  }
}

async function clearCookieRisk(env: Env, mode: HomeCookieMode): Promise<void> {
  cookieFailMem.delete(mode);
  try {
    if (env.KV && typeof env.KV.delete === 'function') await env.KV.delete(COOKIE_COOLDOWN_PREFIX + mode);
  } catch (e) { /* 忽略 KV 清理失败 */ }
}

/**
 * 判断家中节点是否可用：
 * 健康记录新鲜（<90s）直接采用；过期时做一次轻量在线探测，避免 Cron 未运行时永不回退。
 */
export async function isHomeHealthy(env: Env): Promise<boolean> {
  const cfg = homeConfig(env);
  if (!cfg) return false;
  if (await isHomeCircuitOpen(env)) return false;
  if (healthMem && healthMem.cacheKey === cfg.base && Date.now() - healthMem.at < HEALTH_MEM_TTL_MS) {
    if (healthMem.value.ok) return true;
    return false;
  }
  const kvHealth = await kvGetJson<HomeHealth>(env, HEALTH_KV_KEY);
  if (kvHealth && kvHealth.ok && Date.now() - kvHealth.ts < HEALTH_STALE_MS) {
    healthMem = { cacheKey: cfg.base, at: Date.now(), value: kvHealth };
    return true;
  }
  // 无记录或过期：现场轻量探测一次
  const probed = await checkHomeHealth(env, { force: true });
  return probed.ok;
}

function hasPlayStreams(data: Record<string, unknown> | null | undefined): boolean {
  if (!data || typeof data !== 'object') return false;
  if (Array.isArray(data.durl) && data.durl.length > 0) return true;
  const dash = data.dash && typeof data.dash === 'object' ? (data.dash as Record<string, unknown>) : null;
  return Boolean(
    dash && (
      (Array.isArray(dash.video) && dash.video.length > 0)
      || (Array.isArray(dash.audio) && dash.audio.length > 0)
    ),
  );
}

interface HomeErrorShape {
  code?: string;
  message?: string;
  biliCode?: number;
  kind?: string;
  httpStatus?: number;
}

async function callHomeApi<T>(
  env: Env,
  path: string,
  payload: Record<string, unknown>,
  options: { cookieMode: HomeCookieMode; opId?: string; validate: (data: unknown) => data is T },
): Promise<T> {
  const cfg = homeConfig(env);
  if (!cfg) {
    throw new BiliUpstreamError(-1, '家中节点未配置', { kind: 'infra', code: 'upstream_unavailable', node: 'home' });
  }
  const mode = options.cookieMode || 'auto';
  const rawBody = JSON.stringify({ ...payload, cookieMode: mode });
  const headers = await hmacHeaders(env, cfg.secret, 'POST', path, rawBody, options.opId || '');

  let res: Response;
  try {
    res = await fetchWithTimeout(cfg.base + path, { method: 'POST', headers, body: rawBody }, HOME_TIMEOUT_MS);
  } catch (error) {
    await recordTunnelInfraFailure(env);
    throw new BiliUpstreamError(-1, '家中节点连接超时或网络异常', {
      kind: 'infra',
      code: 'upstream_timeout',
      httpStatus: 0,
      retryable: true,
      node: 'home',
    });
  }

  const text = await res.text().catch(() => '');
  let parsed: { ok?: boolean; data?: unknown; error?: HomeErrorShape } | null = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    parsed = null;
  }

  // Tunnel / 家中进程自身故障（非 JSON、5xx、429、401 且非上游业务错误）→ 计入 Tunnel infra 熔断
  const isUpstreamBizError = Boolean(parsed && parsed.error && typeof parsed.error.biliCode === 'number');
  if (!parsed || (!isUpstreamBizError && (res.status >= 500 || res.status === 429 || res.status === 401))) {
    await recordTunnelInfraFailure(env);
    throw new BiliUpstreamError(-1, parsed ? '家中节点不可用（HTTP ' + res.status + '）' : '家中节点 Tunnel 返回非 JSON 响应', {
      kind: 'infra',
      code: 'upstream_unavailable',
      httpStatus: res.status,
      retryable: true,
      node: 'home',
    });
  }

  if (parsed.ok === true && options.validate(parsed.data)) {
    await recordTunnelSuccess(env);
    await clearCookieRisk(env, mode);
    const data = parsed.data as Record<string, unknown>;
    data.resolvedBy = 'home';
    return parsed.data;
  }

  const errInfo: HomeErrorShape = (parsed.error && typeof parsed.error === 'object') ? parsed.error : {};
  const biliCode = typeof errInfo.biliCode === 'number' ? errInfo.biliCode : 0;
  const message = String(errInfo.message || ('家中节点解析失败（HTTP ' + res.status + '）'));
  const kind = (errInfo.kind || '') as BiliErrorKind;
  const isRisk = res.status === 412 || biliCode === -352 || kind === 'risk';
  if (isRisk) {
    // 家中遇到 B 站风控只冷却对应 cookieMode，不算 Tunnel 断线
    await recordCookieRisk(env, mode);
    await recordTunnelSuccess(env);
  } else {
    // 家中上游业务失败（地域/权限/参数等）或明确的上游超时：不熔断 Tunnel 本身
    await recordTunnelSuccess(env);
  }

  throw new BiliUpstreamError(biliCode, message, {
    kind: (kind || 'biz') as BiliErrorKind,
    code: errInfo.code || (isRisk ? 'bilibili_risk' : 'bilibili_error'),
    httpStatus: errInfo.httpStatus || res.status,
    status: res.status >= 400 && res.status < 500 && res.status !== 429 ? 502 : (res.status || 502),
    retryable: false,
    node: 'home',
  });
}

/** 调用家中节点解析播放地址（POST /internal/v1/playinfo）。 */
export async function callHomePlayinfo(
  env: Env,
  options: {
    params: Record<string, unknown>;
    cookieMode?: HomeCookieMode;
    opId?: string;
  },
): Promise<Record<string, unknown>> {
  const mode = options.cookieMode || 'auto';
  return callHomeApi<Record<string, unknown>>(
    env,
    '/internal/v1/playinfo',
    { params: options.params || {} },
    {
      cookieMode: mode,
      opId: options.opId,
      validate: (data): data is Record<string, unknown> => hasPlayStreams(data as Record<string, unknown>),
    },
  );
}

/** 调用家中节点解析链接/番剧详情（POST /internal/v1/resolve）。 */
export async function callHomeResolve(
  env: Env,
  options: { source: string; cookieMode?: HomeCookieMode; opId?: string },
): Promise<Record<string, unknown>> {
  const mode = options.cookieMode || 'auto';
  return callHomeApi<Record<string, unknown>>(
    env,
    '/internal/v1/resolve',
    { source: options.source },
    {
      cookieMode: mode,
      opId: options.opId,
      validate: (data): data is Record<string, unknown> => Boolean(data && typeof data === 'object' && !Array.isArray(data)),
    },
  );
}

/** Cron 定时健康检查入口（src/index.ts scheduled 调用）。 */
export async function runHomeScheduledCheck(env: Env): Promise<void> {
  try {
    await checkHomeHealth(env, { force: true });
  } catch (error) {
    console.warn('[home] scheduled health check failed', error instanceof Error ? error.message : String(error));
  }
}
