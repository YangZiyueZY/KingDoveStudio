import type { Env } from '../env';
import { BILI_QUALITY_LABELS, BILI_QUALITY_SHORT } from '../types';
import { HttpError, sleep, str } from '../lib/http';
import { md5Hex } from '../lib/crypto';
import { cookieString, parseCookieString } from '../lib/cookie';
import { applySetCookies, readJsonResponse, UA_PC } from '../lib/upstream';
import { apiFetch, apiNodes, isRelayInfraFailure, relayFinalUrl } from '../lib/api-relay';
import type { ApiFetchOptions, ApiNode } from '../lib/api-relay';
import { renderQrSvg } from '../lib/qr';
import {
  TV_HOST,
  TV_PASSPORT_HOST,
  UA_TV,
  tvCommonParams,
  tvConfig,
  tvPlayurlDeviceParams,
  tvQrDeviceParams,
  tvSignedQuery,
  type TvConfig,
} from '../lib/bili-tv';

// ===== 接口地址（与 ../BiliBiliDown/bili_api.py 保持一致）===== //
const API_VIEW = 'https://api.bilibili.com/x/web-interface/view';
const API_NAV = 'https://api.bilibili.com/x/web-interface/nav';
const API_PLAYURL = 'https://api.bilibili.com/x/player/wbi/playurl';
const API_PLAYURL_LEGACY = 'https://api.bilibili.com/x/player/playurl';
const API_PGC_PLAYURL = 'https://api.bilibili.com/pgc/player/web/playurl';
const API_PGC_SEASON = 'https://api.bilibili.com/pgc/view/web/season';
const API_SEARCH = 'https://api.bilibili.com/x/web-interface/wbi/search/type';
const API_SEASON_ARCHIVES = 'https://api.bilibili.com/x/polymer/web-space/seasons_archives_list';
const API_SERIES_ARCHIVES = 'https://api.bilibili.com/x/series/archives';
const API_FAV_FOLDERS = 'https://api.bilibili.com/x/v3/fav/folder/created/list-all';
const API_FAV_ITEMS = 'https://api.bilibili.com/x/v3/fav/resource/list';
const API_PLAYER_V2 = 'https://api.bilibili.com/x/player/wbi/v2';
const API_SPI = 'https://api.bilibili.com/x/frontend/finger/spi';
const API_SPACE_VIDEOS = 'https://api.bilibili.com/x/space/wbi/arc/search';
const API_QR_GENERATE = 'https://passport.bilibili.com/x/passport-login/web/qrcode/generate';
const API_QR_POLL = 'https://passport.bilibili.com/x/passport-login/web/qrcode/poll';
const DANMAKU_URL = 'https://comment.bilibili.com';
const QR_SOURCE = 'main-fe-header';

const MIXIN_KEY_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
];

const QUALITY_ORDER = [127, 126, 125, 120, 116, 112, 80, 74, 64, 32, 16];
const VIP_QUALITIES = new Set([127, 126, 125, 120, 116, 112]);
const VIP_LABELS: Record<number, string> = { 0: '普通账号', 1: '大会员', 2: '年度大会员' };

const WBI_TTL_MS = 30 * 60 * 1000;
const BUVID_TTL_MS = 10 * 60 * 1000;
// KV 短缓存 key（跨 isolate 共享）：wbi 密钥 / buvid / 搜索 / 解析结果。
const WBI_CACHE_KV_KEY = 'cache:bili:wbi';
const BUVID_CACHE_KV_KEY = 'cache:bili:buvid';
const SEARCH_CACHE_PREFIX = 'cache:bili:search:';
const RESOLVE_CACHE_PREFIX = 'cache:bili:resolve:';
const BILI_CACHE_TTL_SECONDS = 30 * 60;
const SEARCH_CACHE_TTL_SECONDS = 90;
const RESOLVE_CACHE_TTL_SECONDS = 60;
// 风控类业务码：只换下一个 relay 节点重试，绝不落 direct。
const RISK_BILI_CODES = new Set([-352, -10403, -688, -689, -509]);
const QR_KV_PREFIX = 'qr:bili:';
const QR_TTL_SECONDS = 300;
const QR_TTL_MS = QR_TTL_SECONDS * 1000;
// TV 扫码会话（auth_code → 本次设备指纹），与 Web 扫码分开存。
const TV_QR_KV_PREFIX = 'qr:bilitv:';
const TV_QR_TTL_SECONDS = 300;
const TV_QR_TTL_MS = TV_QR_TTL_SECONDS * 1000;
/** TV 账号会话（access_key 等）：只由本文件读写，对外只给摘要，绝不回显 access_key。 */
export const TV_SESSION_KV_KEY = 'bilitv:session';
const TV_SESSION_MIN_TTL_SECONDS = 86400;

const SEARCH_TYPE_MAP: Record<string, string> = {
  video: 'video',
  bangumi: 'media_bangumi',
  pgc: 'media_ft',
  user: 'bili_user',
};

// ===== 类型 ===== //

interface BiliCtx {
  cookie: string;
  loggedIn: boolean;
  env: Env;
}

interface FetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  retry?: boolean;
  /** 仅 TV 扫码登录的 POST 需要；缺省 GET。 */
  method?: 'GET' | 'POST';
  body?: string;
  /** 已解析的节点链（同一次请求内复用，避免重复读 KV 设置）。 */
  nodes?: ApiNode[];
  /** 从节点链第几个节点开始（业务风控换节点时用）。 */
  startIndex?: number;
}

export type BiliErrorKind = 'region' | 'risk' | 'auth' | 'infra' | 'bad_param' | 'biz';
/** 本次响应的节点标识：x-api-node 的值（relay 节点 id / direct / direct-fallback）。 */
export type BiliResolveNode = string;

export interface BiliPlayinfoParams {
  bvid?: string;
  cid?: number;
  qn?: number;
  kind?: string;
  ep_id?: number;
  format?: 'dash' | 'mp4';
  title?: string;
  /** TV playurl 的 object_id；channel='tv' 时必填。 */
  aid?: number;
  /** 'tv' = 走 TV 端 /x/tv/playurl（去水印解析）；缺省 'web' 走原路径。 */
  channel?: 'web' | 'tv';
}

export interface BiliSearchParams {
  keyword: string;
  type?: string;
  page?: number;
  order?: string;
  duration?: string;
}

export interface BiliSubtitleParams {
  aid: number;
  cid: number;
  bvid?: string;
}

export interface BiliNavResult {
  ok: boolean;
  isLogin: boolean;
  message?: string;
  name?: string;
  mid?: number | string;
  face?: string;
  vipStatus?: number;
  vipLabel?: string;
  level?: number;
}

export interface BiliQrCreateResult {
  key: string;
  url: string;
  qrSvg: string;
}

export interface BiliQrPollResult {
  state: 'waiting' | 'scanned' | 'success' | 'expired' | 'error';
  message: string;
  cookie?: string;
  profile?: { mid?: number | string; name?: string; vipStatus?: number; vipLabel?: string; level?: number };
}

interface QrSession {
  cookies: Record<string, string>;
  createdAt: number;
}

// ===== 通用小工具 ===== //

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function parsePositiveInt(value: unknown, label: string): number {
  if (value === undefined || value === null || value === '') {
    throw new HttpError(`缺少 ${label}`, 400, 'bad_request');
  }
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new HttpError(`${label} 不合法`, 400, 'bad_request');
  }
  return n;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error || '');
}

// ===== KV 短缓存（读/写失败都不影响主流程） ===== //

async function kvGetJson<T>(env: Env, key: string): Promise<T | null> {
  try {
    if (!env.KV || typeof env.KV.get !== 'function') return null;
    const raw = await env.KV.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function kvPutJson(env: Env, key: string, value: unknown, ttlSeconds: number): Promise<void> {
  try {
    if (!env.KV || typeof env.KV.put !== 'function') return;
    await env.KV.put(key, JSON.stringify(value), { expirationTtl: ttlSeconds });
  } catch {
    // KV 写失败不影响主流程
  }
}

/** 登录态指纹：有 SESSDATA 用其哈希（区分账号），游客统一 guest；缓存 key 必须带上它。 */
function loginCacheKey(cookie: string): string {
  const map = parseCookieString(cookie || '');
  const sess = str(map.SESSDATA);
  return sess ? 'u:' + md5Hex(sess).slice(0, 12) : 'guest';
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, token: string) => {
    if (token[0] === '#') {
      const hex = token[1] === 'x' || token[1] === 'X';
      const n = Number.parseInt(hex ? token.slice(2) : token.slice(1), hex ? 16 : 10);
      if (Number.isFinite(n) && n > 0 && n <= 0x10ffff) {
        try {
          return String.fromCodePoint(n);
        } catch {
          return match;
        }
      }
      return match;
    }
    return NAMED_ENTITIES[token] ?? match;
  });
}

/** 去掉 B 站标题里的 <em class="keyword"> 等标签并还原 HTML 实体。 */
export function cleanText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return decodeEntities(String(value).replace(/<[^>]+>/g, '')).trim();
}

