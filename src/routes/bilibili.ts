import type { Env } from '../env';
import type { Settings } from '../types';
import { BILI_QUALITY_SHORT } from '../types';
import { HttpError, errorResponse, fail, ok, readJson, sanitizeFilename, str } from '../lib/http';
import { directUrlFromProxyUrl, signProxyUrl } from '../lib/sign';
import type { ProxyTarget } from '../lib/sign';
import { isProxyableTvUrl, pickTvDirectUrl, pickTvProxyableUrl } from '../lib/bili-tv';
import { formatErrorDetail, recordStat } from '../stats';
import { getDefaultCookie, getSettings } from '../store';
import { BiliUpstreamError, isBiliStructuredError } from '../services/bilibili';
import {
  callHomePlayinfo,
  callHomeResolve,
  isCookieModeCoolingDown,
  isHomeConfigured,
  isHomeHealthy,
} from '../lib/home-resolver';
import type { HomeCookieMode } from '../lib/home-resolver';
import {
  biliCollection,
  biliDanmaku,
  biliPlayinfo,
  biliResolve,
  biliSearch,
  biliSubtitles,
} from '../services/bilibili';

const SERVICE = 'bilibili';
const DEFAULT_QN = 80;
const SEARCH_TYPES = ['video', 'bangumi', 'pgc'];
const COLLECTION_KEYS = ['kind', 'season_id', 'mid', 'page', 'page_size', 'series_id', 'media_id', 'ep_id', 'keyword'];

interface HandlerResult {
  data: unknown;
  detail?: string;
}

type RouteHandler = (settings: Settings) => Promise<HandlerResult>;
const TASK_ACTIONS = new Set(['resolve', 'search']);

/** 捕获解析/搜索任务的用户原始输入（最多 2000 字）；解析失败时保留原文便于排查。 */
async function captureTaskInput(action: string, request: Request): Promise<string> {
  if (!TASK_ACTIONS.has(action)) return '';
  if (action === 'search') {
    try {
      return str(new URL(request.url).searchParams.get('keyword')).slice(0, 2000);
    } catch {
      return '';
    }
  }
  try {
    const text = await request.clone().text();
    if (!text) return '';
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text.slice(0, 2000);
      body = parsed as Record<string, unknown>;
    } catch {
      return text.slice(0, 2000);
    }
    return (str(body.source) || str(body.url)).slice(0, 2000);
  } catch {
    return '';
  }
}

