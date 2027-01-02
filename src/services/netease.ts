import type { Env } from '../env';
import { HttpError, sleep, str } from '../lib/http';
import { aesEcbEncrypt, md5Bytes, md5Hex, randomToken, sha256Hex, toHex } from '../lib/crypto';
import { cookieString, parseCookieString } from '../lib/cookie';
import { getSetCookies, readJsonResponse, UA_PC } from '../lib/upstream';
import { apiFetch } from '../lib/api-relay';

/** 网易云单曲（统一归一化结构，前端与管理后台共用）。 */
export interface NeteaseSong {
  id: number;
  name: string;
  artists: string;
  album: string;
  picUrl: string;
  duration: number;
  /** 网易云声音节目（电台）的主音频；id 为播放用的 mainSong id。 */
  programId?: number;
  source?: 'program';
}

export interface NeteasePlaylistDetail {
  id: number;
  name: string;
  cover: string;
  creator: string;
  trackCount: number;
  description: string;
  tracks: NeteaseSong[];
}

export interface NeteaseAlbumDetail {
  id: number;
  name: string;
  cover: string;
  artist: string;
  publishTime: number;
  description: string;
  songs: NeteaseSong[];
}

export type NeteaseSearchType = 'all' | 'song' | 'album' | 'playlist';

export interface NeteaseAlbumSummary {
  id: number;
  name: string;
  cover: string;
  artist: string;
  songCount: number;
  publishTime: number;
  company: string;
}

export interface NeteasePlaylistSummary {
  id: number;
  name: string;
  cover: string;
  creator: string;
  trackCount: number;
  playCount: number;
}

export interface NeteaseUrlItem {
  id: number;
  url: string;
  size: number;
  br: number;
  type: string;
  level: string;
  md5?: string;
}

export interface NeteaseLyricResult {
  lrc: string;
  tlyric: string;
}

export interface NeteaseProfileResult {
  uid?: number | string;
  name?: string;
  vipType?: number;
  vipLabel?: string;
}

export interface NeteaseVerifyResult {
  ok: boolean;
  message: string;
  level?: string;
  bitrate?: number;
  size?: number;
  fileType?: string;
}

export interface NeteaseQrCreateResult {
  key: string;
  url: string;
}

export type NeteaseQrState = 'waiting' | 'scanned' | 'success' | 'expired' | 'error';

export interface NeteaseQrPollResult {
  state: NeteaseQrState;
  message: string;
  cookie?: string;
}

export type NeteaseSourceKind = 'song' | 'playlist' | 'album' | 'program';

// ===== 协议常量 ===== //
const EAPI_ORIGIN = 'https://interface3.music.163.com';
const EAPI_AES_KEY = 'e82ckenh8dichen8';
const EAPI_SEPARATOR = '-36cd479b6b5-';
const NETEASE_REFERER = 'https://music.163.com/';
// 网易云风控码：-460 网络环境存在风险、-352 风控拦截、-509 限流、405 出口风控拒绝（v6 P0 新增）。
// 都是瞬时的，退避后重试通常能恢复。
const NETEASE_RISK_CODES = new Set([-460, -352, -509, 405]);
// 退避阶梯：1.5s（v6 P0 从 400/900 提高）；最多重试 1 次 → 数组长度固定为 1，只用到 1500ms。
// （第二档 3000ms 仅作为口径留档：真要继续加档时补进数组即可。）
const NETEASE_RISK_RETRY_DELAYS = [1500];
// 上游有时直接回 HTTP 405（而不是 200 + {code:405}）：同样按风控处理，读 JSON 后走同一套退避。
const NETEASE_RISK_HTTP_STATUS = 405;
// 同出口自限速：同一 Worker isolate 内任意两次网易云上游请求至少间隔 1200ms。
const NETEASE_MIN_REQUEST_GAP_MS = 1200;
// KV 短缓存（P0，压风控）：搜索 90s / 播放地址 90s / 歌词 3 天。
const CACHE_PREFIX = 'cache:ne:';
const SEARCH_CACHE_TTL_SEC = 90;
const URL_CACHE_TTL_SEC = 90;
const LYRIC_CACHE_TTL_SEC = 3 * 24 * 60 * 60;
const SEARCH_API = 'https://music.163.com/api/cloudsearch/pc';
const PLAYLIST_API = 'https://music.163.com/api/v6/playlist/detail';
const SONG_DETAIL_API = 'https://interface3.music.163.com/api/v3/song/detail';
const ALBUM_API = 'https://music.163.com/api/v1/album/';
const PROGRAM_DETAIL_API = 'https://music.163.com/api/dj/program/detail';
const LYRIC_API = 'https://interface3.music.163.com/api/song/lyric';
const PROFILE_API = 'https://music.163.com/api/nuser/account/get';
const EAPI_SONG_URL = '/eapi/song/enhance/player/url/v1';
const EAPI_QR_UNIKEY = '/eapi/login/qrcode/unikey';
const EAPI_QR_LOGIN = '/eapi/login/qrcode/client/login';
// 验证 Cookie 的测试曲目：买辣椒也用券《起风了》（不要用无版权的周杰伦曲目）。
const VERIFY_SONG_ID = 1330348068;
const VERIFY_LEVEL = 'lossless';
const SONG_DETAIL_BATCH = 100;
const URL_BATCH = 100;

// 设备指纹：模块级随机固定值，同一 Worker isolate 内保持不变，模拟真实 PC 客户端。
// 旧的 deviceId:'pyncm!' 是第三方库特征，已被网易云风控重点识别，这里彻底去掉。
// 注意：Workers 不允许在模块顶层生成随机数（deploy 校验 10021），因此**惰性初始化**（首次使用时生成）。
const DEVICE_OS = 'pc';
const DEVICE_APPVER = '8.9.70';
const DEVICE_OSVER = '10.0.19045';
const DEVICE_CHANNEL = 'netease';
const DEVICE_WEVNSM = '1.0.0';

