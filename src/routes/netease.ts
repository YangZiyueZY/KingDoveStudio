import type { Env } from '../env';
import { NETEASE_LEVELS, type NeteaseLevel } from '../types';
import { HttpError, errorResponse, fail, ok, readJson, readTextPrefix, sanitizeFilename, str } from '../lib/http';
import { clientIpHash, hitRateLimit } from '../lib/ratelimit';
import { directUrlFromProxyUrl, signProxyUrl } from '../lib/sign';
import { isAllowedDirectHost } from '../lib/proxy';
import { classifyFailureOutcome, formatErrorDetail, recordStat } from '../stats';
import { getDefaultCookie, getSettings } from '../store';
import {
  getNeteaseAlbum,
  getNeteaseLyric,
  getNeteasePlaylist,
  getNeteaseProgram,
  getNeteaseSong,
  getNeteaseUrls,
  resolveNeteaseSource,
  searchNeteaseAlbums,
  searchNeteaseSongs,
  searchNeteasePlaylists,
  type NeteaseSearchType,
  type NeteaseSourceKind,
  type NeteaseUrlItem,
} from '../services/netease';

const SERVICE = 'netease';
const DEFAULT_LEVEL: NeteaseLevel = 'lossless';
const MAX_URL_IDS = 100;
const MAX_LYRIC_IDS = 50;

/** 每 IP 每 60 秒的接口配额（与 CF WAF 限流互补；KV 不可用时 fail-open）。 */
const NETEASE_RATE_LIMITS: Record<string, number> = { search: 30, parse: 30, url: 60, urls: 10, lyrics: 10, lyric: 60 };
const LYRIC_CONCURRENCY = 6;
const AUDIO_EXT_RE = /\.(mp3|flac|m4a|mp4|aac|ogg|wav)$/i;
const SOURCE_KINDS: NeteaseSourceKind[] = ['song', 'playlist', 'album', 'program'];
const SEARCH_TYPES: NeteaseSearchType[] = ['all', 'song', 'album', 'playlist'];

interface HandlerResult {
  data: unknown;
  detail?: string;
}

type RouteHandler = () => Promise<HandlerResult>;
const TASK_ACTIONS = new Set(['parse', 'search']);

/** 捕获解析/搜索任务的用户原始输入（最多 2000 字）；解析失败时保留原文便于排查。 */
async function captureTaskInput(action: string, request: Request): Promise<string> {
  if (!TASK_ACTIONS.has(action)) return '';
  try {
    // 只读前 2KB 并 cancel 余流（v6 安全项：避免为诊断采样把整个请求体读进内存）。
    const text = await readTextPrefix(request.clone(), 2048);
    if (!text) return '';
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text.slice(0, 2000);
      body = parsed as Record<string, unknown>;
    } catch {
      return text.slice(0, 2000);
    }
    return str(action === 'parse' ? body.source : body.keywords).slice(0, 2000);
  } catch {
    return '';
  }
}

/**
 * 统一处理一个公开接口：方法校验 → 执行 → 记录用量（成功/失败都记）→ 统一信封。
 * 失败时直接返回 fail 信封，不把异常抛给 index.ts，便于单测直接调用本模块。
 */
function urlOpParam(request: Request): string {
  try { return new URL(request.url).searchParams.get('op') || ''; } catch { return ''; }
}

