import type { Env } from '../env';
import type { ApiNodeType, ApiPlatform, Settings } from '../types';
import { getSettings } from '../store';
import { hmacSha256Hex } from './crypto';
import { fetchUpstream } from './upstream';

/**
 * API 代理链（v6 契约 §2）：按平台的有序节点链（relay 中转 / direct 主 Worker 出口）访问上游。
 * - 传输失败 / 5xx（relay infra）→ 链上下一个节点；
 * - 412 / 业务风控码由调用方（services）判断并只换 relay 节点，绝不由本模块替它落 direct；
 * - 全部 infra 失败 → 直连兜底一次（directFallback !== false）。
 * 节点配置与平台路由来自 KV 设置 `settings.api`（后台维护，源码不写死任何 URL / 密钥）。
 */

/** 允许经中转/直连的上游主机（B 站 API / 登录 / 弹幕 / 短链 + 网易云 API）。 */
export const RELAY_HOSTS: Set<string> = new Set([
  'api.bilibili.com',
  'passport.bilibili.com',
  'comment.bilibili.com',
  'b23.tv',
  'bili2233.cn',
  'www.bilibili.com',
  // B 站 TV 端 API / 扫码登录（去水印解析用）。
  'api.snm0516.aisee.tv',
  'passport.snm0516.aisee.tv',
  // 网易云音乐（netease 平台的节点链复用同一套中转）。
  'music.163.com',
  'interface3.music.163.com',
  'interface.music.163.com',
]);

const RELAY_PATH = '/api/relay';
/** relay 没有专属 secret 时从 PROXY_SECRET 派生的旧 key（与 relay 端部署值一致，向后兼容）。 */
const RELAY_DERIVE_LABEL = 'betterstudio-bili-relay-v1';
/** 节点熔断：KV 连续失败计数（达到 3 次 → 60s 内跳过该节点，成功清零）。 */
const RELAY_FAIL_KEY_PREFIX = 'cache:relay:fail:';
const RELAY_FAIL_THRESHOLD = 3;
const RELAY_COOLDOWN_MS = 60_000;
const RELAY_FAIL_TTL_SECONDS = 300;
const DEFAULT_DIRECT_TIMEOUT_MS = 4000;

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (const byte of view) out += byte.toString(16).padStart(2, '0');
  return out;
}

function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

/** 把 POST body 归一成字节；不认识的类型返回 null（调用方退化为空 body）。 */
function toBodyBytes(body: unknown): Uint8Array | null {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return encoder.encode(body);
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return encoder.encode(body.toString());
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return null;
}