/**
 * 统一处理一个公开接口：方法校验 → 服务开关 → 执行 → 记录用量（成功/失败都记）→ 统一信封。
 * 失败时直接返回 fail 信封，便于单测直接调用本模块。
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
  const isTask = TASK_ACTIONS.has(action);
  const taskInput = isTask ? await captureTaskInput(action, request) : '';
  try {
    const settings = await getSettings(env);
    if (!settings.bilibili.enabled) {
      throw new HttpError('B 站服务已停用', 503, 'service_disabled');
    }
    const result = await handler(settings);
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
    const status = error instanceof HttpError ? error.status : Number((error as { status?: unknown })?.status || 500);
    const baseDetail = isBiliStructuredError(error)
      ? (error.kind + (error.biliCode ? ':' + error.biliCode : ''))
      : code;
    recordStat(env, ctx, {
      service: SERVICE,
      action,
      ok: false,
      outcome: status >= 400 && status < 500 ? 'client' : 'error',
      ms: Date.now() - started,
      detail: formatErrorDetail(baseDetail, errorMessage),
      ...(opId ? { opId } : {}),
      ...(isTask ? { task: { input: taskInput, errorCode: code, errorMessage } } : {}),
    });
    if (!(error instanceof HttpError)) {
      console.error('Bilibili route error', action, error instanceof Error ? error.message : String(error));
    }
    const response = errorResponse(error);
    if (opId) response.headers.set('x-op-id', opId);
    if (error instanceof HttpError || isBiliStructuredError(error)) {
      const headers = new Headers(response.headers);
      const biliCode = (error as { biliCode?: number }).biliCode;
      const kind = (error as { kind?: string }).kind;
      const homeFailed = (error as { homeFailed?: string }).homeFailed;
      if (homeFailed) headers.set('x-home-fallback', homeFailed);
      headers.set('x-biz-code', biliCode ? String(biliCode) : (headers.get('x-biz-code') || ''));
      if (kind) headers.set('x-error-kind', kind);
      return new Response(response.body, { status: response.status, headers });
    }
    return response;
  }
}

// ===== 参数解析 ===== //

function parseRequiredId(raw: unknown, label: string): number {
  const text = str(raw);
  if (!text) throw new HttpError(`缺少 ${label}`, 400, 'bad_request');
  if (!/^\d+$/.test(text)) throw new HttpError(`${label} 不合法`, 400, 'bad_request');
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(`${label} 不合法`, 400, 'bad_request');
  return n;
}

function parseOptionalId(raw: unknown, label: string): number | undefined {
  const text = str(raw);
  if (!text) return undefined;
  return parseRequiredId(text, label);
}

// ===== 接口实现 ===== //

function errorKindOf(error: unknown): string {
  return (error && typeof error === 'object' && typeof (error as { kind?: unknown }).kind === 'string')
    ? (error as { kind: string }).kind
    : '';
}

function isHomeFallbackEnabled(env: Env, settings: Settings): boolean {
  if (!isHomeConfigured(env)) return false;
  if (settings.bilibili.homeNode && settings.bilibili.homeNode.enabled === false) return false;
  return true;
}

/**
 * 家中回退尝试策略（绝不转发主站 Cookie，只传 cookieMode）：
 * - region / infra：先 'vip'（家中小号大会员），失败再试一次 'guest'；
 * - risk / auth：只用 'guest' 尝试一次（家中独立游客 buvid，主站海外 IP 风控换家宽常可恢复）；
 * - bad_param：不回退。
 * 全部失败时把失败摘要挂回原海外错误 homeFailed，并抛出【海外原始错误】。
 */
async function runWithHomeFallback<T>(
  env: Env,
  settings: Settings,
  originalError: unknown,
  runner: (mode: HomeCookieMode) => Promise<T>,
): Promise<{ value: T } | null> {
  if (!isHomeFallbackEnabled(env, settings)) return null;
  const kind = errorKindOf(originalError);
  let plan: HomeCookieMode[] = [];
  if (kind === 'region' || kind === 'infra') plan = ['vip', 'guest'];
  else if (kind === 'risk' || kind === 'auth') plan = ['guest'];
  else return null;

  const healthy = await isHomeHealthy(env);
  if (!healthy) return null;

  const homeNotes: string[] = [];
  for (const mode of plan) {
    if (await isCookieModeCoolingDown(env, mode)) {
      homeNotes.push(mode + ':cooldown');
      continue;
    }
    try {
      const value = await runner(mode);
      return { value };
    } catch (homeError) {
      const homeKind = errorKindOf(homeError) || 'error';
      homeNotes.push(mode + ':' + homeKind);
      // region 或权限类失败才值得换下一个模式；infra / 熔断失败直接停止剩余尝试
      if (homeKind === 'infra') break;
      if (plan.length === 2 && homeKind !== 'region' && homeKind !== 'auth' && homeKind !== 'biz' && homeKind !== 'risk') break;
    }
  }
  if (homeNotes.length && originalError && typeof originalError === 'object') {
    (originalError as { homeFailed?: string }).homeFailed = ('home_failed:' + homeNotes.join(',')).slice(0, 120);
  }
  return null;
}