/** 把 "MM:SS" / "HH:MM:SS" / 秒数统一换成秒。 */
export function durationSeconds(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0;
  const text = str(value);
  if (!text) return 0;
  if (text.includes(':')) {
    let total = 0;
    for (const part of text.split(':')) {
      const n = Number(part);
      if (!Number.isFinite(n)) return 0;
      total = total * 60 + Math.trunc(n);
    }
    return total;
  }
  const n = Number(text);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/** forceHttps=false 时只处理 '//' 前缀：TV 直链可能是 http://，必须保持上游原样。 */
function httpsUrl(value: unknown, forceHttps = true): string {
  const text = str(value);
  if (!text) return '';
  if (text.startsWith('//')) return 'https:' + text;
  if (forceHttps && text.startsWith('http://')) return 'https://' + text.slice(7);
  return text;
}

function vipLabelOf(status: number): string {
  return VIP_LABELS[status] ?? '会员';
}

// ===== 会话与请求 ===== //

let buvidCache: { b3: string; b4: string; at: number } | null = null;
let wbiCache: { img: string; sub: string; at: number } | null = null;

async function getBuvid(env: Env): Promise<{ b3: string; b4: string }> {
  // KV 优先（跨 isolate 共享，30 分钟）；KV 为空或不可用时用模块缓存兜底。
  const stored = await kvGetJson<{ b3?: string; b4?: string }>(env, BUVID_CACHE_KV_KEY);
  if (stored && str(stored.b3)) {
    const hit = { b3: str(stored.b3), b4: str(stored.b4) };
    buvidCache = { ...hit, at: Date.now() };
    return hit;
  }
  if (buvidCache && Date.now() - buvidCache.at < BUVID_TTL_MS) {
    return { b3: buvidCache.b3, b4: buvidCache.b4 };
  }
  try {
    const res = await apiFetch(
      env,
      'bilibili',
      API_SPI,
      {
        method: 'GET',
        headers: {
          'user-agent': UA_PC,
          'referer': 'https://www.bilibili.com/',
          'origin': 'https://www.bilibili.com',
          'accept': 'application/json, text/plain, */*',
        },
      },
      6000,
    );
    if (!res.ok) return { b3: '', b4: '' };
    const payload = await readJsonResponse<Record<string, any>>(res);
    const data = asRecord(payload.data);
    const fresh = { b3: str(data.b_3), b4: str(data.b_4) };
    if (fresh.b3) {
      buvidCache = { ...fresh, at: Date.now() };
      await kvPutJson(env, BUVID_CACHE_KV_KEY, fresh, BILI_CACHE_TTL_SECONDS);
      return buvidCache;
    }
    return fresh;
  } catch {
    // 游客指纹缺失不阻塞主流程
    return { b3: '', b4: '' };
  }
}

async function makeCtx(env: Env, rawCookie: string): Promise<BiliCtx> {
  const map = parseCookieString(rawCookie || '');
  const loggedIn = Boolean(map.SESSDATA);
  if (!map.buvid3) {
    const { b3, b4 } = await getBuvid(env);
    if (b3) map.buvid3 = b3;
    if (b4 && !map.buvid4) map.buvid4 = b4;
  }
  return { cookie: cookieString(map), loggedIn, env };
}

function makeHeaders(cookie: string, overrides?: Record<string, string>): Headers {
  const headers = new Headers();
  headers.set('user-agent', UA_PC);
  headers.set('referer', 'https://www.bilibili.com/');
  headers.set('origin', 'https://www.bilibili.com');
  headers.set('accept', 'application/json, text/plain, */*');
  headers.set('accept-language', 'zh-CN,zh;q=0.9,en;q=0.8');
  if (cookie) headers.set('cookie', cookie);
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined && value !== null) headers.set(key, value);
    }
  }
  return headers;
}

function buildHeaders(ctx: BiliCtx, overrides?: Record<string, string>): Headers {
  return makeHeaders(ctx.cookie, overrides);
}

async function readJsonPayload(res: Response): Promise<Record<string, any>> {
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, any>;
  } catch {
    throw new BiliUpstreamError(-1, 'B 站接口返回的不是 JSON', {
      kind: 'infra',
      httpStatus: res.status,
      retryable: true,
      code: 'upstream_unavailable',
    });
  }
}

const REGION_BILI_CODES = new Set([-10403, -688, -689]);
const REGION_MESSAGE_RE = /所在地区不可观看|仅限中国大陆|地区限制|地域限制|版权.*地区|area limit/i;

/** 根据上游业务码 / HTTP 状态归类 B 站错误，供路由与家中回退决策使用。 */
export function classifyBiliError(biliCode: number, httpStatus: number, message: string): {
  code: string;
  kind: BiliErrorKind;
  retryable: boolean;
  status: number;
} {
  if (httpStatus === 412) {
    return { code: 'bilibili_risk', kind: 'risk', retryable: false, status: 502 };
  }
  if (biliCode === -352) {
    return { code: 'bilibili_risk', kind: 'risk', retryable: false, status: 502 };
  }
  if (biliCode === -101) {
    return { code: 'bilibili_auth', kind: 'auth', retryable: false, status: 502 };
  }
  if (REGION_BILI_CODES.has(biliCode) || REGION_MESSAGE_RE.test(message || '')) {
    return { code: 'bilibili_region', kind: 'region', retryable: false, status: 502 };
  }
  if (biliCode === -404) {
    return { code: 'bilibili_not_found', kind: 'bad_param', retryable: false, status: 404 };
  }
  if (httpStatus === 400 || biliCode === -400) {
    return { code: 'bad_request', kind: 'bad_param', retryable: false, status: 400 };
  }
  if (httpStatus === 403 || biliCode === -403) {
    return { code: 'bilibili_forbidden', kind: 'auth', retryable: false, status: 502 };
  }
  if (httpStatus >= 500 || httpStatus === 429 || biliCode === -1) {
    return { code: 'upstream_unavailable', kind: 'infra', retryable: true, status: 502 };
  }
  return { code: 'bilibili_error', kind: 'biz', retryable: false, status: 502 };
}

export interface BiliUpstreamErrorOptions {
  kind?: BiliErrorKind;
  httpStatus?: number;
  retryable?: boolean;
  node?: BiliResolveNode;
  code?: string;
  status?: number;
}

/** B 站上游结构化错误：保留业务码、HTTP 状态、分类与是否可重试。 */
export class BiliUpstreamError extends HttpError {
  biliCode: number;
  kind: BiliErrorKind;
  httpStatus: number;
  retryable: boolean;
  node: BiliResolveNode;
  constructor(biliCode: number, message: string, options: BiliUpstreamErrorOptions = {}) {
    const cls = classifyBiliError(biliCode, options.httpStatus || 200, message);
    super(
      message || `B 站接口返回错误（${biliCode}）`,
      options.status || cls.status,
      options.code || cls.code,
    );
    this.name = 'BiliUpstreamError';
    this.biliCode = biliCode;
    this.kind = options.kind || cls.kind;
    this.httpStatus = options.httpStatus || 200;
    this.retryable = options.retryable !== undefined ? options.retryable : cls.retryable;
    this.node = options.node || 'direct';
  }
}

export function isBiliStructuredError(error: unknown): error is BiliUpstreamError {
  return error instanceof BiliUpstreamError
    || Boolean(error && typeof error === 'object' && typeof (error as { kind?: unknown }).kind === 'string');
}

/** 网络异常/超时或 relay infra 失败统一包装为 infra 错误。 */
export function makeBiliInfraError(error: unknown, node: BiliResolveNode = 'direct'): BiliUpstreamError {
  const rawMsg = errorMessage(error);
  const isTimeout = /abort|timeout|timed out/i.test(rawMsg) || (error instanceof Error && error.name === 'AbortError');
  return new BiliUpstreamError(-1, isTimeout ? 'B 站上游请求超时，请稍后重试' : ('网络请求失败：' + rawMsg.slice(0, 100)), {
    kind: 'infra',
    code: isTimeout ? 'upstream_timeout' : 'upstream_unavailable',
    httpStatus: 0,
    retryable: true,
    status: 502,
    node,
  });
}

function responseNode(res: Response): BiliResolveNode {
  // apiFetch 给每个响应打了实际命中的节点（relay 节点 id / direct / direct-fallback）。
  return res.headers.get('x-api-node') || 'direct';
}

/** 指数退避 + 抖动：第 n 次重试 300ms·2ⁿ，再加 0–250ms 随机抖动（300ms → 600ms）。 */
function backoffDelay(attempt: number): number {
  const base = 300 * Math.pow(2, Math.max(0, attempt));
  return base + Math.floor(Math.random() * 250);
}

/** 节点链里从 nodeId 之后找下一个 relay 节点（风控只换 relay，绝不落 direct）；没有则 -1。 */
function nextRelayAfterNode(nodes: ApiNode[], nodeId: string): number {
  if (!nodeId) return -1;
  const index = nodes.findIndex((node) => node.id === nodeId);
  if (index < 0) return -1;
  for (let i = index + 1; i < nodes.length; i += 1) {
    if (nodes[i].type === 'relay') return i;
  }
  return -1;
}

/**
 * 请求 B 站上游原始响应（节点链交给 apiFetch）：
 * - relay 节点 infra 失败 → apiFetch 换下一个节点；全链 infra 失败 → 直连兜底一次；
 * - HTTP 412 风控 → 换下一个【relay】节点重试（绝不落 direct），没有下一个则抛风控错误；
 * - 网络异常 / 5xx → 内层最多 2 次尝试（指数退避 + 抖动）。
 */
async function biliRawResponse(env: Env, url: string, headers: Headers, options: FetchOptions = {}): Promise<Response> {
  // 中转链路（CF → EdgeOne → B 站）比直连慢，默认给 8s；直连兜底单独用更短的 directTimeoutMs。
  const timeoutMs = options.timeoutMs ?? 8000;
  const maxAttempts = options.retry === false ? 1 : 2;
  const method = options.method === 'POST' ? 'POST' : 'GET';
  const body = method === 'POST' ? (options.body ?? '') : undefined;
  const nodeList = options.nodes ?? await apiNodes(env, 'bilibili');
  let lastError: unknown = null;

  retry: for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let index = options.startIndex ?? 0;
    // 节点轮次：只在 412 风控时换下一个 relay 节点（最多 len+1 轮，索引严格递增）。
    for (let round = 0; round <= nodeList.length; round += 1) {
      const init: RequestInit = { method, headers, redirect: 'follow' };
      if (body !== undefined) init.body = body;
      // relay 侧的 POST 支持（x-bili-method / x-bili-body / 签名 v2）由 apiFetch 的 options 驱动；
      // 直连时 RequestInit 里的 method/body 直接生效，两条路都能走通。GET 时两者都不传，行为不变。
      const fetchOptions: ApiFetchOptions = method === 'POST'
        ? { method: 'POST', body: body ?? '', startIndex: index }
        : { startIndex: index };
      let res: Response;
      try {
        res = await apiFetch(env, 'bilibili', url, init, timeoutMs, fetchOptions);
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts - 1) {
          await sleep(backoffDelay(attempt));
          continue retry;
        }
        break retry;
      }
      if (res.status === 412) {
        if (res.body) await res.body.cancel().catch(() => undefined);
        const nextIndex = nextRelayAfterNode(nodeList, responseNode(res));
        if (nextIndex >= 0) {
          index = nextIndex;
          continue;
        }
        const fallbackDirect = responseNode(res) === 'direct-fallback';
        if (fallbackDirect) {
          // 中转节点全部失败（网络/超时/5xx）后回退直连，而 Cloudflare 直连被 B 站 412：根因通常是中转不可用或配置错误。
          throw new BiliUpstreamError(-352, '中转线路不可用，已回退直连但被 B 站风控拦截，请检查后台「API 代理」节点地址与密钥', {
            kind: 'risk',
            code: 'bilibili_risk',
            httpStatus: 412,
            retryable: false,
            node: 'direct-fallback',
          });
        }
        throw new BiliUpstreamError(-352, '请求被 B 站风控拦截，请稍后重试', {
          kind: 'risk',
          code: 'bilibili_risk',
          httpStatus: 412,
          retryable: false,
          node: responseNode(res),
        });
      }
      if (!res.ok) {
        const status = res.status;
        if (isRelayInfraFailure(res)) {
          if (res.body) await res.body.cancel().catch(() => undefined);
          lastError = new Error(`relay HTTP ${status}`);
          if (attempt < maxAttempts - 1) {
            await sleep(backoffDelay(attempt));
            continue retry;
          }
          throw makeBiliInfraError(lastError, responseNode(res));
        }
        const text = await res.text().catch(() => '');
        // 中转节点鉴权失败（密钥不一致 / 请求过期）：给出可操作的提示，别混成「B 站接口错误」。
        if ((status === 401 || status === 403) && res.headers.get('x-bili-relay') === 'edgeone' && /signature|expired/i.test(text)) {
          const reason = /expired/i.test(text) ? '请求已过期（本机时间偏差过大？）' : '签名不匹配';
          throw new BiliUpstreamError(0, 'API 代理节点鉴权失败（' + reason + '）：请检查后台「API 代理」里该节点的密钥是否与 relay 的 BILI_RELAY_SECRET 一致', {
            kind: 'auth',
            code: 'bilibili_relay_auth',
            httpStatus: status,
            retryable: false,
            node: responseNode(res),
          });
        }
        if (status >= 500 && attempt < maxAttempts - 1) {
          lastError = new Error(`HTTP ${status}`);
          await sleep(backoffDelay(attempt));
          continue retry;
        }
        const suffix = text ? '：' + cleanText(text).slice(0, 80) : '';
        const cls = classifyBiliError(0, status, text);
        throw new BiliUpstreamError(0, `B 站接口返回 HTTP ${status}${suffix}`, {
          kind: cls.kind,
          code: cls.code,
          httpStatus: status,
          retryable: cls.retryable,
          node: responseNode(res),
        });
      }
      return res;
    }
  }
  throw makeBiliInfraError(lastError);
}