interface NeteaseDeviceProfile {
  deviceId: string;
  nmtid: string;
  ntesNuid: string;
  ntesNnid: string;
  wnmcid: string;
}

let deviceProfileCache: NeteaseDeviceProfile | null = null;

function deviceProfile(): NeteaseDeviceProfile {
  if (!deviceProfileCache) {
    const nuid = randomToken(16); // 32 位 hex
    deviceProfileCache = {
      deviceId: randomToken(8), // 16 位 hex
      nmtid: randomToken(16), // 32 位 hex
      ntesNuid: nuid,
      // _ntes_nnid 的兼容写法：nuid + 毫秒时间戳（逗号分隔）。
      ntesNnid: `${nuid},${Date.now()}`,
      wnmcid: randomToken(8), // 16 位 hex 会话 id
    };
  }
  return deviceProfileCache;
}

/** 请求默认附带的客户端 Cookie 字段（账号 Cookie 缺失时补齐；账号自带的值优先）。 */
function deviceCookie(): Record<string, string> {
  const d = deviceProfile();
  return {
    os: DEVICE_OS,
    appver: DEVICE_APPVER,
    osver: DEVICE_OSVER,
    deviceId: d.deviceId,
    NMTID: d.nmtid,
    _ntes_nuid: d.ntesNuid,
    _ntes_nnid: d.ntesNnid,
    WNMCID: d.wnmcid,
    WEVNSM: DEVICE_WEVNSM,
    channel: DEVICE_CHANNEL,
  };
}
const TEXT_ENCODER = new TextEncoder();

// ===== 通用工具 ===== //
function badSource(): HttpError {
  return new HttpError('无法识别的网易云链接或 ID', 400, 'bad_source');
}

function uuidLikeRequestId(): string {
  return String(20000000 + Math.floor(Math.random() * 10000000));
}

/** eapi 请求里的 header 字段（字符串形式的 JSON）。 */
function eapiHeader(): string {
  // appver / osver / deviceId 必须与 deviceCookie() 完全一致，否则 eapi 指纹与 Cookie 对不上。
  return JSON.stringify({
    os: DEVICE_OS,
    appver: DEVICE_APPVER,
    osver: DEVICE_OSVER,
    deviceId: deviceProfile().deviceId,
    requestId: uuidLikeRequestId(),
  });
}

/** 账号 Cookie 与默认客户端字段合并后的请求 Cookie（只在出站请求里使用，绝不回传）。 */
function buildRequestCookie(rawCookie: string): string {
  const merged: Record<string, string> = { ...deviceCookie(), ...parseCookieString(rawCookie || '') };
  return cookieString(merged);
}

function baseHeaders(cookie: string, form = false): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': UA_PC,
    Referer: NETEASE_REFERER,
    Cookie: buildRequestCookie(cookie),
  };
  if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  return headers;
}

function upstreamError(label: string, data: unknown): HttpError {
  const record = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const message = str(record.message ?? record.msg) || '未知错误';
  const code = record.code;
  const suffix = code !== undefined && code !== null ? `（code ${String(code)}）` : '';
  return new HttpError(`${label}失败：${message}${suffix}`, 502, 'netease_error');
}

/** 校验网易云接口 code；404 且给了 notFoundMessage 时返回 404（资源不存在）。 */
function ensureApiOk(label: string, data: unknown, notFoundMessage?: string): void {
  const code = Number((data as { code?: unknown } | null)?.code);
  if (code === 200) return;
  if (code === 404 && notFoundMessage) throw new HttpError(notFoundMessage, 404, 'not_found');
  throw upstreamError(label, data);
}

/** 上游返回的是否为风控码（-460 等）：这类失败是瞬时的，可以退避重试。 */
function isRiskLimited(data: unknown): boolean {
  const code = Number((data as { code?: unknown } | null)?.code);
  return NETEASE_RISK_CODES.has(code);
}

// ===== 上游出口：出口自限速 + api-relay 接链 ===== //

let neteaseNextSlotAt = 0;

/**
 * 排队领一个出口名额（P0 同出口自限速）：模块级保证任意两次网易云上游请求间隔 ≥1200ms。
 * 命中 KV 短缓存时不发上游请求，也就不会走到这里；批量场景（歌单曲目 / 多首歌词）会按 1.2s 的节奏串行放行。
 */
async function waitUpstreamSlot(): Promise<void> {
  const now = Date.now();
  const slot = Math.max(now, neteaseNextSlotAt);
  neteaseNextSlotAt = slot + NETEASE_MIN_REQUEST_GAP_MS;
  // setTimeout 可能提前 1ms 触发，这里循环兜底，确保真正发请求时已过满 1200ms。
  for (;;) {
    const wait = slot - Date.now();
    if (wait <= 0) break;
    await sleep(wait);
  }
}

/**
 * 网易云上游统一出口（v6 接链）：apiFetch(env,'netease',url,init,timeoutMs)。
 * 平台节点链为空或目标不在 relay 白名单时 apiFetch 自动直连，这里无需再判断有没有配中转节点。
 */
async function neteaseFetch(env: Env, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  await waitUpstreamSlot();
  return apiFetch(env, 'netease', url, init, timeoutMs);
}

// ===== KV 短缓存（P0：搜索 90s / 播放地址 90s / 歌词 3 天） ===== //