async function handleResolve(request: Request, env: Env, settings: Settings): Promise<HandlerResult> {
  const body = await readJson<Record<string, unknown>>(request);
  const source = (str(body.source) || str(body.url)).slice(0, 2000);
  if (!source) throw new HttpError('请输入视频链接或 BV 号', 400, 'bad_source');
  const cookie = await getDefaultCookie(env, SERVICE);
  let detail: any;
  let viaHome = false;
  try {
    detail = await biliResolve(env, cookie, source);
  } catch (error) {
    const fallback = await runWithHomeFallback(env, settings, error, (mode) =>
      callHomeResolve(env, { source, cookieMode: mode }));
    if (!fallback) throw error;
    detail = fallback.value;
    viaHome = true;
  }
  const ident = str(detail?.bvid) || (detail?.season_id ? `season:${detail.season_id}` : '');
  return {
    data: viaHome ? { ...detail, resolvedBy: 'home' } : detail,
    detail: 'kind:' + str(detail?.kind || 'unknown') + (ident ? ' ' + ident : '') + (viaHome ? ' via:home' : ''),
  };
}

type BiliProxyTarget = Omit<ProxyTarget, 'service'>;

interface PendingProxy {
  target: BiliProxyTarget;
  assign: (proxyUrl: string) => void;
}

type PlayChannel = 'web' | 'tv';

/**
 * 去水印解析（TV 通道）的下载链接：
 * - baseUrl / backupUrls 保持上游原样，供用户端工具（aria2 等）直接使用；
 * - proxyUrl 只在存在「A 类可代理候选」时签发本站 /api/proxy 链接，否则为空；
 * - directUrl 用首个候选（A 类优先）签成 /api/dl 直链，供工具模式或 302 直连使用；
 * - 备份只放 A 类候选，避免把不可代理的地址塞进代理回退链。
 */
async function attachPlayProxyTv(env: Env, play: any, base: string): Promise<void> {
  const dash = play?.dash;
  const groups: { key: 'video' | 'audio' | 'dolby' | 'flac'; kind: 'video' | 'audio' }[] = [
    { key: 'video', kind: 'video' },
    { key: 'audio', kind: 'audio' },
    { key: 'dolby', kind: 'audio' },
    { key: 'flac', kind: 'audio' },
  ];
  for (const { key, kind } of groups) {
    const streams = Array.isArray(dash?.[key]) ? dash[key] : [];
    for (const stream of streams) {
      if (!stream || typeof stream !== 'object') continue;
      const id = Number(stream.id);
      stream.qualityShort = BILI_QUALITY_SHORT[id] || '';
      const filename = kind === 'video'
        ? `${base}_${stream.qualityShort || String(stream.id ?? '')}.m4s`
        : `${base}_audio.m4a`;
      const candidates: string[] = [str(stream.baseUrl), ...(Array.isArray(stream.backupUrls) ? stream.backupUrls : [])]
        .filter((item: unknown): item is string => typeof item === 'string' && item !== '');
      const primary = pickTvProxyableUrl(stream);
      const direct = pickTvDirectUrl(stream);
      const backups = candidates.filter((item) => item !== primary && isProxyableTvUrl(item)).slice(0, 3);
      stream.proxyUrl = primary
        ? await signProxyUrl(env, { url: primary, service: 'bilibili', kind, filename, download: true, backups, src: 'tv' })
        : '';
      stream.directUrl = direct
        ? directUrlFromProxyUrl(await signProxyUrl(env, { url: direct, service: 'bilibili', kind, filename, download: true, backups, src: 'tv' }))
        : '';
    }
  }
  // TV playurl 固定返回 durl: []；真出现 mp4 分片时保持上游 URL 原样，不签发代理。
  const durl = Array.isArray(play?.durl) ? play.durl : [];
  for (const entry of durl) {
    if (!entry || typeof entry !== 'object') continue;
    entry.proxyUrl = '';
    entry.directUrl = '';
  }
}