/** 读 JSON 并判断业务码：命中风控码（-352/-10403/-688/-689/-509）时换下一个 relay 节点重试。 */
async function fetchJsonWithHeaders(env: Env, url: string, headers: Headers, options: FetchOptions = {}): Promise<Record<string, any>> {
  const nodeList = options.nodes ?? await apiNodes(env, 'bilibili');
  let startIndex = options.startIndex ?? 0;
  for (let round = 0; round <= nodeList.length; round += 1) {
    const res = await biliRawResponse(env, url, headers, { ...options, nodes: nodeList, startIndex });
    const payload = await readJsonPayload(res);
    const code = toNumber(payload.code, 0);
    if (!RISK_BILI_CODES.has(code)) return payload;
    // 业务码风控：只换下一个 relay 节点重试（不落 direct）；没有下一个节点则按原样抛业务错误。
    const nextIndex = nextRelayAfterNode(nodeList, responseNode(res));
    if (nextIndex < 0) {
      const message = cleanText(payload.message ?? payload.msg ?? '') || `B 站接口返回错误（${code}）`;
      throw new BiliUpstreamError(code, message);
    }
    startIndex = nextIndex;
  }
  throw new BiliUpstreamError(-352, '请求被 B 站风控拦截，请稍后重试', {
    kind: 'risk',
    code: 'bilibili_risk',
    httpStatus: 412,
    retryable: false,
  });
}

const fetchBiliRaw = (ctx: BiliCtx, url: string, options: FetchOptions = {}): Promise<Record<string, any>> =>
  fetchJsonWithHeaders(ctx.env, url, buildHeaders(ctx, options.headers), options);

function ensureOk(payload: Record<string, any>): Record<string, any> {
  const code = toNumber(payload.code, 0);
  if (code !== 0) {
    const message = cleanText(payload.message ?? payload.msg ?? '') || `B 站接口返回错误（${code}）`;
    throw new BiliUpstreamError(code, message);
  }
  return payload;
}

function buildQuery(params: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.join('&');
}

