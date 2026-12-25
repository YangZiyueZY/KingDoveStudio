import type { Env } from '../env';
import type { Settings } from '../types';
import { BILI_QUALITY_SHORT } from '../types';
import { HttpError, errorResponse, fail, ok, readJson, sanitizeFilename, str } from '../lib/http';
import { signBiliProxyTargets } from '../lib/bili-proxy';
import type { BiliProxyTarget } from '../lib/bili-proxy';
import { recordStat } from '../stats';
import { getDefaultCookie, getSettings } from '../store';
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
async function dispatch(
  action: string,
  methods: string[],
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  handler: RouteHandler,
): Promise<Response> {
  const started = Date.now();
  if (!methods.includes(request.method.toUpperCase())) {
    recordStat(env, ctx, { service: SERVICE, action, ok: false, ms: Date.now() - started, detail: 'method_not_allowed' });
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
      ...(isTask ? { task: { input: taskInput, outcome: result.detail || '' } } : {}),
    });
    return ok(result.data);
  } catch (error) {
    const code = error instanceof HttpError ? error.code : 'internal_error';
    // 服务停用是预期内的拒绝，不计入错误统计、最近活动与检测任务。
    if (code === 'service_disabled') return errorResponse(error);
    const errorMessage = error instanceof Error ? error.message : '未知错误';
    recordStat(env, ctx, {
      service: SERVICE,
      action,
      ok: false,
      ms: Date.now() - started,
      detail: code,
      ...(isTask ? { task: { input: taskInput, errorCode: code, errorMessage } } : {}),
    });
    if (!(error instanceof HttpError)) {
      console.error('Bilibili route error', action, error instanceof Error ? error.message : String(error));
    }
    return errorResponse(error);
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

async function handleResolve(request: Request, env: Env): Promise<HandlerResult> {
  const body = await readJson<Record<string, unknown>>(request);
  const source = (str(body.source) || str(body.url)).slice(0, 2000);
  if (!source) throw new HttpError('请输入视频链接或 BV 号', 400, 'bad_source');
  const cookie = await getDefaultCookie(env, SERVICE);
  const detail = await biliResolve(env, cookie, source);
  const ident = str(detail?.bvid) || (detail?.season_id ? `season:${detail.season_id}` : '');
  return { data: detail, detail: 'kind:' + str(detail?.kind || 'unknown') + (ident ? ' ' + ident : '') };
}

interface PendingProxy {
  target: BiliProxyTarget;
  assign: (proxyUrl: string) => void;
}

/** 给 DASH 每个流和 durl 每项补 proxyUrl；视频流额外补 qualityShort。 */
async function attachPlayProxy(env: Env, settings: Settings, play: any, base: string): Promise<void> {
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
          assign: (proxyUrl) => { stream.proxyUrl = proxyUrl; },
        });
      } else {
        stream.proxyUrl = '';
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
        assign: (proxyUrl) => { entry.proxyUrl = proxyUrl; },
      });
    } else {
      entry.proxyUrl = '';
    }
  }
  if (pending.length === 0) return;
  const urls = await signBiliProxyTargets(env, settings.bilibili.proxyUrl, pending.map((entry) => entry.target));
  pending.forEach((entry, index) => entry.assign(urls[index] || ''));
}

async function handlePlayinfo(env: Env, settings: Settings, url: URL): Promise<HandlerResult> {
  const q = url.searchParams;
  const bvid = str(q.get('bvid')).slice(0, 64);
  const kind = str(q.get('kind')) || 'video';
  const cid = parseRequiredId(q.get('cid'), 'cid');
  const epId = parseOptionalId(q.get('ep_id'), 'ep_id');
  if (kind === 'bangumi' && !epId) throw new HttpError('缺少 ep_id', 400, 'bad_request');
  if (kind !== 'bangumi' && !bvid) throw new HttpError('缺少 bvid', 400, 'bad_request');

  const formatRaw = str(q.get('format')) || 'dash';
  if (formatRaw !== 'dash' && formatRaw !== 'mp4') {
    throw new HttpError('format 只支持 dash 或 mp4', 400, 'bad_request');
  }
  const format = formatRaw;

  let qn: number;
  const qnText = str(q.get('qn'));
  if (!qnText) {
    const configured = Math.trunc(Number(settings.bilibili.defaultQn));
    qn = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_QN;
  } else {
    qn = parseRequiredId(qnText, 'qn');
  }

  const title = str(q.get('title')).slice(0, 200);
  const cookie = await getDefaultCookie(env, SERVICE);
  const play = await biliPlayinfo(env, cookie, {
    bvid: bvid || undefined,
    cid,
    qn,
    kind,
    ep_id: epId,
    format,
    title,
  });

  // title 只用于文件名，必须 sanitizeFilename。
  const base = sanitizeFilename(title || bvid || `bilibili_${cid}`, `bilibili_${cid}`);
  await attachPlayProxy(env, settings, play, base);
  const videoCount = Array.isArray(play?.dash?.video) ? play.dash.video.length : 0;
  const audioCount = Array.isArray(play?.dash?.audio) ? play.dash.audio.length : 0;
  const durlCount = Array.isArray(play?.durl) ? play.durl.length : 0;
  if (videoCount + audioCount + durlCount === 0) {
    console.warn('bilibili playinfo returned no streams', { bvid, cid, kind, qn, format });
  }
  return {
    data: play,
    detail: `cid:${cid} bvid:${bvid || '-'} qn:${play?.qn ?? qn} format:${format} streams:${videoCount}/${audioCount}/${durlCount}`,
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
  const urls = await signBiliProxyTargets(env, settings.bilibili.proxyUrl, pending.map((entry) => entry.target));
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
      return dispatch('resolve', ['POST'], request, env, ctx, () => handleResolve(request, env));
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