/** 给 DASH 每个流和 durl 每项补 proxyUrl；视频流额外补 qualityShort。 */
async function attachPlayProxy(env: Env, settings: Settings, play: any, base: string, channel: PlayChannel = 'web'): Promise<void> {
  if (channel === 'tv') {
    await attachPlayProxyTv(env, play, base);
    return;
  }
  const biliDirect = settings.bilibili.biliDirect === true;
  const directSetters: Array<(url: string) => void> = [];
  const settersTargets: BiliProxyTarget[] = [];
  const dash = play?.dash;
  const pending: PendingProxy[] = [];
  const groups: { key: 'video' | 'audio' | 'dolby' | 'flac'; kind: 'video' | 'audio' }[] = [
    { key: 'video', kind: 'video' },
    { key: 'audio', kind: 'audio' },
    { key: 'dolby', kind: 'audio' },
    { key: 'flac', kind: 'audio' },
  ];
  for (const { key, kind } of groups) {
    const streams = Array.isArray(dash?.[key]) ? dash[key] : [];
    for (const stream of streams) {
      if (!stream || typeof stream !== 'object') continue;
      const id = Number(stream.id);
      stream.qualityShort = BILI_QUALITY_SHORT[id] || '';
      const streamUrl = str(stream.baseUrl);
      if (streamUrl && /^https:\/\//i.test(streamUrl)) {
        const filename = kind === 'video'
          ? `${base}_${stream.qualityShort || String(stream.id ?? '')}.m4s`
          : `${base}_audio.m4a`;
        pending.push({
          target: {
            url: streamUrl,
            kind,
            filename,
            download: true,
            backups: Array.isArray(stream.backupUrls) ? stream.backupUrls : [],
          },
          assign: (proxyUrl) => {
            stream.proxyUrl = proxyUrl;
            stream.directUrl = '';
          },
        });
        directSetters.push((url) => { stream.directUrl = url; });
        settersTargets.push(pending[pending.length - 1].target);
      } else {
        stream.proxyUrl = '';
        stream.directUrl = '';
      }
    }
  }
  const durl = Array.isArray(play?.durl) ? play.durl : [];
  for (const entry of durl) {
    if (!entry || typeof entry !== 'object') continue;
    const targetUrl = str(entry.url);
    if (targetUrl && /^https:\/\//i.test(targetUrl)) {
      const label = str(play?.qualityLabel) || 'video';
      pending.push({
        target: {
          url: targetUrl,
          kind: 'video',
          filename: `${base}_${label}.mp4`,
          download: true,
          backups: Array.isArray(entry.backupUrls) ? entry.backupUrls : [],
        },
        assign: (proxyUrl) => {
          entry.proxyUrl = proxyUrl;
          entry.directUrl = '';
        },
      });
      directSetters.push((url) => { entry.directUrl = url; });
      settersTargets.push(pending[pending.length - 1].target);
    } else {
      entry.proxyUrl = '';
      entry.directUrl = '';
    }
  }
  if (pending.length === 0) return;
  const urls = await Promise.all(pending.map((entry) => signProxyUrl(env, { ...entry.target, service: 'bilibili' })));
  pending.forEach((entry, index) => entry.assign(urls[index] || ''));
  if (biliDirect) {
    // directUrl 必须是本站 /api/proxy 签名的换路径版本，确保 /api/dl 能验签通过
    const directs = await Promise.all(settersTargets.map(async (target) => {
      const local = await signProxyUrl(env, { ...target, service: 'bilibili' });
      return directUrlFromProxyUrl(local);
    }));
    directSetters.forEach((set, index) => set(directs[index] || ''));
  }
}