function appendQuery(url: string, query: string): string {
  if (!query) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

async function fetchJson(
  ctx: BiliCtx,
  url: string,
  params?: Record<string, unknown>,
  options: FetchOptions = {},
): Promise<Record<string, any>> {
  const full = appendQuery(url, params ? buildQuery(params) : '');
  const payload = await fetchBiliRaw(ctx, full, options);
  return ensureOk(payload);
}

// ===== WBI 签名 ===== //

async function getWbiKeys(ctx: BiliCtx): Promise<{ img: string; sub: string }> {
  // KV 优先（跨 isolate 共享，30 分钟）；KV 为空或不可用时用模块缓存兜底。
  const stored = await kvGetJson<{ img?: string; sub?: string }>(ctx.env, WBI_CACHE_KV_KEY);
  if (stored && str(stored.img) && str(stored.sub)) {
    const hit = { img: str(stored.img), sub: str(stored.sub) };
    wbiCache = { ...hit, at: Date.now() };
    return hit;
  }
  if (wbiCache && Date.now() - wbiCache.at < WBI_TTL_MS) return { img: wbiCache.img, sub: wbiCache.sub };
  // nav 在未登录时返回 code=-101，但 data.wbi_img 仍然可用，所以这里不做 ensureOk。
  const payload = await fetchBiliRaw(ctx, API_NAV, {});
  const data = asRecord(payload.data);
  const wbi = asRecord(data.wbi_img);
  const imgUrl = str(wbi.img_url);
  const subUrl = str(wbi.sub_url);
  const img = imgUrl ? imgUrl.split('/').pop()!.split('.')[0] : '';
  const sub = subUrl ? subUrl.split('/').pop()!.split('.')[0] : '';
  if (!img || !sub) {
    throw new BiliUpstreamError(-1, '无法获取 WBI 签名密钥', {
      kind: 'infra',
      code: 'upstream_unavailable',
      retryable: true,
      httpStatus: 0,
    });
  }
  wbiCache = { img, sub, at: Date.now() };
  await kvPutJson(ctx.env, WBI_CACHE_KV_KEY, { img, sub }, BILI_CACHE_TTL_SECONDS);
  return { img, sub };
}

/**
 * 生成已签名的 query 串（含 wts 与 w_rid）。
 * 注意：不能用 URLSearchParams（空格编码成 +），这里统一用 encodeURIComponent；
 * 值里的 ! ' ( ) * 先过滤掉，再用同一段 query 发请求。
 */
async function wbiQuery(ctx: BiliCtx, params: Record<string, unknown>): Promise<string> {
  const { img, sub } = await getWbiKeys(ctx);
  const raw = img + sub;
  let mixin = '';
  for (const index of MIXIN_KEY_TAB) {
    if (index < raw.length) mixin += raw[index];
  }
  mixin = mixin.slice(0, 32);
  const all: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    all[key] = String(value);
  }
  all.wts = String(Math.floor(Date.now() / 1000));
  const parts: string[] = [];
  for (const key of Object.keys(all).sort()) {
    const value = all[key].replace(/[!'()*]/g, '');
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  const query = parts.join('&');
  const w_rid = md5Hex(query + mixin);
  return `${query}&w_rid=${w_rid}`;
}

async function fetchWbiJson(
  ctx: BiliCtx,
  url: string,
  params: Record<string, unknown>,
  options: FetchOptions = {},
): Promise<Record<string, any>> {
  const query = await wbiQuery(ctx, params);
  const payload = await fetchBiliRaw(ctx, appendQuery(url, query), options);
  return ensureOk(payload);
}

// ===== 归一化辅助 ===== //

function normalizeStreams(
  dash: Record<string, any>,
  forceHttps = true,
): { video: any[]; audio: any[]; dolby: any[]; flac: any[] } {
  const norm = (items: unknown): any[] =>
    asArray(items).map((raw) => {
      const item = asRecord(raw);
      const backups = asArray(item.backupUrl ?? item.backup_url)
        .map((u) => httpsUrl(u, forceHttps))
        .filter((u) => u !== '');
      return {
        id: toNumber(item.id, 0),
        baseUrl: httpsUrl(item.baseUrl ?? item.base_url, forceHttps),
        backupUrls: backups,
        bandwidth: toNumber(item.bandwidth, 0),
        codecs: str(item.codecs),
        width: toNumber(item.width, 0),
        height: toNumber(item.height, 0),
        frameRate: str(item.frameRate ?? item.frame_rate),
        mimeType: str(item.mimeType ?? item.mime_type),
        // 新增：TV 端区分 H.264/H.265（codecid 7/12/13）与流体积（size），Web 端也一并带出。
        codecid: toNumber(item.codecid, 0),
        size: toNumber(item.size, 0),
      };
    });
  return {
    video: norm(dash.video),
    audio: norm(dash.audio),
    dolby: norm(asRecord(dash.dolby).audio),
    flac: norm(asRecord(dash.flac).audio),
  };
}

function archiveItem(raw: unknown): Record<string, any> {
  const row = asRecord(raw);
  return {
    bvid: row.bvid ?? null,
    aid: row.aid ?? null,
    title: cleanText(row.title),
    cover: httpsUrl(row.pic),
    duration: toNumber(row.duration, 0),
    pubdate: toNumber(row.pubdate, 0),
    stat: asRecord(row.stat),
  };
}

// ===== 视频与番剧详情 ===== //

async function videoDetail(ctx: BiliCtx, bvid: string, aid: number, page = 1): Promise<Record<string, any>> {
  const params: Record<string, unknown> = {};
  if (bvid) params.bvid = bvid;
  else if (aid) params.aid = aid;
  else throw new HttpError('缺少视频编号', 400, 'bad_request');
  const payload = await fetchJson(ctx, API_VIEW, params);
  const data = asRecord(payload.data);

  const pages: any[] = asArray(data.pages).map((raw) => {
    const item = asRecord(raw);
    const dimension = asRecord(item.dimension);
    return {
      page: item.page ?? null,
      cid: item.cid ?? null,
      part: item.part || 'P' + str(item.page),
      duration: toNumber(item.duration, 0),
      width: dimension.width ?? null,
      height: dimension.height ?? null,
    };
  });
  const pageNo = Math.max(1, Math.min(Math.trunc(toNumber(page, 1)) || 1, pages.length || 1));
  const current = pages.find((item) => Number(item.page) === pageNo) || pages[0] || {};

  let season: Record<string, any> | null = null;
  const ugc = asRecord(data.ugc_season);
  if (Object.keys(ugc).length > 0) {
    let episodeCount = 0;
    for (const sectionRaw of asArray(ugc.sections)) {
      episodeCount += asArray(asRecord(sectionRaw).episodes).length;
    }
    season = {
      id: ugc.id ?? null,
      title: ugc.title ?? '',
      cover: httpsUrl(ugc.cover),
      mid: ugc.mid ?? null,
      ep_count: toNumber(ugc.ep_count, 0) || episodeCount,
      intro: ugc.intro || '',
    };
  }

  const owner = asRecord(data.owner);
  const stat = asRecord(data.stat);
  return {
    kind: 'video',
    bvid: data.bvid ?? null,
    aid: data.aid ?? null,
    cid: current.cid ?? data.cid ?? null,
    title: cleanText(data.title),
    cover: httpsUrl(data.pic),
    duration: toNumber(data.duration, 0),
    pubdate: toNumber(data.pubdate, 0),
    desc: cleanText(data.desc),
    owner: {
      mid: owner.mid ?? null,
      name: owner.name ?? '',
      face: httpsUrl(owner.face),
    },
    stat: {
      view: toNumber(stat.view, 0),
      danmaku: toNumber(stat.danmaku, 0),
      like: toNumber(stat.like, 0),
      coin: toNumber(stat.coin, 0),
      favorite: toNumber(stat.favorite, 0),
      reply: toNumber(stat.reply, 0),
      share: toNumber(stat.share, 0),
    },
    dimension: asRecord(data.dimension),
    pages,
    page: pageNo,
    season,
    url: 'https://www.bilibili.com/video/' + str(data.bvid),
  };
}

function mapPgcEpisode(raw: any, sectionTitle = ''): Record<string, any> {
  const ep = asRecord(raw);
  const title = cleanText(ep.title) || `第 ${str(ep.title)} 话`;
  return {
    ep_id: ep.id ?? ep.ep_id ?? null,
    aid: ep.aid ?? null,
    bvid: ep.bvid ?? null,
    cid: ep.cid ?? null,
    title,
    long_title: cleanText(ep.long_title),
    cover: httpsUrl(ep.cover),
    // PGC 接口的 duration 是毫秒，统一换成秒
    duration: Math.round(toNumber(ep.duration, 0) / 1000),
    pub_time: toNumber(ep.pub_time, 0),
    badge: ep.badge || '',
    section: sectionTitle,
  };
}

async function bangumiDetail(ctx: BiliCtx, seasonId?: number, epId?: number): Promise<Record<string, any>> {
  if (!seasonId && !epId) throw new HttpError('番剧需要 season_id 或 ep_id', 400, 'bad_request');
  const params: Record<string, unknown> = seasonId ? { season_id: seasonId } : { ep_id: epId };
  const payload = await fetchJson(ctx, API_PGC_SEASON, params);
  const result = asRecord(payload.result);

  const episodes: any[] = asArray(result.episodes).map((raw) => mapPgcEpisode(raw));

  // 活动 / 未开播的番剧常把花絮、官宣等可播放内容放在 section[].episodes，顶层 episodes 为空。
  // 仅在这种情况下合并各分栏里的 PGC 剧集（ep_id 与 cid 均有效），避免把普通番剧的大量花絮 / 预告塞进剧集列表。
  if (episodes.length === 0) {
    const seen = new Set<number>();
    for (const sectionRaw of asArray(result.section)) {
      const section = asRecord(sectionRaw);
      const sectionTitle = cleanText(section.title);
      for (const raw of asArray(section.episodes)) {
        const ep = asRecord(raw);
        const itemEpId = toNumber(ep.id ?? ep.ep_id, 0);
        const itemCid = toNumber(ep.cid, 0);
        if (itemEpId <= 0 || itemCid <= 0 || seen.has(itemEpId)) continue;
        seen.add(itemEpId);
        episodes.push(mapPgcEpisode(ep, sectionTitle));
      }
    }
  }

  let wanted: any = null;
  if (epId) wanted = episodes.find((item) => Number(item.ep_id) === Number(epId)) || null;
  const current = wanted || episodes[0] || {};
  const stat = asRecord(result.stat);
  const rating = asRecord(result.rating).score;

  return {
    kind: 'bangumi',
    season_id: result.season_id ?? null,
    media_id: result.media_id ?? null,
    title: cleanText(result.title),
    cover: httpsUrl(result.cover),
    evaluate: cleanText(result.evaluate),
    rating: rating ?? null,
    ep_count: episodes.length,
    stat: {
      views: toNumber(stat.views, 0),
      favorites: toNumber(stat.favorites, 0),
      danmakus: toNumber(stat.danmakus, 0),
    },
    episodes,
    episode: current,
    bvid: current.bvid ?? null,
    aid: current.aid ?? null,
    cid: current.cid ?? null,
    ep_id: current.ep_id ?? null,
    duration: toNumber(current.duration, 0),
    season_type_name: result.season_type_name || '',
    url: 'https://www.bilibili.com/bangumi/play/ep' + str(current.ep_id),
  };
}

// ===== 播放地址 ===== //

/** TV 端接口头：TV UA + buvid/app-key/env，**不发 Referer**（带 Referer 实测会 403）。 */
function tvApiHeaders(cfg: TvConfig): Headers {
  const headers = new Headers();
  headers.set('user-agent', UA_TV);
  headers.set('buvid', cfg.buvid);
  headers.set('app-key', 'android_tv_yst');
  headers.set('env', 'prod');
  headers.set('accept', 'application/json, text/plain, */*');
  headers.set('accept-language', 'zh-CN,zh;q=0.9');
  return headers;
}

/** qn_extras[].need_vip 既可能是布尔也可能是 0/1 数字或字符串。 */
function tvTruthy(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'number') return value !== 0;
  const text = str(value).toLowerCase();
  return text === 'true' || text === '1';
}

/**
 * TV 端 playurl（去水印解析）：GET /x/tv/playurl + appkey/appsec 签名 + access_key。
 * 复用 biliRawResponse（relay/直连、重试、412→风控）；TV 端不认 Cookie，所以不带 cookie。
 */
async function tvPlayinfo(ctx: BiliCtx, params: BiliPlayinfoParams, cid: number): Promise<Record<string, any>> {
  const env = ctx.env;
  const cfg = tvConfig(env);
  const aid = parsePositiveInt(params.aid, 'aid');
  const requestedQn = params.qn && params.qn > 0 ? Math.trunc(params.qn) : 80;
  const accessKey = await currentTvAccessKey(env);
  const query = tvSignedQuery(
    {
      ...tvCommonParams(cfg),
      ...tvPlayurlDeviceParams(),
      access_key: accessKey,
      cid,
      object_id: aid,
      qn: requestedQn,
      fnval: '131088',
      fnver: '0',
      playurl_type: '1',
      play_model: '0',
      play_scene: '0',
      source_type: '2',
      drm_tech_type: '3',
      device_name: 'android',
      spmid: 'ott-platform.ott-detail.0.0',
      fromspmid: 'ott-platform.ott-detail.0.0',
      preview: '0',
      preview_end: '0',
      preview_from_guest: '0',
      is_global_preview_end: '0',
      is_portrait: 'false',
      is_switch_qn: 'false',
      force_host: '0',
      ogv_aid: '',
      teenager_mode: '1',
      uid: '0',
    },
    cfg.appsec,
  );
  const payload = ensureOk(
    await fetchJsonWithHeaders(env, `${TV_HOST}/x/tv/playurl?${query}`, tvApiHeaders(cfg), { timeoutMs: 8000 }),
  );
  const data = asRecord(payload.data);
  // TV 直链常是 http://，不能强制改 https，否则签名直链会失效。
  const dash = normalizeStreams(asRecord(data.dash), false);
  const videoIds = dash.video.map((stream) => Number(stream.id)).filter((id) => Number.isFinite(id) && id > 0);
  const availableIds = new Set<number>(videoIds);
  // 不要用 data.quality：TV 端回报的档位会虚高，实际给的是 dash.video[].id。
  const qn = videoIds.length ? Math.max(...videoIds) : requestedQn;
  const acceptRaw = asArray(data.accept_quality).map((q) => toNumber(q, 0)).filter((q) => q > 0);
  const acceptQuality = acceptRaw.length ? acceptRaw : [...availableIds].sort((a, b) => b - a);
  const acceptDesc = asArray(data.accept_description).map((d) => str(d));
  const extras = asArray(data.qn_extras).map((raw) => asRecord(raw));
  const vipOf = (value: number): boolean => {
    const hit = extras.find((extra) => toNumber(extra.qn, 0) === value);
    if (hit) return tvTruthy(hit.need_vip);
    return VIP_QUALITIES.has(value);
  };
  const qualities = acceptQuality.map((value, index) => ({
    qn: value,
    label: BILI_QUALITY_LABELS[value] || acceptDesc[index] || `清晰度 ${value}`,
    short: BILI_QUALITY_SHORT[value] ?? String(value),
    available: availableIds.has(value),
    vip: vipOf(value),
  }));
  qualities.sort((a, b) => {
    const ia = QUALITY_ORDER.indexOf(a.qn);
    const ib = QUALITY_ORDER.indexOf(b.qn);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  return {
    qn,
    qualityLabel: BILI_QUALITY_LABELS[qn] || String(qn),
    qualities,
    dash,
    durl: [],
    loggedIn: false,
    format: 'dash',
    channel: 'tv',
    userAgent: UA_TV,
  };
}

async function playinfoInternal(ctx: BiliCtx, params: BiliPlayinfoParams): Promise<Record<string, any>> {
  const kind = params.kind === 'bangumi' ? 'bangumi' : 'video';
  const cid = parsePositiveInt(params.cid, 'cid');
  // TV 通道（去水印解析）走单独一条路径；Web 分支逐字不变。
  if (params.channel === 'tv') return tvPlayinfo(ctx, params, cid);
  const qn = params.qn && params.qn > 0 ? Math.trunc(params.qn) : 80;
  const format = params.format === 'mp4' ? 'mp4' : 'dash';
  const fnval = format === 'mp4' ? 1 : 4048;

  let data: Record<string, any>;
  if (kind === 'bangumi') {
    const epId = parsePositiveInt(params.ep_id, 'ep_id');
    const payload = await fetchJson(ctx, API_PGC_PLAYURL, {
      cid,
      ep_id: epId,
      qn,
      fnval,
      fnver: 0,
      fourk: 1,
    });
    data = asRecord(payload.result);
  } else {
    const bvid = str(params.bvid);
    if (!bvid) throw new HttpError('缺少 bvid', 400, 'bad_request');
    const query = { bvid, cid, qn, fnval, fnver: 0, fourk: 1 };
    let payload: Record<string, any>;
    try {
      payload = await fetchWbiJson(ctx, API_PLAYURL, query);
    } catch (error) {
      if (error instanceof BiliUpstreamError && error.biliCode === -403) {
        payload = await fetchJson(ctx, API_PLAYURL_LEGACY, query);
      } else {
        throw error;
      }
    }
    data = asRecord(payload.data);
  }

  const dash = normalizeStreams(asRecord(data.dash));
  const durl: any[] = asArray(data.durl).map((raw) => {
    const item = asRecord(raw);
    return {
      order: item.order ?? 0,
      url: httpsUrl(item.url),
      backupUrls: asArray(item.backup_url ?? item.backupUrl)
        .map((u) => httpsUrl(u))
        .filter((u) => u !== ''),
      length: toNumber(item.length, 0),
      size: toNumber(item.size, 0),
    };
  });

  const availableIds = new Set<number>();
  for (const stream of dash.video) {
    const id = Number(stream.id);
    if (Number.isFinite(id) && id > 0) availableIds.add(id);
  }
  if (durl.length) {
    const q = toNumber(data.quality, 0);
    if (q > 0) availableIds.add(q);
  }
  const acceptRaw = asArray(data.accept_quality);
  const acceptQuality = acceptRaw.length
    ? acceptRaw.map((q) => toNumber(q, 0)).filter((q) => q > 0)
    : [...availableIds].sort((a, b) => b - a);
  const acceptDesc = asArray(data.accept_description).map((d) => str(d));

  const qualities = acceptQuality.map((q, index) => ({
    qn: q,
    label: BILI_QUALITY_LABELS[q] || acceptDesc[index] || `清晰度 ${q}`,
    short: BILI_QUALITY_SHORT[q] ?? String(q),
    available: availableIds.has(q),
    vip: VIP_QUALITIES.has(q),
  }));
  qualities.sort((a, b) => {
    const ia = QUALITY_ORDER.indexOf(a.qn);
    const ib = QUALITY_ORDER.indexOf(b.qn);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  const currentQn = toNumber(data.quality, 0);
  return {
    qn: currentQn,
    qualityLabel: BILI_QUALITY_LABELS[currentQn] || String(currentQn),
    qualities,
    dash,
    durl,
    loggedIn: ctx.loggedIn,
    format,
  };
}

// ===== 搜索 ===== //

async function searchInternal(ctx: BiliCtx, params: BiliSearchParams): Promise<Record<string, any>> {
  const keyword = str(params.keyword).trim();
  if (!keyword) throw new HttpError('请输入搜索关键词', 400, 'bad_request');
  const searchType = str(params.type) || 'video';
  const apiType = SEARCH_TYPE_MAP[searchType] || 'video';
  const page = Math.max(1, Math.trunc(toNumber(params.page, 1)) || 1);
  const order = str(params.order);
  const duration = str(params.duration);
  // 短缓存（90s）：key 含 关键词 / 页 / type / order / duration + 登录态。
  const cacheKey = SEARCH_CACHE_PREFIX + md5Hex(JSON.stringify([keyword, searchType, page, order, duration, loginCacheKey(ctx.cookie)]));
  const cached = await kvGetJson<Record<string, any>>(ctx.env, cacheKey);
  if (cached) return cached;
  const query: Record<string, unknown> = { search_type: apiType, keyword, page };
  if (apiType === 'video') {
    query.page_size = 30;
    if (order) query.order = order;
    if (duration) query.duration = duration;
  }

  const payload = await fetchWbiJson(ctx, API_SEARCH, query);
  const data = asRecord(payload.data);
  const rows = asArray(data.result);
  let items: any[];

  if (apiType === 'video') {
    items = rows.map((raw) => {
      const row = asRecord(raw);
      return {
        type: 'video',
        bvid: row.bvid ?? null,
        aid: row.aid ?? null,
        title: cleanText(row.title),
        author: cleanText(row.author),
        mid: row.mid ?? null,
        cover: httpsUrl(row.pic),
        duration: durationSeconds(row.duration),
        play: toNumber(row.play, 0),
        danmaku: toNumber(row.video_review, 0),
        favorites: toNumber(row.favorites, 0),
        pubdate: toNumber(row.pubdate, 0),
        description: cleanText(row.description),
        tag: cleanText(row.tag),
      };
    });
  } else if (apiType === 'bili_user') {
    items = rows.map((raw) => {
      const row = asRecord(raw);
      return {
        type: 'user',
        mid: row.mid ?? null,
        name: cleanText(row.uname),
        face: httpsUrl(row.upic),
        fans: toNumber(row.fans, 0),
        videos: toNumber(row.videos, 0),
        sign: cleanText(row.usign),
      };
    });
  } else {
    items = rows.map((raw) => {
      const row = asRecord(raw);
      return {
        type: 'bangumi',
        season_id: row.season_id ?? null,
        media_id: row.media_id ?? null,
        title: cleanText(row.title),
        cover: httpsUrl(row.cover),
        evaluate: cleanText(row.evaluate || row.desc),
        index_show: cleanText(row.index_show),
        styles: cleanText(row.styles),
        areas: cleanText(row.areas),
        season_type_name: cleanText(row.season_type_name),
        badge: cleanText(row.badge),
        score: asRecord(row.rating).score ?? null,
      };
    });
  }

  const result = {
    page: toNumber(data.page, page) || page,
    pages: toNumber(data.numPages, 0),
    total: toNumber(data.numResults, 0) || items.length,
    items,
  };
  await kvPutJson(ctx.env, cacheKey, result, SEARCH_CACHE_TTL_SECONDS);
  return result;
}

// ===== 合集 / 系列 / 收藏夹 / UP 投稿 ===== //

async function seasonArchives(ctx: BiliCtx, seasonId: number, mid: number, pageNum = 1, pageSize = 30): Promise<Record<string, any>> {
  const payload = await fetchJson(ctx, API_SEASON_ARCHIVES, {
    mid,
    season_id: seasonId,
    page_num: Math.max(1, Math.trunc(pageNum) || 1),
    page_size: Math.min(100, Math.max(1, Math.trunc(pageSize) || 30)),
  });
  const data = asRecord(payload.data);
  const meta = asRecord(data.meta);
  const archives = asArray(data.archives).map(archiveItem);
  const page = asRecord(data.page);
  return {
    kind: 'season',
    season_id: meta.season_id ?? seasonId,
    mid: meta.mid ?? mid,
    title: cleanText(meta.title) || `合集 ${seasonId}`,
    cover: httpsUrl(meta.cover),
    description: cleanText(meta.description),
    total: toNumber(page.total, 0) || archives.length,
    page: toNumber(page.page_num, 0) || Math.max(1, Math.trunc(pageNum) || 1),
    page_size: toNumber(page.page_size, 0) || Math.min(100, Math.max(1, Math.trunc(pageSize) || 30)),
    items: archives,
    url: 'https://space.bilibili.com/' + str(mid) + '/channel/collectiondetail?sid=' + str(seasonId),
  };
}

async function seriesArchives(ctx: BiliCtx, seriesId: number, mid: number): Promise<Record<string, any>> {
  const payload = await fetchJson(ctx, API_SERIES_ARCHIVES, { mid, series_id: seriesId, pn: 1, ps: 100 });
  const data = asRecord(payload.data);
  const archives = asArray(data.archives).map(archiveItem);
  return {
    kind: 'series',
    series_id: seriesId,
    mid,
    title: '系列 ' + str(seriesId),
    total: archives.length,
    items: archives,
    url: 'https://space.bilibili.com/' + str(mid) + '/lists',
  };
}

async function fetchFavFoldersRaw(ctx: BiliCtx, mid: number): Promise<Record<string, any>[]> {
  const payload = await fetchJson(ctx, API_FAV_FOLDERS, { up_mid: mid });
  const data = asRecord(payload.data);
  return asArray(data.list).map((raw) => asRecord(raw));
}

async function favFolders(ctx: BiliCtx, mid: number): Promise<any[]> {
  const rows = await fetchFavFoldersRaw(ctx, mid);
  return rows.map((row) => ({
    id: row.id ?? null,
    title: cleanText(row.title),
    media_count: toNumber(row.media_count, 0),
    cover: httpsUrl(row.cover),
  }));
}

async function favItems(ctx: BiliCtx, mediaId: number, page = 1): Promise<Record<string, any>> {
  const pageNo = Math.max(1, Math.trunc(page) || 1);
  const payload = await fetchJson(ctx, API_FAV_ITEMS, {
    media_id: mediaId,
    pn: pageNo,
    ps: 20,
    platform: 'web',
  });
  const data = asRecord(payload.data);
  const info = asRecord(data.info);
  const items = asArray(data.medias).map((raw) => {
    const row = asRecord(raw);
    const upper = asRecord(row.upper);
    return {
      bvid: row.bvid ?? null,
      aid: row.id ?? null,
      title: cleanText(row.title),
      cover: httpsUrl(row.cover),
      duration: toNumber(row.duration, 0),
      pubdate: toNumber(row.pubtime, 0),
      author: cleanText(upper.name),
      mid: upper.mid ?? null,
    };
  });
  return {
    kind: 'fav',
    media_id: mediaId,
    title: cleanText(info.title) || `收藏夹 ${mediaId}`,
    cover: httpsUrl(info.cover),
    total: toNumber(info.media_count, 0) || items.length,
    page: pageNo,
    items,
    url: 'https://www.bilibili.com/medialist/detail/ml' + str(mediaId),
  };
}

async function spaceVideos(ctx: BiliCtx, mid: number, page = 1, keyword = ''): Promise<Record<string, any>> {
  // 空间投稿接口有额外的风控参数：缺了 dm_img_* 会直接 -352 / 412。
  const pageNo = Math.max(1, Math.trunc(page) || 1);
  const query: Record<string, unknown> = {
    mid,
    pn: pageNo,
    ps: 30,
    order: 'pubdate',
    platform: 'web',
    web_location: 1550101,
    dm_img_list: '[]',
    dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
    dm_cover_img_str:
      'QU5HTEUgKE5WSURJQSwgTlZJRElBIEdlRm9yY2UgR1RYIDE2NTAgKDB4MDAwMDFGOTEpIERpcmVjdDNEMTEgdnNfNV8wIHBzXzVfMCwgRDNEMTEpR29vZ2xlIEluYy4gKE5WSURJQS',
    dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
  };
  if (keyword) query.keyword = keyword;
  const payload = await fetchWbiJson(ctx, API_SPACE_VIDEOS, query, {
    headers: {
      Referer: 'https://space.bilibili.com/' + str(mid) + '/video',
      Origin: 'https://space.bilibili.com',
    },
  });
  const data = asRecord(payload.data);
  const pageInfo = asRecord(data.page);
  const items = asArray(asRecord(data.list).vlist).map((raw) => {
    const row = asRecord(raw);
    return {
      bvid: row.bvid ?? null,
      aid: row.aid ?? null,
      title: cleanText(row.title),
      cover: httpsUrl(row.pic),
      // 空间投稿接口的 length 是 "MM:SS" 字符串，统一换成秒
      duration: durationSeconds(row.length),
      pubdate: toNumber(row.created, 0),
      play: toNumber(row.play, 0),
      description: cleanText(row.description),
    };
  });
  return {
    kind: 'space',
    mid,
    title: 'UP 主投稿',
    total: toNumber(pageInfo.count, 0) || items.length,
    page: toNumber(pageInfo.pn, 0) || pageNo,
    items,
    url: 'https://space.bilibili.com/' + str(mid) + '/video',
  };
}

// ===== 账号资料与扫码登录 ===== //

async function navInternal(ctx: BiliCtx): Promise<BiliNavResult> {
  try {
    // nav 未登录返回 code=-101，这里需要读取 data/ message，不能走 ensureOk。
    const payload = await fetchBiliRaw(ctx, API_NAV, {});
    const data = asRecord(payload.data);
    const isLogin = toNumber(payload.code, 0) === 0 && Boolean(data.isLogin);
    if (!isLogin) {
      const message = cleanText(payload.message) || (data.isLogin ? '账号未登录' : '账号未登录或 Cookie 已失效');
      return { ok: false, isLogin: false, message };
    }
    const vipStatus = toNumber(data.vipStatus, 0);
    const levelInfo = asRecord(data.level_info);
    return {
      ok: true,
      isLogin: true,
      name: str(data.uname),
      mid: data.mid,
      face: httpsUrl(data.face),
      vipStatus,
      vipLabel: vipLabelOf(vipStatus),
      level: toNumber(levelInfo.current_level, 0),
    };
  } catch (error) {
    return { ok: false, isLogin: false, message: errorMessage(error) || '无法连接 B 站' };
  }
}

function qrKeyOf(key: string): string {
  return QR_KV_PREFIX + key;
}

function readQrSession(raw: string | null): QrSession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<QrSession>;
    if (!parsed || typeof parsed !== 'object') return null;
    const cookies = asRecord(parsed.cookies);
    const clean: Record<string, string> = {};
    for (const [name, value] of Object.entries(cookies)) {
      if (name && value !== undefined && value !== null && String(value) !== '') clean[name] = String(value);
    }
    return { cookies: clean, createdAt: toNumber(parsed.createdAt, Date.now()) };
  } catch {
    return null;
  }
}

// ===== 对外服务函数（名字固定，管理后台也会调用） ===== //

/** 解析 BV/av/短链/ep/ss/合集/收藏夹，返回归一化详情（kind: video|bangumi|season|fav）。 */
export async function biliResolve(env: Env, cookie: string, source: string): Promise<any> {
  const raw = str(source);
  if (!raw) throw new HttpError('请输入视频链接或 BV 号', 400, 'bad_source');
  // 短缓存（60s）：key 含 source + 登录态；命中直接返回归一化结果（不打上游）。
  const cacheKey = RESOLVE_CACHE_PREFIX + md5Hex(raw + '|' + loginCacheKey(cookie));
  const cached = await kvGetJson<any>(env, cacheKey);
  if (cached) return cached;
  const ctx = await makeCtx(env, cookie);
  const result = await resolveInternal(ctx, raw);
  await kvPutJson(env, cacheKey, result, RESOLVE_CACHE_TTL_SECONDS);
  return result;
}

/** biliResolve 的实际解析逻辑（缓存未命中时执行）。 */
async function resolveInternal(ctx: BiliCtx, raw: string): Promise<any> {
  const env = ctx.env;
  let text = raw;

  const shortPattern = /(?:https?:\/\/)?(?:b23\.tv|bili2233\.cn)\/[^\s"'<>]+/i;
  if (shortPattern.test(text)) {
    const matched = text.match(shortPattern)?.[0] || text;
    const target = /^https?:\/\//i.test(matched) ? matched : 'https://' + matched.replace(/^\/+/, '');
    try {
      const res = await apiFetch(
        env,
        'bilibili',
        target,
        {
          method: 'GET',
          headers: buildHeaders(ctx, { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }),
          redirect: 'follow',
        },
        6000,
      );
      const finalUrl = relayFinalUrl(res, target);
      if (res.status === 412) {
        const targetBiliUrl = /^https:\/\/(?:[a-z0-9-]+\.)*bilibili\.com\//i.test(finalUrl || '');
        if (!targetBiliUrl || finalUrl === target) {
          if (res.body) await res.body.cancel().catch(() => undefined);
          throw new BiliUpstreamError(-352, '请求被 B 站风控拦截，请稍后重试', {
            kind: 'risk',
            code: 'bilibili_risk',
            httpStatus: 412,
            retryable: false,
            node: responseNode(res),
          });
        }
        // b23.tv 已成功跳到 www.bilibili.com，但目标页本身 412：短链展开已经拿到最终地址。
      }
      if (res.body) await res.body.cancel().catch(() => undefined);
      text = finalUrl || target;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw makeBiliInfraError(error);
    }
  } else if (!/^https?:\/\//i.test(text) && /(?:^|\.)bilibili\.com\//i.test(text)) {
    text = 'https://' + text.replace(/^\/+/, '');
  } else if (!/^https?:\/\//i.test(text) && /bilibili\.com\//i.test(text)) {
    const matched = text.match(/https?:\/\/[^\s"'<>]+/i)?.[0];
    if (matched) text = matched;
  }

  // 番剧：/bangumi/play/ep123 / ss456
  const epMatch = text.match(/(?:^|\/)ep(\d+)/);
  const ssMatch = text.match(/(?:^|\/)ss(\d+)/);
  if (epMatch || ssMatch) {
    return bangumiDetail(
      ctx,
      ssMatch ? Number(ssMatch[1]) : undefined,
      epMatch ? Number(epMatch[1]) : undefined,
    );
  }

  // 合集 / 收藏夹
  const collectionMatch = text.match(/\/channel\/collectiondetail\?.*?sid=(\d+)/);
  if (collectionMatch) {
    const sid = Number(collectionMatch[1]);
    const midMatch = text.match(/space\.bilibili\.com\/(\d+)/);
    const mid = midMatch ? Number(midMatch[1]) : 0;
    if (!mid) throw new HttpError('合集链接里缺少 UP 主 mid', 400, 'bad_source');
    return seasonArchives(ctx, sid, mid);
  }
  const mediaMatch = text.match(/\/medialist\/detail\/ml(\d+)/);
  if (mediaMatch) {
    return favItems(ctx, Number(mediaMatch[1]));
  }
  const favMatch = text.match(/\/favlist\?.*?fid=(\d+)/);
  if (favMatch) {
    const fid = Number(favMatch[1]);
    // 收藏夹链接里的 fid 是短 id，resource/list 需要的是 media_id；
    // 链接带 UP 主 mid 时先按 fid 找到对应收藏夹，再取它的 id（media_id）。
    const favMidMatch = text.match(/space\.bilibili\.com\/(\d+)/);
    const favMid = favMidMatch ? Number(favMidMatch[1]) : 0;
    if (favMid) {
      try {
        const folders = await fetchFavFoldersRaw(ctx, favMid);
        const hit = folders.find((row) => Number(row.fid) === fid);
        if (hit && hit.id) return favItems(ctx, Number(hit.id));
      } catch {
        // 查不到收藏夹列表时退回把 fid 当 media_id 的旧行为
      }
    }
    return favItems(ctx, fid);
  }

  const bvMatch = text.match(/(BV[0-9A-Za-z]{10})/);
  const avMatch = text.match(/av(\d+)/i);
  const aidQueryMatch = text.match(/[?&]aid=(\d+)/i);
  const pageMatch = text.match(/[?&]p=(\d+)/);
  const page = pageMatch ? Number(pageMatch[1]) : 1;
  if (bvMatch) return videoDetail(ctx, bvMatch[1], 0, page);
  if (avMatch) return videoDetail(ctx, '', Number(avMatch[1]), page);
  if (aidQueryMatch) return videoDetail(ctx, '', Number(aidQueryMatch[1]), page);
  if (/^\d+$/.test(text)) return videoDetail(ctx, '', Number(text), page);
  throw new HttpError('无法识别的链接或编号', 400, 'bad_source');
}

/**
 * TV 通道（去水印解析）的入口校验：只返回 DASH、只支持普通投稿。
 * TV 端不认 Cookie，这里也不取 buvid（避免一次多余的 spi 请求）。
 */
async function biliTvPlayinfo(env: Env, params: BiliPlayinfoParams): Promise<Record<string, any>> {
  if (params.kind === 'bangumi') throw new HttpError('去水印解析暂不支持番剧', 400, 'bad_request');
  if (params.format === 'mp4') throw new HttpError('去水印解析只返回 DASH', 400, 'bad_request');
  const cid = parsePositiveInt(params.cid, 'cid');
  parsePositiveInt(params.aid, 'aid');
  const ctx: BiliCtx = { cookie: '', loggedIn: false, env };
  return playinfoInternal(ctx, { ...params, cid, channel: 'tv' });
}

/** 清晰度与播放地址：format=mp4 走 durl（fnval=1），否则 DASH（fnval=4048）；channel=tv 走 TV 端。 */
export async function biliPlayinfo(env: Env, cookie: string, params: BiliPlayinfoParams): Promise<any> {
  void env;
  void params.title; // 文件名由路由层清洗后用于签发代理链接
  if (params.channel === 'tv') return biliTvPlayinfo(env, params);
  const cid = parsePositiveInt(params.cid, 'cid');
  if (params.kind === 'bangumi') parsePositiveInt(params.ep_id, 'ep_id');
  else if (!str(params.bvid)) throw new HttpError('缺少 bvid', 400, 'bad_request');
  const ctx = await makeCtx(env, cookie);
  return playinfoInternal(ctx, { ...params, cid });
}

/** 搜索：video→video，bangumi→media_bangumi，pgc→media_ft，user→bili_user。 */
export async function biliSearch(env: Env, cookie: string, params: BiliSearchParams): Promise<any> {
  void env;
  if (!str(params.keyword).trim()) throw new HttpError('请输入搜索关键词', 400, 'bad_request');
  const ctx = await makeCtx(env, cookie);
  return searchInternal(ctx, params);
}

/** 合集 / 系列 / 收藏夹 / 收藏夹列表 / UP 投稿 / 番剧。 */
export async function biliCollection(env: Env, cookie: string, query: Record<string, string | number | undefined>): Promise<any> {
  void env;
  const kind = str(query.kind) || 'season';
  const ctx = await makeCtx(env, cookie);

  if (kind === 'season') {
    if (!query.season_id || !query.mid) throw new HttpError('合集需要 season_id 和 mid', 400, 'bad_request');
    const seasonId = parsePositiveInt(query.season_id, 'season_id');
    const mid = parsePositiveInt(query.mid, 'mid');
    const page = Math.max(1, Math.trunc(toNumber(query.page, 1)) || 1);
    const pageSize = Math.min(100, Math.max(1, Math.trunc(toNumber(query.page_size, 30)) || 30));
    return seasonArchives(ctx, seasonId, mid, page, pageSize);
  }
  if (kind === 'series') {
    if (!query.series_id || !query.mid) throw new HttpError('系列需要 series_id 和 mid', 400, 'bad_request');
    return seriesArchives(ctx, parsePositiveInt(query.series_id, 'series_id'), parsePositiveInt(query.mid, 'mid'));
  }
  if (kind === 'fav') {
    if (!query.media_id) throw new HttpError('收藏夹需要 media_id', 400, 'bad_request');
    const page = Math.max(1, Math.trunc(toNumber(query.page, 1)) || 1);
    return favItems(ctx, parsePositiveInt(query.media_id, 'media_id'), page);
  }
  if (kind === 'fav_folders') {
    let mid = query.mid ? parsePositiveInt(query.mid, 'mid') : 0;
    if (!mid) {
      const cookies = parseCookieString(cookie);
      const dede = toNumber(cookies.DedeUserID, 0);
      if (dede > 0) mid = dede;
    }
    if (!mid) {
      const nav = await navInternal(ctx);
      if (nav.isLogin && nav.mid) mid = toNumber(nav.mid, 0);
    }
    if (!mid) throw new HttpError('需要 mid 或先登录账号', 400, 'bad_request');
    const folders = await favFolders(ctx, mid);
    return { folders, mid };
  }
  if (kind === 'space') {
    if (!query.mid) throw new HttpError('需要 UP 主 mid', 400, 'bad_request');
    const mid = parsePositiveInt(query.mid, 'mid');
    const page = Math.max(1, Math.trunc(toNumber(query.page, 1)) || 1);
    const keyword = str(query.keyword);
    return spaceVideos(ctx, mid, page, keyword);
  }
  if (kind === 'bangumi') {
    const seasonId = query.season_id ? parsePositiveInt(query.season_id, 'season_id') : undefined;
    const epId = query.ep_id ? parsePositiveInt(query.ep_id, 'ep_id') : undefined;
    if (!seasonId && !epId) throw new HttpError('番剧需要 season_id 或 ep_id', 400, 'bad_request');
    return bangumiDetail(ctx, seasonId, epId);
  }
  throw new HttpError('未知合集类型', 400, 'bad_request');
}

/** 字幕列表（AI 字幕需要登录；游客可拿到已上传字幕）。 */
export async function biliSubtitles(env: Env, cookie: string, params: BiliSubtitleParams): Promise<any> {
  void env;
  const aid = parsePositiveInt(params.aid, 'aid');
  const cid = parsePositiveInt(params.cid, 'cid');
  const ctx = await makeCtx(env, cookie);
  const payload = await fetchWbiJson(ctx, API_PLAYER_V2, { aid, cid });
  const data = asRecord(payload.data);
  const subtitle = asRecord(data.subtitle);
  const items = asArray(subtitle.subtitles).map((raw) => {
    const row = asRecord(raw);
    return {
      id: row.id ?? null,
      lan: row.lan ?? '',
      lanDoc: row.lan_doc ?? '',
      type: row.type ?? null,
      aiStatus: row.ai_status ?? null,
      url: httpsUrl(row.subtitle_url),
    };
  });
  return {
    needLogin: Boolean(data.need_login_subtitle),
    loggedIn: ctx.loggedIn,
    items,
  };
}

/** 弹幕 XML。少数情况下是裸 deflate 流，尝试解压后再按文本返回。 */
export async function biliDanmaku(env: Env, cid: number): Promise<string> {
  void env;
  const id = parsePositiveInt(cid, 'cid');
  const res = await biliRawResponse(
    env,
    DANMAKU_URL + '/' + str(id) + '.xml',
    makeHeaders('', { accept: 'application/xml,text/xml,*/*' }),
    { timeoutMs: 20000 },
  );
  const buffer = new Uint8Array(await res.arrayBuffer());
  let text = new TextDecoder().decode(buffer);
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('<?xml') && !trimmed.startsWith('<i')) {
    for (const format of ['deflate', 'deflate-raw'] as const) {
      try {
        const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream(format));
        const decoded = await new Response(stream).text();
        if (decoded.trimStart().startsWith('<?xml') || decoded.trimStart().startsWith('<i')) {
          text = decoded;
          break;
        }
      } catch {
        // 尝试下一种解压方式，失败则保留原文本
      }
    }
  }
  return text;
}

/** 账号资料：ok 表示登录态有效；游客/无效 Cookie 返回 ok:false + message。 */
export async function biliNav(env: Env, cookie: string): Promise<BiliNavResult> {
  void env;
  const ctx = await makeCtx(env, cookie);
  return navInternal(ctx);
}

/** 申请登录二维码，并把生成响应里的 Set-Cookie 一起存进 KV（供轮询复用）。 */
export async function createBiliQr(env: Env): Promise<BiliQrCreateResult> {
  const url = appendQuery(API_QR_GENERATE, buildQuery({ source: QR_SOURCE }));
  const res = await biliRawResponse(env, url, makeHeaders(''), { timeoutMs: 20000 });
  const payload = await readJsonPayload(res);
  if (toNumber(payload.code, 0) !== 0) {
    throw new BiliUpstreamError(toNumber(payload.code, -1), cleanText(payload.message) || '二维码生成失败');
  }
  const data = asRecord(payload.data);
  const key = str(data.qrcode_key);
  const loginUrl = str(data.url);
  if (!key || !loginUrl) throw new HttpError('登录接口没有返回二维码', 502, 'bilibili_error');

  const cookies: Record<string, string> = {};
  applySetCookies(cookies, res.headers);
  const session: QrSession = { cookies, createdAt: Date.now() };
  await env.KV.put(qrKeyOf(key), JSON.stringify(session), { expirationTtl: QR_TTL_SECONDS });

  return { key, url: loginUrl, qrSvg: renderQrSvg(loginUrl) };
}

/** 轮询扫码状态；成功后返回拼接好的 Cookie 与账号资料，并删除 KV 会话。 */
export async function pollBiliQr(env: Env, key: string): Promise<BiliQrPollResult> {
  const cleanKey = str(key);
  if (!cleanKey) return { state: 'expired', message: '二维码不存在或已过期，请重新生成' };
  const raw = await env.KV.get(qrKeyOf(cleanKey));
  const stored = readQrSession(raw);
  if (!stored) return { state: 'expired', message: '二维码不存在或已过期，请重新生成' };
  if (stored.createdAt && Date.now() - stored.createdAt > QR_TTL_MS) {
    return { state: 'expired', message: '二维码已过期，请重新生成' };
  }

  const cookies: Record<string, string> = { ...stored.cookies };
  const url = appendQuery(API_QR_POLL, buildQuery({ qrcode_key: cleanKey, source: QR_SOURCE }));
  let res: Response;
  let payload: Record<string, any>;
  try {
    res = await biliRawResponse(env, url, makeHeaders(cookieString(cookies)), { timeoutMs: 20000 });
    payload = await readJsonPayload(res);
  } catch (error) {
    return { state: 'error', message: '轮询失败：' + errorMessage(error).slice(0, 80) };
  }

  // 关键：code=0 的那次响应的 Set-Cookie 必须合并进同一会话（二维码是一次性消费的）。
  applySetCookies(cookies, res.headers);
  const data = asRecord(payload.data);
  const code = data.code;
  const codeNum = code === undefined || code === null ? Number.NaN : Number(code);

  if (codeNum === 0) {
    if (!cookies.SESSDATA) {
      return { state: 'error', message: '登录成功但没有拿到 SESSDATA' };
    }
    if (!cookies.buvid3) {
      const { b3, b4 } = await getBuvid(env);
      if (b3) cookies.buvid3 = b3;
      if (b4 && !cookies.buvid4) cookies.buvid4 = b4;
    }
    const fullCookie = cookieString(cookies);
    const nav = await biliNav(env, fullCookie);
    if (!nav.ok || !nav.isLogin) {
      return { state: 'error', message: '登录成功但没有拿到账号资料' };
    }
    const result: BiliQrPollResult = {
      state: 'success',
      message: '登录成功',
      cookie: fullCookie,
      profile: {
        mid: nav.mid,
        name: nav.name,
        vipStatus: nav.vipStatus,
        vipLabel: nav.vipLabel,
        level: nav.level,
      },
    };
    await env.KV.delete(qrKeyOf(cleanKey)).catch(() => undefined);
    return result;
  }
  if (codeNum === 86090) return { state: 'scanned', message: '已扫码，请在手机上确认' };
  if (codeNum === 86101) return { state: 'waiting', message: '等待扫码' };
  if (codeNum === 86038) return { state: 'expired', message: '二维码已过期，请重新生成' };
  const message = cleanText(data.message) || cleanText(payload.message) || (Number.isFinite(codeNum) ? `未知状态 ${codeNum}` : '二维码轮询失败');
  return { state: 'error', message };
}

// ===== TV 账号：扫码双登（一次扫码同时拿 TV access_key 与网页 Cookie） ===== //

interface TvQrSession {
  device: Record<string, string>;
  createdAt: number;
}

/** KV bilitv:session 里存的东西；accessKey 只在本文件内部使用，绝不进 HTTP 响应。 */
interface TvSessionRecord {
  accessKey: string;
  refreshToken: string;
  expiresAt: number | null;
  mid: number;
  uname: string;
  vipType: number;
  vipLabel: string;
  verified: boolean;
  savedAt: number;
}

export interface BiliTvQrCreateResult {
  key: string;
  url: string;
  qrSvg: string;
  expiresIn: number;
}

export interface BiliTvProfile {
  mid?: number;
  name?: string;
  vipStatus?: number;
  vipLabel?: string;
  level?: number;
}

export interface BiliTvSummary {
  mid?: number;
  uname?: string;
  vipType?: number;
  vipLabel?: string;
  expiresAt?: number | null;
  verified?: boolean;
}

export interface BiliTvQrPollResult {
  state: 'waiting' | 'scanned' | 'expired' | 'success' | 'error';
  message: string;
  /** 网页登录态 Cookie（含 buvid3/buvid4）；**由调用方 upsertAccount**，本文件不落账号。 */
  cookie?: string;
  profile?: BiliTvProfile;
  tv?: BiliTvSummary;
}

export interface BiliTvStatusResult {
  loggedIn: boolean;
  mid?: number;
  uname?: string;
  vipLabel?: string;
  expiresAt?: number | null;
  verified?: boolean;
}

function tvQrKeyOf(key: string): string {
  return TV_QR_KV_PREFIX + key;
}

function readTvQrSession(raw: string | null): TvQrSession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TvQrSession>;
    if (!parsed || typeof parsed !== 'object') return null;
    const device: Record<string, string> = {};
    for (const [name, value] of Object.entries(asRecord(parsed.device))) {
      if (name && value !== undefined && value !== null) device[name] = String(value);
    }
    return { device, createdAt: toNumber(parsed.createdAt, Date.now()) };
  } catch {
    return null;
  }
}

function readTvSession(raw: string | null): TvSessionRecord | null {
  if (!raw) return null;
  try {
    const parsed = asRecord(JSON.parse(raw));
    const accessKey = str(parsed.accessKey);
    if (!accessKey) return null;
    const expiresRaw = parsed.expiresAt;
    const expiresAt = expiresRaw === null || expiresRaw === undefined ? null : (toNumber(expiresRaw, 0) || null);
    return {
      accessKey,
      refreshToken: str(parsed.refreshToken),
      expiresAt,
      mid: toNumber(parsed.mid, 0),
      uname: str(parsed.uname),
      vipType: toNumber(parsed.vipType, 0),
      vipLabel: str(parsed.vipLabel),
      verified: Boolean(parsed.verified),
      savedAt: toNumber(parsed.savedAt, 0),
    };
  } catch {
    return null;
  }
}

/** 留 60s 余量，避免边界上拿到刚过期的 access_key。 */
function tvSessionExpired(session: TvSessionRecord): boolean {
  return Boolean(session.expiresAt && session.expiresAt - 60_000 < Date.now());
}

/** 当前生效的 TV access_key：KV 账号会话（未过期）→ env → 游客 key。 */
async function currentTvAccessKey(env: Env): Promise<string> {
  const cfg = tvConfig(env);
  try {
    const session = readTvSession(await env.KV.get(TV_SESSION_KV_KEY));
    if (session && !tvSessionExpired(session)) return session.accessKey;
  } catch {
    // KV 不可用时回落到 env / 游客 key
  }
  return cfg.accessKey;
}

/** TV 扫码登录接口头：form 类型 + buvid/app-key/env + UA_TV（同样不发 Referer）。 */
function tvPassportHeaders(cfg: TvConfig): Headers {
  const headers = new Headers();
  headers.set('content-type', 'application/x-www-form-urlencoded; charset=utf-8');
  headers.set('user-agent', UA_TV);
  headers.set('buvid', cfg.buvid);
  headers.set('app-key', 'android_tv_yst');
  headers.set('env', 'prod');
  headers.set('accept', 'application/json, text/plain, */*');
  headers.set('accept-language', 'zh-CN,zh;q=0.9');
  return headers;
}

/** POST 一个 TV 扫码接口（form 已签名），复用 biliRawResponse 的重试/412→风控逻辑。 */
async function tvPassportPost(env: Env, url: string, form: string, cfg: TvConfig): Promise<Record<string, any>> {
  const res = await biliRawResponse(env, url, tvPassportHeaders(cfg), {
    method: 'POST',
    body: form,
    timeoutMs: 20000,
  });
  return readJsonPayload(res);
}

/** 申请 TV 登录二维码：POST ${TV_PASSPORT_HOST}/x/passport-tv-login/qrcode/auth_code。 */
export async function createBiliTvQr(env: Env): Promise<BiliTvQrCreateResult> {
  const cfg = tvConfig(env);
  // 每次登录流程换一套设备指纹（fingerprint / login_session_id），poll 必须复用同一套，所以存 KV。
  const device = tvQrDeviceParams(cfg);
  const payload = await tvPassportPost(
    env,
    `${TV_PASSPORT_HOST}/x/passport-tv-login/qrcode/auth_code`,
    tvSignedQuery(device, cfg.appsec),
    cfg,
  );
  const code = toNumber(payload.code, -1);
  if (code !== 0) {
    throw new BiliUpstreamError(code, cleanText(payload.message) || 'TV 二维码生成失败');
  }
  const data = asRecord(payload.data);
  const key = str(data.auth_code);
  const loginUrl = str(data.url);
  if (!key || !loginUrl) throw new HttpError('TV 登录接口没有返回二维码', 502, 'bilibili_error');
  const session: TvQrSession = { device, createdAt: Date.now() };
  await env.KV.put(tvQrKeyOf(key), JSON.stringify(session), { expirationTtl: TV_QR_TTL_SECONDS });
  return { key, url: loginUrl, qrSvg: renderQrSvg(loginUrl), expiresIn: 180 };
}

/**
 * 轮询 TV 扫码状态（业务码 0/86039/86090/86038）。
 * 成功时写 KV `bilitv:session`，并用响应里的 cookie_info 拼出网页 Cookie + 调 biliNav 取资料；
 * **本函数不写账号库**：cookie/profile 交给 admin 路由去 upsertAccount。
 */
export async function pollBiliTvQr(env: Env, key: string): Promise<BiliTvQrPollResult> {
  const cleanKey = str(key);
  if (!cleanKey) return { state: 'expired', message: '二维码不存在或已过期，请重新生成' };
  const stored = readTvQrSession(await env.KV.get(tvQrKeyOf(cleanKey)));
  if (!stored) return { state: 'expired', message: '二维码不存在或已过期，请重新生成' };
  if (stored.createdAt && Date.now() - stored.createdAt > TV_QR_TTL_MS) {
    return { state: 'expired', message: '二维码已过期，请重新生成' };
  }
  const cfg = tvConfig(env);
  let payload: Record<string, any>;
  try {
    payload = await tvPassportPost(
      env,
      `${TV_PASSPORT_HOST}/x/passport-tv-login/qrcode/poll`,
      tvSignedQuery({ ...stored.device, auth_code: cleanKey }, cfg.appsec),
      cfg,
    );
  } catch (error) {
    return { state: 'error', message: '轮询失败：' + errorMessage(error).slice(0, 80) };
  }
  const code = toNumber(payload.code, -1);
  if (code === 86039) return { state: 'waiting', message: '等待扫码' };
  if (code === 86090) return { state: 'scanned', message: '已扫码，请在手机上确认' };
  if (code === 86038) return { state: 'expired', message: '二维码已过期，请重新生成' };
  if (code !== 0) {
    return { state: 'error', message: cleanText(payload.message) || `TV 二维码轮询失败（${code}）` };
  }

  // 成功体里没有顶层 access_key：按 access_key → access_token → token_info.* 依次取。
  const data = asRecord(payload.data);
  const tokenInfo = asRecord(data.token_info);
  const accessKey = str(data.access_key ?? data.access_token ?? tokenInfo.access_key ?? tokenInfo.access_token);
  if (!accessKey) return { state: 'error', message: '登录成功但未找到 access_key' };
  const expiresIn = toNumber(data.expires_in ?? tokenInfo.expires_in, 0);
  const expiresAt = expiresIn > 0 ? Date.now() + expiresIn * 1000 : null;
  const refreshToken = str(data.refresh_token ?? tokenInfo.refresh_token);
  const midFromTv = toNumber(data.mid ?? tokenInfo.mid, 0);

  // 双登：同一份响应里的 cookie_info 就是网页登录态（4K / 番剧等 web 通道要用）。
  const cookieSource = asArray(asRecord(data.cookie_info).cookies).length
    ? asArray(asRecord(data.cookie_info).cookies)
    : asArray(asRecord(tokenInfo.cookie_info).cookies);
  const cookieMap: Record<string, string> = {};
  for (const raw of cookieSource) {
    const row = asRecord(raw);
    const name = str(row.name);
    if (name) cookieMap[name] = str(row.value);
  }

  let fullCookie = '';
  let profile: BiliTvProfile | undefined;
  if (cookieMap.SESSDATA) {
    if (!cookieMap.buvid3) {
      const { b3, b4 } = await getBuvid(env);
      if (b3) cookieMap.buvid3 = b3;
      if (b4 && !cookieMap.buvid4) cookieMap.buvid4 = b4;
    }
    fullCookie = cookieString(cookieMap);
    const nav = await biliNav(env, fullCookie);
    if (nav.ok && nav.isLogin) {
      profile = {
        mid: toNumber(nav.mid, 0),
        name: nav.name,
        vipStatus: nav.vipStatus,
        vipLabel: nav.vipLabel,
        level: nav.level,
      };
    }
  }

  const session: TvSessionRecord = {
    accessKey,
    refreshToken,
    expiresAt,
    mid: profile?.mid || midFromTv,
    uname: profile?.name || '',
    vipType: profile?.vipStatus ?? 0,
    vipLabel: profile?.vipLabel || '',
    verified: Boolean(profile),
    savedAt: Date.now(),
  };
  // TTL ≈ expires_in，最少 1 天（expires_in 缺失或异常时不至于立刻过期）。
  const ttl = Math.max(TV_SESSION_MIN_TTL_SECONDS, Math.floor(expiresIn) || 0);
  await env.KV.put(TV_SESSION_KV_KEY, JSON.stringify(session), { expirationTtl: ttl });
  await env.KV.delete(tvQrKeyOf(cleanKey)).catch(() => undefined);

  const tv: BiliTvSummary = {
    mid: session.mid,
    uname: session.uname,
    vipType: session.vipType,
    vipLabel: session.vipLabel,
    expiresAt: session.expiresAt,
    verified: session.verified,
  };
  if (!fullCookie) {
    return { state: 'success', message: 'TV 登录成功（未拿到网页 Cookie，仅 access_key 可用）', tv };
  }
  return {
    state: 'success',
    message: profile ? '登录成功（TV + 网页双登）' : 'TV 登录成功',
    cookie: fullCookie,
    ...(profile ? { profile } : {}),
    tv,
  };
}

/** TV 账号摘要：只给 loggedIn/mid/uname/vipLabel/expiresAt/verified，**绝不回显 accessKey**。 */
export async function biliTvStatus(env: Env): Promise<BiliTvStatusResult> {
  let session: TvSessionRecord | null = null;
  try {
    session = readTvSession(await env.KV.get(TV_SESSION_KV_KEY));
  } catch {
    return { loggedIn: false };
  }
  if (!session) return { loggedIn: false };
  const expired = tvSessionExpired(session);
  return {
    loggedIn: !expired,
    mid: session.mid,
    uname: session.uname,
    vipLabel: session.vipLabel,
    expiresAt: session.expiresAt,
    verified: session.verified && !expired,
  };
}

/** 退出 TV 登录：删掉 KV 里的 access_key 会话（网页 Cookie 账号不在这里管）。 */
export async function clearBiliTvSession(env: Env): Promise<void> {
  await env.KV.delete(TV_SESSION_KV_KEY).catch(() => undefined);
}