async function dispatch(
  action: string,
  methods: string[],
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  handler: RouteHandler,
): Promise<Response> {
  const started = Date.now();
  const opHeader = (request.headers.get('x-op-id') || urlOpParam(request) || '').slice(0, 64);
  const opId = /^[a-zA-Z0-9_-]{1,64}$/.test(opHeader) ? opHeader : '';
  if (!methods.includes(request.method.toUpperCase())) {
    recordStat(env, ctx, {
      service: SERVICE,
      action,
      ok: false,
      outcome: 'client',
      ms: Date.now() - started,
      detail: 'method_not_allowed · 仅支持 ' + methods.join(' / ') + '，实际为 ' + request.method.toUpperCase(),
    });
    return fail('请求方法不允许', 405, 'method_not_allowed');
  }
  const rl = await hitRateLimit(env, 'ne:' + action + ':' + (await clientIpHash(request)), NETEASE_RATE_LIMITS[action] ?? 60, 60);
  if (!rl.ok) {
    recordStat(env, ctx, { service: SERVICE, action, ok: false, outcome: 'client', ms: Date.now() - started, detail: 'rate_limited' });
    return fail('请求过于频繁，请稍后再试', 429, 'rate_limited', { headers: { 'retry-after': String(rl.retryAfter) } });
  }
  const isTask = TASK_ACTIONS.has(action);
  const taskInput = isTask ? await captureTaskInput(action, request) : '';
  try {
    const result = await handler();
    recordStat(env, ctx, {
      service: SERVICE,
      action,
      ok: true,
      ms: Date.now() - started,
      detail: result.detail || '',
      ...(opId ? { opId } : {}),
      ...(isTask ? { task: { input: taskInput, outcome: result.detail || '' } } : {}),
    });
    const okRes = ok(result.data);
    if (opId) okRes.headers.set('x-op-id', opId);
    return okRes;
  } catch (error) {
    const code = error instanceof HttpError ? error.code : 'internal_error';
    // 服务停用是预期内的拒绝，不计入错误统计、最近活动与检测任务。
    if (code === 'service_disabled') return errorResponse(error);
    const errorMessage = error instanceof Error ? error.message : '未知错误';
    recordStat(env, ctx, {
      service: SERVICE,
      action,
      ok: false,
      outcome: classifyFailureOutcome({
        status: error instanceof HttpError ? error.status : 500,
        code,
      }),
      ms: Date.now() - started,
      detail: formatErrorDetail(code, errorMessage),
      ...(opId ? { opId } : {}),
      ...(isTask ? { task: { input: taskInput, errorCode: code, errorMessage } } : {}),
    });
    if (!(error instanceof HttpError)) {
      console.error('Netease route error', action, error instanceof Error ? error.message : String(error));
    }
    const errRes = errorResponse(error);
    if (opId) errRes.headers.set('x-op-id', opId);
    return errRes;
  }
}

// ===== 参数解析与校验 ===== //

function parsePositiveId(value: unknown, label: string): number {
  let id: number;
  if (typeof value === 'number') id = value;
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) id = Number(value.trim());
  else throw new HttpError(`${label} 不合法`, 400, 'bad_request');
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(`${label} 不合法`, 400, 'bad_request');
  return id;
}

function parseIdList(value: unknown, max: number, label: string): number[] {
  if (!Array.isArray(value)) throw new HttpError(`${label} 必须是歌曲 ID 数组`, 400, 'bad_request');
  if (value.length > max) throw new HttpError(`${label} 最多 ${max} 个`, 400, 'bad_request');
  const ids: number[] = [];
  for (const item of value) ids.push(parsePositiveId(item, '歌曲 ID'));
  return Array.from(new Set(ids));
}

function parseLimit(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  let n = Number.NaN;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) n = Number(value.trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new HttpError(`limit 必须是 ${min} 到 ${max} 之间的整数`, 400, 'bad_request');
  }
  return n;
}

/** 校验服务开关与默认账号 Cookie；没有可用账号时给出清晰的 503。 */
async function requireNeteaseCookie(env: Env): Promise<string> {
  const [settings, cookie] = await Promise.all([getSettings(env), getDefaultCookie(env, SERVICE)]);
  if (!settings.netease.enabled) {
    throw new HttpError('网易云服务已停用', 503, 'service_disabled');
  }
  if (!cookie) {
    throw new HttpError('网易云服务暂不可用', 503, 'no_account');
  }
  return cookie;
}

/** level 缺省取管理后台默认音质；非法值 400。 */
async function resolveLevel(env: Env, raw: unknown): Promise<NeteaseLevel> {
  if (raw === undefined || raw === null || str(raw) === '') {
    const settings = await getSettings(env);
    const configured = settings.netease.defaultLevel;
    return NETEASE_LEVELS.some((item) => item.value === configured) ? configured : DEFAULT_LEVEL;
  }
  const level = str(raw);
  if (!NETEASE_LEVELS.some((item) => item.value === level)) {
    throw new HttpError('不支持的音质等级', 400, 'bad_level');
  }
  return level as NeteaseLevel;
}