async function handlePlayinfo(env: Env, settings: Settings, url: URL): Promise<HandlerResult> {
  const q = url.searchParams;
  // channel 缺省 web：老链路一律走原有逻辑；只有显式 channel=tv 才走「去水印解析」（TV 端 playurl）。
  const channel: PlayChannel = str(q.get('channel')) === 'tv' ? 'tv' : 'web';
  const bvid = str(q.get('bvid')).slice(0, 64);
  const kind = str(q.get('kind')) || 'video';
  const cid = parseRequiredId(q.get('cid'), 'cid');
  const epId = parseOptionalId(q.get('ep_id'), 'ep_id');
  const aid = parseOptionalId(q.get('aid'), 'aid');
  if (channel === 'tv') {
    if (kind === 'bangumi') throw new HttpError('去水印解析暂不支持番剧', 400, 'bad_request');
    if (!aid) throw new HttpError('缺少 aid', 400, 'bad_request');
  }
  if (kind === 'bangumi' && !epId) throw new HttpError('缺少 ep_id', 400, 'bad_request');
  // TV 端以 aid 作为 object_id，不强制要求 bvid；Web 端仍是原来的 bvid 必填。
  if (kind !== 'bangumi' && !bvid && !(channel === 'tv' && aid)) throw new HttpError('缺少 bvid', 400, 'bad_request');

  const formatRaw = str(q.get('format')) || 'dash';
  if (formatRaw !== 'dash' && formatRaw !== 'mp4') {
    throw new HttpError('format 只支持 dash 或 mp4', 400, 'bad_request');
  }
  const format: 'dash' | 'mp4' = formatRaw;
  if (channel === 'tv' && format === 'mp4') {
    throw new HttpError('去水印解析只返回 DASH', 400, 'bad_request');
  }

  let qn: number;
  const qnText = str(q.get('qn'));
  if (!qnText) {
    const configured = Math.trunc(Number(settings.bilibili.defaultQn));
    qn = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_QN;
  } else {
    qn = parseRequiredId(qnText, 'qn');
  }

  const title = str(q.get('title')).slice(0, 200);
  // TV 端不带主站 Cookie（去水印播放地址来自 TV 端接口，游客即可）。
  const cookie = channel === 'tv' ? '' : await getDefaultCookie(env, SERVICE);
  const playParams = {
    bvid: bvid || undefined,
    cid,
    qn,
    kind,
    ep_id: epId,
    format,
    title,
    ...(channel === 'tv' ? { aid, channel } : {}),
  };
  let play: any;
  let viaHome = false;
  try {
    play = await biliPlayinfo(env, cookie, playParams);
  } catch (error) {
    // TV 通道没有家中回退（家中的 relay 不认识 TV 端接口），直接抛原始错误。
    const fallback = channel === 'tv'
      ? null
      : await runWithHomeFallback(env, settings, error, (mode) =>
        callHomePlayinfo(env, { params: playParams, cookieMode: mode }));
    if (!fallback) throw error;
    play = fallback.value;
    viaHome = true;
  }

  // title 只用于文件名，必须 sanitizeFilename。
  const base = sanitizeFilename(title || bvid || `bilibili_${cid}`, `bilibili_${cid}`);
  await attachPlayProxy(env, settings, play, base, channel);
  const videoCount = Array.isArray(play?.dash?.video) ? play.dash.video.length : 0;
  const audioCount = Array.isArray(play?.dash?.audio) ? play.dash.audio.length : 0;
  const durlCount = Array.isArray(play?.durl) ? play.durl.length : 0;
  if (videoCount + audioCount + durlCount === 0) {
    console.warn('bilibili playinfo returned no streams', { bvid, cid, kind, qn, format });
  }
  if (viaHome) play.resolvedBy = 'home';
  return {
    data: play,
    detail: `cid:${cid} bvid:${bvid || '-'} qn:${play?.qn ?? qn} format:${format} streams:${videoCount}/${audioCount}/${durlCount}${viaHome ? ' via:home' : ''}${channel === 'tv' ? ' channel:tv' : ''}`,
  };
}

async function handleSearch(env: Env, url: URL): Promise<HandlerResult> {
  const q = url.searchParams;
  const keyword = str(q.get('keyword')).slice(0, 100);
  if (!keyword) throw new HttpError('请输入搜索关键词', 400, 'bad_request');
  const type = str(q.get('type')) || 'video';
  if (!SEARCH_TYPES.includes(type)) {
    throw new HttpError('type 只支持 video / bangumi / pgc', 400, 'bad_request');
  }
  const page = Math.max(1, Math.trunc(Number(str(q.get('page')) || '1')) || 1);
  const order = str(q.get('order')).slice(0, 20);
  const duration = str(q.get('duration')).slice(0, 20);
  const cookie = await getDefaultCookie(env, SERVICE);
  const data = await biliSearch(env, cookie, {
    keyword,
    type,
    page,
    order: order || undefined,
    duration: duration || undefined,
  });
  return { data, detail: `${type} page:${data?.page ?? page}` };
}