export function isRelayTarget(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && RELAY_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** 一个已解析的节点（settings.api.proxies + routing 过滤后的结果）。 */
export interface ApiNode {
  id: string;
  name: string;
  type: ApiNodeType;
  url: string;
  secret: string;
}

interface RelayFailRecord {
  failures: number;
  openUntil: number;
}

async function readFailRecord(env: Env, nodeId: string): Promise<RelayFailRecord | null> {
  try {
    if (!env.KV || typeof env.KV.get !== 'function') return null;
    const raw = await env.KV.get(RELAY_FAIL_KEY_PREFIX + nodeId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RelayFailRecord>;
    return { failures: Number(parsed.failures) || 0, openUntil: Number(parsed.openUntil) || 0 };
  } catch {
    return null;
  }
}

async function writeFailRecord(env: Env, nodeId: string, record: RelayFailRecord, ttlSeconds: number): Promise<void> {
  try {
    if (!env.KV || typeof env.KV.put !== 'function') return;
    await env.KV.put(RELAY_FAIL_KEY_PREFIX + nodeId, JSON.stringify(record), { expirationTtl: ttlSeconds });
  } catch {
    // 熔断状态写失败不影响主流程
  }
}

/** 该节点是否在熔断冷却期内（连续失败 3 次 → 60s 跳过）。 */
async function isNodeCoolingDown(env: Env, nodeId: string, now: number): Promise<boolean> {
  const record = await readFailRecord(env, nodeId);
  return Boolean(record && record.failures >= RELAY_FAIL_THRESHOLD && record.openUntil > now);
}

async function recordNodeFailure(env: Env, nodeId: string): Promise<void> {
  const now = Date.now();
  const prev = await readFailRecord(env, nodeId);
  // 冷却期已过的旧计数视为新一轮（连续失败才熔断）
  const base = prev && prev.openUntil && prev.openUntil <= now ? 0 : (prev?.failures || 0);
  const failures = base + 1;
  const openUntil = failures >= RELAY_FAIL_THRESHOLD ? now + RELAY_COOLDOWN_MS : 0;
  await writeFailRecord(env, nodeId, { failures, openUntil }, openUntil ? RELAY_COOLDOWN_MS / 1000 : RELAY_FAIL_TTL_SECONDS);
}

async function recordNodeSuccess(env: Env, nodeId: string): Promise<void> {
  try {
    if (!env.KV || typeof env.KV.delete !== 'function') return;
    const prev = await readFailRecord(env, nodeId);
    if (prev) await env.KV.delete(RELAY_FAIL_KEY_PREFIX + nodeId);
  } catch {
    // 清零失败不影响主流程
  }
}

/** 读取 `settings.api.routing[platform]` 对应的有序节点（过滤禁用 / 未配置 URL / 缺密钥 / 熔断中）。 */
export async function apiNodes(env: Env, platform: ApiPlatform): Promise<ApiNode[]> {
  let settings: Settings | null = null;
  try {
    settings = await getSettings(env);
  } catch {
    return [];
  }
  const api = settings && settings.api;
  if (!api || !Array.isArray(api.proxies)) return [];
  const routing = api.routing && typeof api.routing === 'object' ? api.routing : {};
  // 平台路由为空时的兜底：按 proxies 顺序使用所有启用的节点（避免后台只填了节点却没加进路由 → 静默直连被风控）。
  const enabledIds = api.proxies
    .filter((item) => item && typeof item === 'object' && item.id && item.enabled !== false)
    .map((item) => String(item.id));
  const routedIds = Array.isArray(routing[platform]) ? routing[platform].map((id) => String(id || '').trim()).filter(Boolean) : [];
  const ids = routedIds.length > 0 ? routedIds : enabledIds;
  if (ids.length === 0) return [];
  const derivedSecret = await derivedRelaySecret(env);
  const now = Date.now();
  const nodes: ApiNode[] = [];
  for (const rawId of ids) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    const proxy = api.proxies.find((item) => item && item.id === id);
    if (!proxy || proxy.enabled === false) continue;
    const name = String(proxy.name || id);
    if (proxy.type === 'direct') {
      if (await isNodeCoolingDown(env, id, now)) continue;
      nodes.push({ id, name, type: 'direct', url: '', secret: '' });
      continue;
    }
    if (proxy.type !== 'relay') continue;
    const url = String(proxy.url || '').trim().replace(/\/+$/, '');
    if (!url) continue;
    // secret 为空时回退旧派生值（HMAC(PROXY_SECRET, label)）；仍为空则无法签名，跳过该节点。
    const secret = String(proxy.secret || '').trim() || derivedSecret;
    if (!secret) continue;
    if (await isNodeCoolingDown(env, id, now)) continue;
    nodes.push({ id, name, type: 'relay', url, secret });
  }
  // 路由里列出的节点全都不可用（未填地址 / 被禁用 / 熔断中）时，再兜底试一遍其它启用节点（仅当原本有路由时）。
  if (nodes.length === 0 && routedIds.length > 0) {
    for (const rawId of enabledIds) {
      if (routedIds.includes(rawId)) continue;
      const proxy = api.proxies.find((item) => item && item.id === rawId);
      if (!proxy) continue;
      if (proxy.type === 'direct') {
        if (await isNodeCoolingDown(env, rawId, now)) continue;
        nodes.push({ id: rawId, name: String(proxy.name || rawId), type: 'direct', url: '', secret: '' });
        continue;
      }
      if (proxy.type !== 'relay') continue;
      const url = String(proxy.url || '').trim().replace(/\/+$/, '');
      if (!url) continue;
      const secret = String(proxy.secret || '').trim() || derivedSecret;
      if (!secret) continue;
      if (await isNodeCoolingDown(env, rawId, now)) continue;
      nodes.push({ id: rawId, name: String(proxy.name || rawId), type: 'relay', url, secret });
    }
  }
  return nodes;
}

async function derivedRelaySecret(env: Env): Promise<string> {
  const proxySecret = (env.PROXY_SECRET || '').trim();
  if (!proxySecret) return '';
  return hmacSha256Hex(proxySecret, RELAY_DERIVE_LABEL);
}

/** 标记为 relay 基础设施故障的 Response 头。 */
export function tagRelayInfraFailure(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('x-bili-relay-error', '1');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** 判断返回的非 2xx 是否为 relay 自身失败（而非上游返回的业务/风控响应）。 */
export function isRelayInfraFailure(response: Response): boolean {
  if (response.headers.get('x-bili-relay-error') === '1') return true;
  if (response.headers.get('x-bili-relay') === 'edgeone') return false;
  if (response.status === 412) return false;
  return response.status === 401 || response.status === 403 || response.status >= 500;
}

/** 给响应打上实际命中的节点标识（x-api-node）；顺带保留直连跟随重定向后的最终 URL。 */
function tagApiNode(response: Response, nodeId: string): Response {
  const headers = new Headers(response.headers);
  headers.set('x-api-node', nodeId);
  // new Response 会丢掉 fetch 的 response.url（直连跟随重定向后的地址），搬进 x-bili-final-url 以便 relayFinalUrl 取到。
  if (!headers.has('x-bili-final-url') && response.url) {
    try {
      headers.set('x-bili-final-url', encodeURIComponent(response.url));
    } catch {
      // 非法 URL 忽略
    }
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export interface ApiFetchOptions {
  /** 上游方法：缺省 GET（v1 签名路径）；'POST' 走 v2 签名 + x-bili-body。 */
  method?: 'GET' | 'POST';
  /** POST 表单体（字符串 / URLSearchParams / Uint8Array）；base64 后放进 x-bili-body。 */
  body?: string | URLSearchParams | Uint8Array;
  /** 从节点链的第几个节点开始（节点链重试/换节点时用）。 */
  startIndex?: number;
  /** 链上 infra 全部失败时是否直连兜底一次（默认 true；412 风控绝不落到这里）。 */
  directFallback?: boolean;
  /** 直连兜底超时（默认 4000ms）。 */
  directTimeoutMs?: number;
}

/** 按 relay 协议请求一个中转节点（地址与密钥都由节点配置提供，不写死）。 */
async function fetchRelayNode(
  node: ApiNode,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  method: 'GET' | 'POST',
  bodyBytes: Uint8Array | null,
): Promise<Response> {
  const source = new Headers(init.headers);
  const ts = String(Date.now());
  const signature = await hmacSha256Hex(node.secret, ts + '\n' + url);
  const headers: Record<string, string> = {
    'x-bili-target': url,
    'x-bili-ts': ts,
    'x-bili-sig': signature,
    'x-bili-ua': source.get('user-agent') || '',
    'x-bili-referer': source.get('referer') || '',
    'x-bili-origin': source.get('origin') || '',
    'x-bili-accept': source.get('accept') || '',
    'x-bili-accept-language': source.get('accept-language') || '',
  };
  // TV 端设备指纹 / 表单头：调用方显式给了才透传，缺省不发。
  const passthrough: Array<[string, string]> = [
    ['buvid', 'x-bili-buvid'],
    ['app-key', 'x-bili-app-key'],
    ['env', 'x-bili-env'],
    ['content-type', 'x-bili-content-type'],
  ];
  for (const [incoming, outgoing] of passthrough) {
    const value = source.get(incoming);
    if (value) headers[outgoing] = value;
  }
  const cookie = source.get('cookie');
  if (cookie) headers['x-bili-cookie'] = cookie;
  if (method === 'POST') {
    const bytes = bodyBytes ?? new Uint8Array(0);
    const bodyHash = await sha256HexBytes(bytes);
    headers['x-bili-method'] = 'POST';
    headers['x-bili-body'] = base64Encode(bytes);
    headers['x-bili-sig2'] = await hmacSha256Hex(node.secret, ts + '\n' + 'POST' + '\n' + url + '\n' + bodyHash);
  }
  return fetchUpstream(node.url + RELAY_PATH, { method: 'GET', headers, redirect: 'follow' }, timeoutMs);
}

/**
 * 按平台节点链请求上游，返回带 `x-api-node`（节点 id / direct / direct-fallback）的响应。
 * 1) 非 relay 目标或节点链为空 → 直连；
 * 2) 从 startIndex 起遍历节点：relay infra 失败 / 抛错 → 下一个节点，否则返回并打标；
 * 3) 全部 infra 失败：directFallback !== false → 直连一次（direct-fallback）；否则标记/抛出最后的失败。
 */
export async function apiFetch(
  env: Env,
  platform: ApiPlatform,
  url: string,
  init: RequestInit = {},
  timeoutMs = 6000,
  options: ApiFetchOptions = {},
): Promise<Response> {
  const method: 'GET' | 'POST' = String(options.method || init.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
  const rawBody = options.body !== undefined ? options.body : init.body;
  const bodyBytes = method === 'POST' ? toBodyBytes(rawBody) : null;
  // 直连用的 init：GET 时保持原引用不变（零回归）；POST 时补上 method/body。
  const directInit: RequestInit = method === 'POST'
    ? { ...init, method: 'POST', ...(bodyBytes ? { body: bodyBytes as unknown as BodyInit } : {}) }
    : init;

  if (!isRelayTarget(url)) {
    return tagApiNode(await fetchUpstream(url, directInit, timeoutMs), 'direct');
  }
  const nodes = await apiNodes(env, platform);
  if (nodes.length === 0) {
    return tagApiNode(await fetchUpstream(url, directInit, timeoutMs), 'direct');
  }

  const rawStart = Math.trunc(options.startIndex ?? 0);
  const startIndex = Number.isFinite(rawStart) && rawStart > 0 ? Math.min(rawStart, nodes.length) : 0;
  let lastInfra: Response | null = null;
  let lastError: unknown = null;

  for (let index = startIndex; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node.type === 'direct') {
      try {
        const res = await fetchUpstream(url, directInit, timeoutMs);
        await recordNodeSuccess(env, node.id);
        return tagApiNode(res, 'direct');
      } catch (error) {
        lastError = error;
        await recordNodeFailure(env, node.id);
        continue;
      }
    }
    try {
      const res = await fetchRelayNode(node, url, init, timeoutMs, method, bodyBytes);
      if (isRelayInfraFailure(res)) {
        // 只取消上一个将被丢弃的失败响应：最后一个失败响应可能被原样标记返回（directFallback=false），body 必须保持可读。
        if (lastInfra && lastInfra.body) await lastInfra.body.cancel().catch(() => undefined);
        lastInfra = res;
        await recordNodeFailure(env, node.id);
        continue;
      }
      await recordNodeSuccess(env, node.id);
      return tagApiNode(res, node.id);
    } catch (error) {
      lastError = error;
      await recordNodeFailure(env, node.id);
    }
  }

  if (options.directFallback !== false) {
    if (lastInfra && lastInfra.body) await lastInfra.body.cancel().catch(() => undefined);
    try {
      const res = await fetchUpstream(url, directInit, options.directTimeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS);
      return tagApiNode(res, 'direct-fallback');
    } catch (directError) {
      if (lastError) throw lastError;
      throw directError;
    }
  }
  if (lastInfra) return tagRelayInfraFailure(lastInfra);
  if (lastError) throw lastError;
  throw new Error('API 节点链没有可用节点');
}

/** 读取中转回传的最终 URL（短链跳转后）；没有时退回 Response.url。 */
export function relayFinalUrl(response: Response, fallback = ''): string {
  const raw = response.headers.get('x-bili-final-url') || '';
  if (raw) {
    try {
      return decodeURIComponent(raw);
    } catch {
      // 忽略非法编码
    }
  }
  return response.url || fallback;
}