// 上游会在个别档位回来自定义 level（如杜比全景声请求返回 vivid），这里补上中文标签。
const EXTRA_LEVEL_LABELS: Record<string, string> = { vivid: '杜比全景声（AC-4）' };
// 上游返回的封装类型不完全等于扩展名：vivid 给的是 av3a，实际是 MP4 容器，落盘必须用 .mp4。
const TYPE_EXT_ALIASES: Record<string, string> = { av3a: 'mp4' };

function qualityLabelOf(level: string): string {
  return NETEASE_LEVELS.find((item) => item.value === level)?.label || EXTRA_LEVEL_LABELS[level] || level;
}

/** 下载文件名：基础名做安全清洗，扩展名按上游返回的 type 追加。 */
function buildAudioFilename(requestedName: string, id: number, type: string): string {
  const rawExt = /^[a-z0-9]+$/i.test(type) ? type.toLowerCase() : 'mp3';
  const ext = TYPE_EXT_ALIASES[rawExt] || rawExt;
  let base = sanitizeFilename(requestedName || `netease_${id}`, `netease_${id}`)
    .replace(AUDIO_EXT_RE, '')
    .trim();
  if (!base) base = `netease_${id}`;
  return `${base}.${ext}`;
}

/** 只有 https:// 地址才签代理；否则返回空字符串。 */
async function signAudioProxy(env: Env, url: string, filename: string, download = true): Promise<string> {
  if (!/^https:\/\//i.test(url)) return '';
  return signProxyUrl(env, { url, service: SERVICE, kind: 'audio', filename, download });
}

/**
 * 直连开关打开且上游域名通过直连白名单时，把签名代理链接换成 /api/dl 链接；否则返回空字符串。
 * 不改变 url / proxyUrl / playUrl，前端按 directUrl 非空先直连、失败再回退 proxyUrl。
 */
function directUrlFor(proxyUrl: string, upstreamUrl: string, directEnabled: boolean): string {
  if (!directEnabled || !proxyUrl) return '';
  let hostname = '';
  try {
    hostname = new URL(upstreamUrl).hostname;
  } catch {
    return '';
  }
  if (!isAllowedDirectHost(hostname, SERVICE)) return '';
  return directUrlFromProxyUrl(proxyUrl);
}

async function mapLimit<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

// ===== 接口实现 ===== //

async function handleSearch(request: Request, env: Env): Promise<HandlerResult> {
  const cookie = await requireNeteaseCookie(env);
  const body = await readJson<Record<string, unknown>>(request);
  const keywords = str(body.keywords).slice(0, 100);
  if (!keywords) throw new HttpError('请输入搜索关键词', 400, 'bad_request');
  const limit = parseLimit(body.limit, 10, 1, 100);
  const typeRaw = str(body.type);
  if (typeRaw && !SEARCH_TYPES.includes(typeRaw as NeteaseSearchType)) {
    throw new HttpError('type 只支持 all / song / album / playlist', 400, 'bad_request');
  }
  const type = (typeRaw || 'song') as NeteaseSearchType;
  if (type === 'all') {
    // P0：type=all 原本 Promise.all 并发三路搜索，是网易云 -460 / 405 风控的主要触发点（同出口瞬时 3 并发）。
    // 改为串行 3 次（歌曲 → 专辑 → 歌单）：服务层对出口有 ≥1.2s/次 的自限速，串行既不打乱限速节奏，
    // 也能让前一路的失败（含风控退避）不影响后一路的错误语义；代价是首屏多 ~2.4s。
    const songs = await searchNeteaseSongs(env, cookie, keywords, limit);
    const albums = await searchNeteaseAlbums(env, cookie, keywords, limit);
    const playlists = await searchNeteasePlaylists(env, cookie, keywords, limit);
    return {
      data: { type, songs, albums, playlists },
      detail: `type:all limit:${limit} songs:${songs.length} albums:${albums.length} playlists:${playlists.length}`,
    };
  }
  if (type === 'album') {
    const albums = await searchNeteaseAlbums(env, cookie, keywords, limit);
    return { data: { type, songs: [], albums, playlists: [] }, detail: `type:album limit:${limit} albums:${albums.length}` };
  }
  if (type === 'playlist') {
    const playlists = await searchNeteasePlaylists(env, cookie, keywords, limit);
    return { data: { type, songs: [], albums: [], playlists }, detail: `type:playlist limit:${limit} playlists:${playlists.length}` };
  }
  const songs = await searchNeteaseSongs(env, cookie, keywords, limit);
  return { data: { type: 'song', songs, albums: [], playlists: [] }, detail: `type:song limit:${limit} songs:${songs.length}` };
}

async function handleParse(request: Request, env: Env): Promise<HandlerResult> {
  const cookie = await requireNeteaseCookie(env);
  const body = await readJson<Record<string, unknown>>(request);
  const source = str(body.source).slice(0, 2000);
  if (!source) throw new HttpError('请输入网易云链接或 ID', 400, 'bad_source');
  const kindRaw = str(body.kind);
  if (kindRaw && !SOURCE_KINDS.includes(kindRaw as NeteaseSourceKind)) {
    throw new HttpError('不支持的解析类型（可选 song / playlist / album）', 400, 'bad_request');
  }
  const parsed = await resolveNeteaseSource(env, source, kindRaw ? (kindRaw as NeteaseSourceKind) : undefined);
  if (parsed.kind === 'playlist') {
    const playlist = await getNeteasePlaylist(env, cookie, parsed.id);
    return { data: { kind: 'playlist', playlist }, detail: `playlist:${parsed.id}` };
  }
  if (parsed.kind === 'album') {
    const album = await getNeteaseAlbum(env, cookie, parsed.id);
    return { data: { kind: 'album', album }, detail: `album:${parsed.id}` };
  }
  if (parsed.kind === 'program') {
    const song = await getNeteaseProgram(env, cookie, parsed.id);
    return { data: { kind: 'song', song }, detail: `program:${parsed.id}` };
  }
  const song = await getNeteaseSong(env, cookie, parsed.id);
  return { data: { kind: 'song', song }, detail: `song:${parsed.id}` };
}

async function handleUrl(request: Request, env: Env): Promise<HandlerResult> {
  const cookie = await requireNeteaseCookie(env);
  const body = await readJson<Record<string, unknown>>(request);
  const id = parsePositiveId(body.id, '歌曲 ID');
  const level = await resolveLevel(env, body.level);
  const requestedName = str(body.filename).slice(0, 120);
  const items = await getNeteaseUrls(env, cookie, [id], level);
  const item = items[0];
  if (!item || !item.url) {
    throw new HttpError('该歌曲暂无可用音源（可能无版权，或当前音质需要会员）', 404, 'no_url');
  }
  const type = item.type || '';
  // level / qualityLabel 取上游实际返回的音质（例如请求 lossless 但账号无会员时实际为 exhigh）。
  const actualLevel = item.level || level;
  const filename = buildAudioFilename(requestedName, id, type);
  const proxyUrl = await signAudioProxy(env, item.url, filename);
  // 试听走浏览器默认播放器：内联流（无 attachment 头），不强制下载。
  const playUrl = await signAudioProxy(env, item.url, filename, false);
  const settings = await getSettings(env);
  const data: Record<string, unknown> = {
    id,
    level: actualLevel,
    url: item.url,
    proxyUrl,
    playUrl,
    directUrl: directUrlFor(proxyUrl, item.url, settings.netease.direct === true),
    size: item.size,
    br: item.br,
    type,
  };
  if (item.md5) data.md5 = item.md5;
  data.qualityLabel = qualityLabelOf(actualLevel);
  return { data, detail: actualLevel };
}

async function handleUrls(request: Request, env: Env): Promise<HandlerResult> {
  const cookie = await requireNeteaseCookie(env);
  const body = await readJson<Record<string, unknown>>(request);
  const ids = parseIdList(body.ids, MAX_URL_IDS, 'ids');
  const level = await resolveLevel(env, body.level);
  if (ids.length === 0) return { data: { level, items: [] }, detail: `0首 ${level}` };
  const results = await getNeteaseUrls(env, cookie, ids, level);
  const settings = await getSettings(env);
  const directEnabled = settings.netease.direct === true;
  // 批量签发 proxyUrl 时尽量使用“歌名-歌手”作为 fn；前端可传 names 映射避免逐个查详情，
  // 未传 names 且条目自身没有歌名时，少量曲目用 getNeteaseSong 兜底补齐。
  const rawNames = body.names && typeof body.names === 'object' ? (body.names as Record<string, unknown>) : {};
  const rawFilenames = body.filenames && typeof body.filenames === 'object' ? (body.filenames as Record<string, unknown>) : {};
  const needLookup = ids.filter((id) => {
    const named = str(rawNames[String(id)]) || str(rawFilenames[String(id)]);
    const found = results.find((r) => r.id === id) as (NeteaseUrlItem & { name?: string; title?: string }) | undefined;
    return !named && !(found && (found.name || found.title));
  });
  const lookedUp = new Map<number, string>();
  if (needLookup.length > 0 && needLookup.length <= 30) {
    const songs = await mapLimit(needLookup, 6, async (id) => {
      try {
        return await getNeteaseSong(env, cookie, id);
      } catch {
        return null;
      }
    });
    for (const song of songs) {
      if (song && song.name) lookedUp.set(song.id, song.name + (song.artists ? ' - ' + song.artists : ''));
    }
  }
  const items = await Promise.all(
    results.map(async (item: NeteaseUrlItem & { name?: string; artist?: string; title?: string }) => {
      const type = item.type || '';
      const url = item.url || '';
      const fallbackName = item.name
        ? item.name + (item.artist ? ' - ' + item.artist : '')
        : (item.title || '');
      const displayName = str(rawNames[String(item.id)]) || str(rawFilenames[String(item.id)]) || fallbackName || lookedUp.get(item.id) || '';
      const proxyUrl = url ? await signAudioProxy(env, url, buildAudioFilename(displayName, item.id, type)) : '';
      const entry: Record<string, unknown> = {
        id: item.id,
        url,
        proxyUrl,
        directUrl: directUrlFor(proxyUrl, url, directEnabled),
        size: item.size,
        br: item.br,
        type,
        level: item.level || level,
      };
      // 单曲无源不整体失败：保留条目并标记 error。
      if (!url) entry.error = '暂无可用音源（可能无版权，或当前音质需要会员）';
      return entry;
    }),
  );
  return { data: { level, items }, detail: `${ids.length}首 ${level}` };
}

async function handleLyrics(request: Request, env: Env): Promise<HandlerResult> {
  const cookie = await requireNeteaseCookie(env);
  const body = await readJson<Record<string, unknown>>(request);
  const ids = parseIdList(body.ids, MAX_LYRIC_IDS, 'ids');
  const items = await mapLimit(ids, LYRIC_CONCURRENCY, async (id) => {
    try {
      const lyric = await getNeteaseLyric(env, cookie, id);
      return { id, lrc: lyric.lrc, tlyric: lyric.tlyric };
    } catch (error) {
      const message = error instanceof HttpError ? error.message : '歌词获取失败';
      return { id, lrc: '', tlyric: '', error: message };
    }
  });
  return { data: { items }, detail: `${ids.length}首` };
}

async function handleLyric(request: Request, env: Env, url: URL): Promise<HandlerResult> {
  void request;
  const cookie = await requireNeteaseCookie(env);
  const id = parsePositiveId(url.searchParams.get('id'), '歌曲 ID');
  const lyric = await getNeteaseLyric(env, cookie, id);
  return { data: { lrc: lyric.lrc, tlyric: lyric.tlyric }, detail: `id:${id}` };
}

export async function handleNeteaseRoutes(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  if (path !== '/api/netease' && !path.startsWith('/api/netease/')) return null;
  switch (path) {
    case '/api/netease/search':
      return dispatch('search', ['POST'], request, env, ctx, () => handleSearch(request, env));
    case '/api/netease/parse':
      return dispatch('parse', ['POST'], request, env, ctx, () => handleParse(request, env));
    case '/api/netease/url':
      return dispatch('url', ['POST'], request, env, ctx, () => handleUrl(request, env));
    case '/api/netease/urls':
      return dispatch('urls', ['POST'], request, env, ctx, () => handleUrls(request, env));
    case '/api/netease/lyrics':
      return dispatch('lyrics', ['POST'], request, env, ctx, () => handleLyrics(request, env));
    case '/api/netease/lyric':
      return dispatch('lyric', ['GET'], request, env, ctx, () => handleLyric(request, env, url));
    default:
      return null;
  }
}