async function handleCollections(env: Env, url: URL): Promise<HandlerResult> {
  const q = url.searchParams;
  const query: Record<string, string | number | undefined> = {};
  for (const key of COLLECTION_KEYS) {
    const value = q.get(key);
    if (value !== null && value !== '') query[key] = value.slice(0, 200);
  }
  if (!query.kind) query.kind = 'season';
  const cookie = await getDefaultCookie(env, SERVICE);
  const data = await biliCollection(env, cookie, query);
  const count = Array.isArray(data?.items)
    ? data.items.length
    : Array.isArray(data?.folders)
      ? data.folders.length
      : Array.isArray(data?.episodes)
        ? data.episodes.length
        : 0;
  return { data, detail: `kind:${str(query.kind)} items:${count}` };
}

async function handleSubtitles(env: Env, settings: Settings, url: URL): Promise<HandlerResult> {
  const q = url.searchParams;
  const aid = parseRequiredId(q.get('aid'), 'aid');
  const cid = parseRequiredId(q.get('cid'), 'cid');
  const bvid = str(q.get('bvid')).slice(0, 32);
  const cookie = await getDefaultCookie(env, SERVICE);
  const result = await biliSubtitles(env, cookie, { aid, cid, bvid: bvid || undefined });
  const rawItems = Array.isArray(result?.items) ? result.items : [];
  const pending: { index: number; target: BiliProxyTarget }[] = [];
  const items = rawItems.map((item: any, index: number) => {
    const targetUrl = str(item?.url);
    if (targetUrl && /^https:\/\//i.test(targetUrl)) {
      pending.push({
        index,
        target: { url: targetUrl, kind: 'file', filename: `${str(item?.lan) || 'subtitle'}.json` },
      });
    }
    return { ...item, proxyUrl: '' };
  });
  const urls = await Promise.all(pending.map((entry) => signProxyUrl(env, { ...entry.target, service: 'bilibili' })));
  pending.forEach((entry, index) => { items[entry.index].proxyUrl = urls[index] || ''; });
  return {
    data: {
      needLogin: Boolean(result?.needLogin),
      loggedIn: Boolean(result?.loggedIn),
      items,
    },
    detail: `cid:${cid} items:${items.length}`,
  };
}

async function handleDanmaku(env: Env, url: URL): Promise<HandlerResult> {
  const cid = parseRequiredId(url.searchParams.get('cid'), 'cid');
  const xml = await biliDanmaku(env, cid);
  return { data: { xml }, detail: `cid:${cid} len:${xml.length}` };
}

// ===== 路由入口 ===== //

export async function handleBilibiliRoutes(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  if (path !== '/api/bilibili' && !path.startsWith('/api/bilibili/')) return null;

  switch (path) {
    case '/api/bilibili/resolve':
      return dispatch('resolve', ['POST'], request, env, ctx, (settings) => handleResolve(request, env, settings));
    case '/api/bilibili/playinfo':
      return dispatch('playinfo', ['GET'], request, env, ctx, (settings) => handlePlayinfo(env, settings, url));
    case '/api/bilibili/search':
      return dispatch('search', ['GET'], request, env, ctx, () => handleSearch(env, url));
    case '/api/bilibili/collections':
      return dispatch('collections', ['GET'], request, env, ctx, () => handleCollections(env, url));
    case '/api/bilibili/subtitles':
      return dispatch('subtitles', ['GET'], request, env, ctx, (settings) => handleSubtitles(env, settings, url));
    case '/api/bilibili/danmaku':
      return dispatch('danmaku', ['GET'], request, env, ctx, () => handleDanmaku(env, url));
    default:
      return null;
  }
}