async function kvGetJson<T>(env: Env, key: string): Promise<T | null> {
  if (!env || !env.KV || typeof env.KV.get !== 'function') return null;
  try {
    const raw = await env.KV.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function kvPutJson(env: Env, key: string, value: unknown, ttlSec: number): Promise<void> {
  if (!env || !env.KV || typeof env.KV.put !== 'function') return;
  try {
    await env.KV.put(key, JSON.stringify(value), { expirationTtl: ttlSec });
  } catch {
    // 缓存写失败不影响主流程
  }
}

/** 登录态指纹：换账号 / 换 Cookie 后缓存自动失效，同时不把 Cookie 原文写进 KV key。 */
async function loginTag(cookie: string): Promise<string> {
  return (await sha256Hex(cookie || '')).slice(0, 12);
}

/** KV key 里的文本片段：去控制字符并截断（KV key 上限 512 字节）。 */
function keyPart(text: string, max = 80): string {
  return (text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

async function requestJson<T = any>(env: Env, label: string, url: string, init: RequestInit, timeoutMs = 20000): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const data = await requestJsonOnce<T>(env, label, url, init, timeoutMs);
    if (isRiskLimited(data) && attempt < NETEASE_RISK_RETRY_DELAYS.length) {
      await sleep(NETEASE_RISK_RETRY_DELAYS[attempt]);
      continue;
    }
    return data;
  }
}

async function requestJsonOnce<T = any>(env: Env, label: string, url: string, init: RequestInit, timeoutMs = 20000): Promise<T> {
  let response: Response;
  try {
    response = await neteaseFetch(env, url, init, timeoutMs);
  } catch {
    throw new HttpError(`${label}失败：请求网易云超时或网络异常`, 502, 'netease_error');
  }
  if (!response.ok) {
    // HTTP 405 也是风控拒绝：把 JSON 体读出来交给上层退避重试（错误文案与状态码语义保持不变）。
    if (response.status === NETEASE_RISK_HTTP_STATUS) {
      try {
        const risky = await readJsonResponse<T>(response);
        if (isRiskLimited(risky)) return risky;
      } catch {
        // 不是 JSON 就退回普通 HTTP 错误
      }
    }
    try {
      await response.body?.cancel();
    } catch {
      // 释放响应体失败不影响错误返回
    }
    throw new HttpError(`${label}失败：网易云返回 HTTP ${response.status}`, 502, 'netease_error');
  }
  try {
    return await readJsonResponse<T>(response);
  } catch {
    throw new HttpError(`${label}失败：网易云返回了无法解析的数据`, 502, 'netease_error');
  }
}

/** 普通表单 POST（搜索 / 歌单 / 歌曲详情 / 歌词）。 */
async function plainPost(env: Env, label: string, url: string, form: Record<string, string>, cookie: string): Promise<any> {
  return requestJson(env, label, url, {
    method: 'POST',
    headers: baseHeaders(cookie, true),
    body: new URLSearchParams(form).toString(),
  });
}

/** 计算 eapi 的 params（AES-128-ECB + PKCS#7，输出 hex）。 */
async function encryptEapiParams(urlPath: string, payload: unknown): Promise<string> {
  const apiPath = urlPath.replace('/eapi/', '/api/');
  const json = JSON.stringify(payload);
  const digest = md5Hex(`nobody${apiPath}use${json}md5forencrypt`);
  const plain = `${apiPath}${EAPI_SEPARATOR}${json}${EAPI_SEPARATOR}${digest}`;
  const encrypted = await aesEcbEncrypt(TEXT_ENCODER.encode(EAPI_AES_KEY), TEXT_ENCODER.encode(plain));
  return toHex(encrypted);
}

interface EapiResponse {
  data: any;
  headers: Headers;
}

/** 发送 eapi 请求并返回解析后的 JSON 与响应头（响应头用于扫码登录取 MUSIC_U）。 */
async function eapiCall(env: Env, label: string, path: string, payload: unknown, cookie = ''): Promise<EapiResponse> {
  const params = await encryptEapiParams(path, payload);
  for (let attempt = 0; ; attempt += 1) {
    const response = await requestRaw(env, label, `${EAPI_ORIGIN}${path}`, {
      method: 'POST',
      headers: { ...baseHeaders(cookie, true), Origin: NETEASE_REFERER.replace(/\/$/, '') },
      body: `params=${params}`,
    });
    let data: any;
    try {
      data = await readJsonResponse(response);
    } catch {
      throw new HttpError(`${label}失败：网易云返回了无法解析的数据`, 502, 'netease_error');
    }
    // -460 这类风控是瞬时的：退避后重试，失败几次才把原始报错抛给调用方。
    if (isRiskLimited(data) && attempt < NETEASE_RISK_RETRY_DELAYS.length) {
      await sleep(NETEASE_RISK_RETRY_DELAYS[attempt]);
      continue;
    }
    return { data, headers: response.headers };
  }
}

async function requestRaw(env: Env, label: string, url: string, init: RequestInit, timeoutMs = 20000): Promise<Response> {
  let response: Response;
  try {
    response = await neteaseFetch(env, url, init, timeoutMs);
  } catch {
    throw new HttpError(`${label}失败：请求网易云超时或网络异常`, 502, 'netease_error');
  }
  if (!response.ok) {
    // HTTP 405 风控：把响应原样交给调用方解析 JSON，再按风险码走同一套退避；其余状态码维持原错误文案。
    if (response.status === NETEASE_RISK_HTTP_STATUS) return response;
    try {
      await response.body?.cancel();
    } catch {
      // 忽略
    }
    throw new HttpError(`${label}失败：网易云返回 HTTP ${response.status}`, 502, 'netease_error');
  }
  return response;
}

// ===== 字段归一化 ===== //
const PIC_MAGIC = '3go8&$8*3*3h0k(2)2';

/** 网易云加密图片 ID（pic 字段不可直接拼 URL 时使用）。 */
function encryptPicId(idText: string): string {
  let xored = '';
  for (let i = 0; i < idText.length; i++) {
    xored += String.fromCharCode(idText.charCodeAt(i) ^ PIC_MAGIC.charCodeAt(i % PIC_MAGIC.length));
  }
  const bytes = md5Bytes(xored);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\//g, '_').replace(/\+/g, '-');
}

function getPicUrl(picId: unknown, size = 300): string {
  const id = str(picId);
  if (!id) return '';
  return `https://p3.music.126.net/${encryptPicId(id)}/${id}.jpg?param=${size}y${size}`;
}

function normalizeSong(raw: any, fallbackPic = ''): NeteaseSong {
  const artists = Array.isArray(raw?.ar)
    ? raw.ar.map((artist: any) => str(artist?.name)).filter(Boolean).join('/')
    : '';
  const duration = Number(raw?.dt ?? raw?.duration);
  return {
    id: Number(raw?.id) || 0,
    name: str(raw?.name),
    artists,
    album: str(raw?.al?.name),
    picUrl: toHttpsUrl(raw?.al?.picUrl) || getPicUrl(raw?.al?.pic) || fallbackPic,
    duration: Number.isFinite(duration) ? duration : 0,
  };
}

/** 网易云播出的 CDN 地址常为 http://，同地址的 https 访问实测可用；统一升级后再交给代理签名。 */
function toHttpsUrl(raw: unknown): string {
  const text = str(raw);
  if (!text) return '';
  if (text.startsWith('https://')) return text;
  if (text.startsWith('http://')) return `https://${text.slice(7)}`;
  if (text.startsWith('//')) return `https:${text}`;
  return '';
}

function vipLabelOf(vipType: number): string {
  if (vipType === 11) return '黑胶VIP';
  if (vipType === 0) return '非会员';
  return `会员(vipType=${vipType})`;
}

// ===== 歌曲 / 歌单 / 专辑 ===== //

function searchTake(limit: number): number {
  const requested = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 10;
  return Math.min(requested, 100);
}

/**
 * cloudsearch/pc 关键词短缓存（P0，KV 90s）：key 含登录态 / 类型 / limit / 关键词。
 * 只缓存 code=200 的结果；风控码（-460/405 等）不会进缓存，仍按退避重试。
 */
async function searchOnce(
  env: Env,
  cookie: string,
  label: string,
  type: string,
  keywords: string,
  limit: number,
): Promise<any> {
  const key = `${CACHE_PREFIX}search:${await loginTag(cookie)}:${type}:${limit}:${keyPart(keywords)}`;
  const cached = await kvGetJson<any>(env, key);
  if (cached && typeof cached === 'object') return cached;
  const data = await plainPost(env, label, SEARCH_API, { s: keywords, type, limit: String(limit) }, cookie);
  if (Number((data as { code?: unknown } | null)?.code) === 200) {
    await kvPutJson(env, key, data, SEARCH_CACHE_TTL_SEC);
  }
  return data;
}

/** 搜索单曲（cloudsearch type 1）。 */
export async function searchNeteaseSongs(env: Env, cookie: string, keywords: string, limit: number): Promise<NeteaseSong[]> {
  const take = searchTake(limit);
  const data = await searchOnce(env, cookie, '搜索歌曲', '1', keywords, take);
  ensureApiOk('搜索歌曲', data);
  const list = Array.isArray(data?.result?.songs) ? data.result.songs : [];
  return list.map((item: any) => normalizeSong(item)).filter((song: NeteaseSong) => song.id > 0).slice(0, take);
}

/** 搜索专辑（cloudsearch type 10）。 */
export async function searchNeteaseAlbums(env: Env, cookie: string, keywords: string, limit: number): Promise<NeteaseAlbumSummary[]> {
  const take = searchTake(limit);
  const data = await searchOnce(env, cookie, '搜索专辑', '10', keywords, take);
  ensureApiOk('搜索专辑', data);
  const list = Array.isArray(data?.result?.albums) ? data.result.albums : [];
  const albums: NeteaseAlbumSummary[] = list.map((item: any): NeteaseAlbumSummary => {
    const directArtist = Array.isArray(item?.artist)
      ? item.artist.map((artist: any) => str(artist?.name ?? artist)).filter(Boolean).join('/')
      : typeof item?.artist === 'string' || typeof item?.artist === 'number'
        ? str(item.artist)
        : str(item?.artist?.name);
    const artists = directArtist || (Array.isArray(item?.artists)
      ? item.artists.map((artist: any) => str(artist?.name)).filter(Boolean).join('/')
      : '');
    return {
      id: Number(item?.id) || 0,
      name: str(item?.name),
      cover: toHttpsUrl(item?.picUrl) || getPicUrl(item?.picId_str || item?.pic),
      artist: artists,
      songCount: Number(item?.size) || 0,
      publishTime: Number(item?.publishTime) || 0,
      company: str(item?.company),
    };
  });
  return albums.filter((album) => album.id > 0).slice(0, take);
}

/** 搜索歌单（cloudsearch type 1000）。 */
export async function searchNeteasePlaylists(env: Env, cookie: string, keywords: string, limit: number): Promise<NeteasePlaylistSummary[]> {
  const take = searchTake(limit);
  const data = await searchOnce(env, cookie, '搜索歌单', '1000', keywords, take);
  ensureApiOk('搜索歌单', data);
  const list = Array.isArray(data?.result?.playlists) ? data.result.playlists : [];
  const playlists: NeteasePlaylistSummary[] = list.map((item: any): NeteasePlaylistSummary => ({
    id: Number(item?.id) || 0,
    name: str(item?.name),
    cover: toHttpsUrl(item?.coverImgUrl),
    creator: str(item?.creator?.nickname),
    trackCount: Number(item?.trackCount) || 0,
    playCount: Number(item?.playCount) || 0,
  }));
  return playlists.filter((playlist) => playlist.id > 0).slice(0, take);
}

async function fetchSongDetailsByIds(env: Env, cookie: string, ids: number[]): Promise<NeteaseSong[]> {
  if (ids.length === 0) return [];
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += SONG_DETAIL_BATCH) chunks.push(ids.slice(i, i + SONG_DETAIL_BATCH));
  const responses = await Promise.all(
    chunks.map((chunk) =>
      plainPost(env, '获取歌曲详情', SONG_DETAIL_API, { c: JSON.stringify(chunk.map((id) => ({ id, v: 0 }))) }, cookie),
    ),
  );
  const byId = new Map<number, NeteaseSong>();
  for (const data of responses) {
    ensureApiOk('获取歌曲详情', data);
    for (const raw of Array.isArray(data?.songs) ? data.songs : []) {
      const song = normalizeSong(raw);
      if (song.id > 0) byId.set(song.id, song);
    }
  }
  return ids.map((id) => byId.get(id)).filter((song): song is NeteaseSong => Boolean(song));
}

/** 单曲详情（不存在则 404）。 */
export async function getNeteaseSong(env: Env, cookie: string, id: number): Promise<NeteaseSong> {
  const data = await plainPost(env, '获取歌曲详情', SONG_DETAIL_API, { c: JSON.stringify([{ id, v: 0 }]) }, cookie);
  ensureApiOk('获取歌曲详情', data, '歌曲不存在或已下架');
  const songs = Array.isArray(data?.songs) ? data.songs : [];
  const song = songs.map((item: any) => normalizeSong(item)).find((item: NeteaseSong) => item.id === id) || null;
  if (!song || !song.id) throw new HttpError('歌曲不存在或已下架', 404, 'not_found');
  return song;
}

/** 歌单详情：用 trackIds 全量取歌（每 100 首一批），tracks 以实际返回为准。 */
export async function getNeteasePlaylist(env: Env, cookie: string, id: number): Promise<NeteasePlaylistDetail> {
  const data = await plainPost(env, '获取歌单详情', PLAYLIST_API, { id: String(id) }, cookie);
  ensureApiOk('获取歌单详情', data, '歌单不存在或已下架');
  const playlist = data?.playlist;
  if (!playlist || typeof playlist !== 'object') throw new HttpError('歌单不存在或已下架', 404, 'not_found');
  let trackIds: number[] = Array.isArray(playlist.trackIds)
    ? playlist.trackIds.map((item: any) => Number(item?.id)).filter((n: number) => Number.isSafeInteger(n) && n > 0)
    : [];
  if (trackIds.length === 0 && Array.isArray(playlist.tracks)) {
    trackIds = playlist.tracks.map((item: any) => Number(item?.id)).filter((n: number) => Number.isSafeInteger(n) && n > 0);
  }
  const tracks = await fetchSongDetailsByIds(env, cookie, trackIds);
  const trackCount = Number(playlist.trackCount);
  return {
    id: Number(playlist.id) || id,
    name: str(playlist.name),
    cover: toHttpsUrl(playlist.coverImgUrl) || tracks[0]?.picUrl || '',
    creator: str(playlist.creator?.nickname),
    trackCount: Number.isFinite(trackCount) ? trackCount : trackIds.length,
    description: str(playlist.description),
    tracks,
  };
}

/** 专辑详情。 */
export async function getNeteaseAlbum(env: Env, cookie: string, id: number): Promise<NeteaseAlbumDetail> {
  const data = await requestJson(env, '获取专辑详情', `${ALBUM_API}${id}`, {
    method: 'GET',
    headers: baseHeaders(cookie),
  });
  ensureApiOk('获取专辑详情', data, '专辑不存在或已下架');
  const album = data?.album;
  if (!album || typeof album !== 'object') throw new HttpError('专辑不存在或已下架', 404, 'not_found');
  const fallbackCover = toHttpsUrl(album.picUrl) || getPicUrl(album.pic);
  const songs = (Array.isArray(data?.songs) ? data.songs : [])
    .map((raw: any) => normalizeSong(raw, fallbackCover))
    .filter((song: NeteaseSong) => song.id > 0);
  const cover = fallbackCover || songs[0]?.picUrl || '';
  const publishTime = Number(album.publishTime);
  return {
    id: Number(album.id) || id,
    name: str(album.name),
    cover,
    artist: str(album.artist?.name),
    publishTime: Number.isFinite(publishTime) ? publishTime : 0,
    description: str(album.description),
    songs,
  };
}

/** 声音节目（电台）详情：主音频沿用歌曲播放/下载接口，这里归一化为单曲结构。 */
export async function getNeteaseProgram(env: Env, cookie: string, id: number): Promise<NeteaseSong> {
  const data = await requestJson(env, '获取声音节目详情', `${PROGRAM_DETAIL_API}?id=${encodeURIComponent(String(id))}`, {
    method: 'GET',
    headers: baseHeaders(cookie),
  }, 20000);
  ensureApiOk('获取声音节目详情', data, '声音节目不存在或已下架');
  const program = data?.program;
  if (!program || typeof program !== 'object') throw new HttpError('声音节目不存在或已下架', 404, 'not_found');
  const main = program.mainSong && typeof program.mainSong === 'object' ? program.mainSong : {};
  const mainId = Number(main.id ?? program.mainTrackId);
  if (!Number.isSafeInteger(mainId) || mainId <= 0) throw new HttpError('声音节目没有可解析的主音频', 404, 'not_found');
  const radio = program.radio && typeof program.radio === 'object' ? program.radio : {};
  const dj = program.dj && typeof program.dj === 'object' ? program.dj : {};
  const mainArtists = Array.isArray(main.artists)
    ? main.artists.map((artist: any) => str(artist?.name)).filter(Boolean).join('/')
    : '';
  const radioName = str(radio.name);
  const djName = str(dj.nickname);
  const durationRaw = Number(program.duration ?? main.duration);
  const cover = toHttpsUrl(program.coverUrl)
    || toHttpsUrl(radio.picUrl)
    || toHttpsUrl(radio.intervenePicUrl)
    || toHttpsUrl(main.album?.picUrl);
  const programId = Number(program.id);
  return {
    id: mainId,
    name: str(program.name) || str(main.name) || '网易云声音',
    artists: djName || mainArtists || radioName || '网易云声音',
    album: radioName || '网易云声音',
    picUrl: cover,
    duration: Number.isFinite(durationRaw) ? durationRaw : 0,
    programId: Number.isSafeInteger(programId) && programId > 0 ? programId : id,
    source: 'program',
  };
}

// ===== 播放地址 / 歌词 ===== //

/** KV key 里的 id 片段：保留前 3 个 id，其余用数量代替（避免 512 字节 key 上限）。 */
function idsBrief(ids: number[]): string {
  const head = ids.slice(0, 3).join('.');
  return ids.length > 3 ? `${head}+${ids.length - 3}` : head;
}

/** 是否命中 KV 缓存（命中即不打上游、不占限速名额）。 */
export interface NeteaseUrlOptions {
  /** 跳过短缓存直接打上游（Cookie 校验用：必须反映账号当下的真实状态）。 */
  bypassCache?: boolean;
}

/**
 * 批量获取播放地址。
 * 契约中单曲 payload 为 { ids: [id], level, encodeType, header }；实测 eapi 接口原生支持一次传多首 id，
 * 所以这里按每批 100 首合并请求（仍保持 500 首以内只需个位数子请求），响应按传入 id 顺序对齐。
 * 无版权 / 无会员时接口 code 仍是 200 但 url 为 null：返回 url:''，不编造地址。
 * P0：结果按 level + ids + 登录态 做 90s KV 短缓存（风控期间同一批歌反复取地址很伤出口 IP）。
 */
export async function getNeteaseUrls(
  env: Env,
  cookie: string,
  ids: number[],
  level: string,
  options?: NeteaseUrlOptions,
): Promise<NeteaseUrlItem[]> {
  const unique = Array.from(new Set((ids || []).map((n) => Number(n)).filter((n) => Number.isSafeInteger(n) && n > 0)));
  if (unique.length === 0) return [];
  const useCache = options?.bypassCache !== true;
  const cacheKey = useCache
    ? `${CACHE_PREFIX}url:${await loginTag(cookie)}:${keyPart(level, 24)}:${idsBrief(unique)}:${(await sha256Hex(unique.join(','))).slice(0, 12)}`
    : '';
  if (useCache) {
    const cached = await kvGetJson<NeteaseUrlItem[]>(env, cacheKey);
    if (Array.isArray(cached) && cached.length === unique.length) return cached;
  }
  const encodeType = level === 'dolby' ? 'mp4' : 'flac';
  const chunks: number[][] = [];
  for (let i = 0; i < unique.length; i += URL_BATCH) chunks.push(unique.slice(i, i + URL_BATCH));
  const byId = new Map<number, any>();
  await Promise.all(
    chunks.map(async (chunk) => {
      const payload: Record<string, unknown> = {
        ids: chunk,
        level,
        encodeType,
        header: eapiHeader(),
      };
      if (level === 'sky') payload.immerseType = 'c51';
      const { data } = await eapiCall(env, '获取播放地址', EAPI_SONG_URL, payload, cookie);
      ensureApiOk('获取播放地址', data);
      for (const item of Array.isArray(data?.data) ? data.data : []) {
        const songId = Number(item?.id);
        if (Number.isSafeInteger(songId) && songId > 0) byId.set(songId, item);
      }
    }),
  );
  const items: NeteaseUrlItem[] = unique.map((id) => {
    const raw = byId.get(id);
    if (!raw) {
      return { id, url: '', size: 0, br: 0, type: '', level };
    }
    const item: NeteaseUrlItem = {
      id,
      url: toHttpsUrl(raw.url),
      size: Number(raw.size) || 0,
      br: Number(raw.br) || 0,
      type: str(raw.type),
      level: str(raw.level) || level,
    };
    if (str(raw.md5)) item.md5 = str(raw.md5);
    return item;
  });
  if (useCache) await kvPutJson(env, cacheKey, items, URL_CACHE_TTL_SEC);
  return items;
}

/** 歌词（原文 + 翻译）。 */
export async function getNeteaseLyric(env: Env, cookie: string, id: number): Promise<NeteaseLyricResult> {
  // 歌词基本不变：KV 缓存 3 天（key 按契约固定为 cache:ne:lyric:<id>，歌词与账号无关）。
  const cacheKey = `${CACHE_PREFIX}lyric:${id}`;
  const cached = await kvGetJson<NeteaseLyricResult>(env, cacheKey);
  if (cached && typeof cached === 'object' && typeof cached.lrc === 'string') {
    return { lrc: cached.lrc, tlyric: str(cached.tlyric) };
  }
  const data = await plainPost(env, '获取歌词', LYRIC_API, {
    id: String(id),
    cp: 'false',
    tv: '0',
    lv: '0',
    rv: '0',
    kv: '0',
    yv: '0',
    ytv: '0',
    yrv: '0',
  }, cookie);
  ensureApiOk('获取歌词', data);
  const result: NeteaseLyricResult = {
    lrc: str(data?.lrc?.lyric),
    tlyric: str(data?.tlyric?.lyric),
  };
  await kvPutJson(env, cacheKey, result, LYRIC_CACHE_TTL_SEC);
  return result;
}

// ===== 账号资料 / 验证 / 扫码登录 ===== //

/** 账号资料：网络失败或未登录时返回 {}，不抛错。 */
export async function getNeteaseProfile(env: Env, cookie: string): Promise<NeteaseProfileResult> {
  if (!str(cookie)) return {};
  try {
    const data = await requestJson(env, '获取账号资料', PROFILE_API, {
      method: 'GET',
      headers: baseHeaders(cookie),
    }, 10000);
    if (!data || Number(data.code) !== 200) return {};
    const profile = data.profile && typeof data.profile === 'object' ? data.profile : null;
    const account = data.account && typeof data.account === 'object' ? data.account : null;
    if (!profile && !account) return {};
    const out: NeteaseProfileResult = {};
    const uid = profile?.userId ?? account?.id;
    if (uid !== undefined && uid !== null && uid !== '') out.uid = uid;
    const name = str(profile?.nickname ?? account?.userName);
    if (name) out.name = name;
    const vipRaw = account?.vipType ?? profile?.vipType;
    if (vipRaw !== undefined && vipRaw !== null && vipRaw !== '' && Number.isFinite(Number(vipRaw))) {
      const vipType = Number(vipRaw);
      out.vipType = vipType;
      out.vipLabel = vipLabelOf(vipType);
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 验证 Cookie 是否可用：用测试曲目 1330348068 按 lossless 请求播放地址，实际拿到无损（level=lossless）才算可用。
 * 注意：实测未登录/无效 Cookie 请求 lossless 也会返回 exhigh 320k 的 url，仅判断「有 url」会把无效 Cookie 误判为可用；
 * 因此按参考实现 account_store.verify_account 的口径要求实际 level 为 lossless，否则 ok:false 并说明。
 */
export async function verifyNeteaseCookie(env: Env, cookie: string): Promise<NeteaseVerifyResult> {
  if (!str(cookie)) return { ok: false, message: 'Cookie 不能为空' };
  try {
    // 校验必须看账号当下的真实状态：跳过 90s 播放地址短缓存。
    const items = await getNeteaseUrls(env, cookie, [VERIFY_SONG_ID], VERIFY_LEVEL, { bypassCache: true });
    const first = items[0];
    if (first && first.url && first.level === VERIFY_LEVEL) {
      return {
        ok: true,
        message: 'Cookie 可用，已成功解析无损音质',
        level: first.level || VERIFY_LEVEL,
        bitrate: first.br,
        size: first.size,
        fileType: first.type,
      };
    }
    if (first && first.url) {
      const kbps = Math.round((first.br || 0) / 1000);
      return {
        ok: false,
        message: `未解析到无损音质：当前只返回 ${first.level || '未知音质'}${kbps ? `（${kbps} kbps）` : ''}，可能 Cookie 已失效，或该账号不是黑胶 VIP`,
        level: first.level || VERIFY_LEVEL,
        bitrate: first.br,
        size: first.size,
        fileType: first.type,
      };
    }
    return {
      ok: false,
      message: 'Cookie 不可用：未能解析到测试曲目的音频地址（可能已过期，或该曲目当前受限）',
      ...(first ? { level: first.level || VERIFY_LEVEL, bitrate: first.br, size: first.size, fileType: first.type } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误';
    return { ok: false, message: `Cookie 验证失败：${message}` };
  }
}

/** 生成扫码登录二维码 key；登录链接为 https://music.163.com/login?codekey=<key>。 */
export async function createNeteaseQr(env: Env): Promise<NeteaseQrCreateResult> {
  const { data } = await eapiCall(env, '生成登录二维码', EAPI_QR_UNIKEY, { type: 1, header: eapiHeader() });
  ensureApiOk('生成登录二维码', data);
  const key = str(data?.unikey);
  if (!key) throw new HttpError('生成登录二维码失败：网易云未返回 unikey', 502, 'netease_qr_error');
  return { key, url: `https://music.163.com/login?codekey=${key}` };
}

function extractSetCookieValue(headers: Headers, name: string): string {
  let value = '';
  for (const line of getSetCookies(headers)) {
    const first = line.split(';')[0] || '';
    const idx = first.indexOf('=');
    if (idx <= 0) continue;
    if (first.slice(0, idx).trim() === name) value = first.slice(idx + 1).trim();
  }
  return value;
}

/**
 * 轮询扫码登录状态。801 等待、802 已扫码、803 成功（从 Set-Cookie 取 MUSIC_U 拼出 cookie）、800 过期。
 * 服务端不保存会话；网络失败/异常返回 state:'error'，不抛错，便于管理后台轮询展示。
 */
export async function pollNeteaseQr(env: Env, key: string): Promise<NeteaseQrPollResult> {
  const qrKey = str(key);
  if (!qrKey) return { state: 'error', message: '缺少二维码 key' };
  let data: any;
  let headers: Headers;
  try {
    const result = await eapiCall(env, '查询扫码状态', EAPI_QR_LOGIN, { key: qrKey, type: 1, header: eapiHeader() });
    data = result.data;
    headers = result.headers;
  } catch (error) {
    return { state: 'error', message: error instanceof Error ? error.message : '查询扫码状态失败' };
  }
  const code = Number(data?.code);
  if (code === 801) return { state: 'waiting', message: '等待扫码' };
  if (code === 802) return { state: 'scanned', message: '已扫码，请在手机上确认登录' };
  if (code === 803) {
    const musicU = extractSetCookieValue(headers, 'MUSIC_U');
    if (!musicU) return { state: 'error', message: '登录成功但未获取到 MUSIC_U，请重新生成二维码' };
    return {
      state: 'success',
      message: '登录成功',
      cookie: `MUSIC_U=${musicU};os=pc;appver=8.9.70;`,
    };
  }
  if (code === 800) return { state: 'expired', message: '二维码已过期，请重新生成' };
  const upstreamMessage = str(data?.message ?? data?.msg);
  const codeText = Number.isFinite(code) ? `code ${code}` : '未知状态';
  return {
    state: 'error',
    message: `扫码登录失败（${codeText}）${upstreamMessage ? `：${upstreamMessage}` : ''}`,
  };
}

// ===== 链接 / ID 解析 ===== //

const KIND_VALUES: NeteaseSourceKind[] = ['song', 'playlist', 'album', 'program'];

function normalizeKind(value: unknown): NeteaseSourceKind | undefined {
  return KIND_VALUES.includes(value as NeteaseSourceKind) ? (value as NeteaseSourceKind) : undefined;
}

/** 从分享文案中提取第一个歌词/短链 URL；找不到时原样返回。 */
function extractUrlLike(text: string): string {
  const trimmed = (text || '').trim();
  if (!trimmed) return '';
  const withScheme = trimmed.match(/https?:\/\/[^\s"'<>，。；、）)]+/i);
  if (withScheme) return withScheme[0].replace(/[.,;!?]+$/, '');
  const bare = trimmed.match(/(?:^|[\s:：,，(（])((?:[a-z0-9-]+\.)*(?:music\.163\.com|163cn\.tv)(?::\d+)?(?:[/?#][^\s"'<>，。；、）)]*)?)/i);
  if (bare) return bare[1].replace(/[.,;!?]+$/, '');
  return trimmed;
}

function isShortLink(raw: string): boolean {
  const text = (raw || '').trim();
  if (!text) return false;
  try {
    const parsed = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    const host = parsed.hostname.toLowerCase();
    return host === '163cn.tv' || host.endsWith('.163cn.tv');
  } catch {
    return false;
  }
}

function parseSourceUrl(raw: string, forcedKind?: NeteaseSourceKind): { kind: NeteaseSourceKind; id: number } | null {
  let text = (raw || '').trim();
  if (!text) return null;
  if (text.startsWith('//')) text = `https:${text}`;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!(host === 'music.163.com' || host.endsWith('.music.163.com'))) return null;
  // 兼容 #/song?id= 这类 hash 路由与普通 query。
  const hash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
  const hashQueryIndex = hash.indexOf('?');
  const hashPath = hashQueryIndex >= 0 ? hash.slice(0, hashQueryIndex) : hash;
  const hashParams = new URLSearchParams(hashQueryIndex >= 0 ? hash.slice(hashQueryIndex + 1) : '');
  const route = `${parsed.pathname}${hashPath}`.toLowerCase();
  const queryId = (hashParams.get('id') || parsed.searchParams.get('id') || '').trim().replace(/\.\w+$/, '');
  const pathMatch = route.match(/\/(?:song|playlist|album|program)\/(\d+)/);
  const idText = queryId || (pathMatch ? pathMatch[1] : '');
  if (!/^\d+$/.test(idText)) return null;
  const id = Number(idText);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  let inferred: NeteaseSourceKind | '' = '';
  if (route.includes('playlist') || route.includes('toplist')) inferred = 'playlist';
  else if (route.includes('album')) inferred = 'album';
  else if (route.includes('program')) inferred = 'program';
  else if (route.includes('song')) inferred = 'song';
  return { kind: forcedKind || inferred || 'song', id };
}

/**
 * 从输入中解析网易云资源类型与 ID（同步）。
 * 支持：纯数字 ID、music.163.com/song?id=、#/playlist?id=、album?id=、/song/123 等路径；
 * 纯数字默认 song，kind 明确传入时以 kind 为准。
 * 163cn.tv 短链需要跟随跳转（网络请求），请使用 resolveNeteaseSource；本函数对短链会抛 bad_source。
 */
export function parseNeteaseSource(source: string, kind?: NeteaseSourceKind): { kind: NeteaseSourceKind; id: number } {
  const rawAll = str(source);
  if (!rawAll) throw badSource();
  const forcedKind = normalizeKind(kind);
  const raw = extractUrlLike(rawAll);
  if (/^\d+$/.test(raw)) {
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id <= 0) throw badSource();
    return { kind: forcedKind || 'song', id };
  }
  if (isShortLink(raw)) throw badSource();
  const parsed = parseSourceUrl(raw, forcedKind);
  if (!parsed) throw badSource();
  return parsed;
}

/**
 * 解析网易云链接或 ID（异步）：163cn.tv 短链先 fetch 跟随跳转到最终地址，再交给 parseNeteaseSource。
 * 路由 /api/netease/parse 使用本函数；其余情况与 parseNeteaseSource 一致。
 */
export async function resolveNeteaseSource(
  env: Env,
  source: string,
  kind?: NeteaseSourceKind,
): Promise<{ kind: NeteaseSourceKind; id: number }> {
  const rawAll = str(source);
  if (!rawAll) throw badSource();
  const raw = extractUrlLike(rawAll);
  if (!isShortLink(raw)) return parseNeteaseSource(raw, kind);
  const target = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let finalUrl = '';
  try {
    // 短链跳转也走统一出口（apiFetch：163cn.tv 不在 relay 白名单时自动直连），并计入出口限速。
    const response = await neteaseFetch(env, target, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': UA_PC, Accept: 'text/html,application/xhtml+xml,*/*' },
    }, 12000);
    finalUrl = response.url || '';
    try {
      await response.body?.cancel();
    } catch {
      // 忽略
    }
  } catch {
    throw new HttpError('网易云短链解析失败，请稍后重试或粘贴完整链接', 400, 'bad_source');
  }
  if (!finalUrl) throw badSource();
  return parseNeteaseSource(finalUrl, kind);
}
