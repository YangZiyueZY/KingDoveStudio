import type { Env } from '../env';
import { HttpError, str } from '../lib/http';
import { fetchUpstream } from '../lib/upstream';

/**
 * 汽水音乐外部直链接口（第三方卡密网关）。
 * 只在 Worker 服务端调用：地址与卡密来自 env 的 SODA_API_URL / SODA_API_KEY，代码里不写死。
 * 上游 HTTP 状态码恒为 200，成败只能看响应体语义，所以这里完全不看 status。
 */

/** 汽水音乐 vid，形如 v10ad6g50000da5sbdfog65llf93093g。 */
export const SODA_VID_RE = /^v[0-9A-Za-z]{10,64}$/;

export const SODA_BAD_VID_MESSAGE = 'vid 格式不对：汽水音乐 vid 以 v 开头，例如 v10ad6g50000da5sbdfog65llf93093g';

/** 上游请求超时（毫秒）。 */
export const SODA_TIMEOUT_MS = 15000;

export interface SodaTierMeta {
  /** 面向用户的中文音质标签。 */
  label: string;
  /** 落盘扩展名（实测 original/lossless 是 fLaC 文件头，其余是 ftyp MP4 容器）。 */
  ext: string;
}

/** 上游 quality → 中文标签与扩展名；上游按高→低返回，这里只做映射不改顺序。 */
export const SODA_QUALITY_TIERS: Record<string, SodaTierMeta> = {
  original: { label: '原始音质', ext: 'flac' },
  lossless: { label: '无损音质', ext: 'flac' },
  highest: { label: '极高音质', ext: 'm4a' },
  higher: { label: '较高音质', ext: 'm4a' },
  medium: { label: '标准音质', ext: 'm4a' },
  low: { label: '流畅音质', ext: 'm4a' },
};

/** 未知档位：标签用上游原样字符串，扩展名按 MP4 容器（m4a）处理。 */
export function sodaTierOf(quality: string): SodaTierMeta {
  const known = SODA_QUALITY_TIERS[quality];
  if (known) return known;
  return { label: quality, ext: 'm4a' };
}

/** 上游返回的单个档位（按上游顺序）。 */
export interface SodaUpstreamItem {
  quality: string;
  url: string;
}

export interface SodaUpstreamConfig {
  apiKey: string;
  apiUrl: string;
}

/** 校验 vid；非法或为空直接 400 bad_vid（调用方必须在扣配额之前调用）。 */
export function assertSodaVid(raw: unknown): string {
  const vid = str(raw);
  if (!vid || !SODA_VID_RE.test(vid)) throw new HttpError(SODA_BAD_VID_MESSAGE, 400, 'bad_vid');
  return vid;
}

/** 读取上游配置：卡密与地址任一缺失 → 503 soda_not_configured。 */
export function readSodaConfig(env: Env): SodaUpstreamConfig {
  const apiKey = str(env.SODA_API_KEY);
  const apiUrl = str(env.SODA_API_URL);
  if (!apiKey || !apiUrl) {
    throw new HttpError('汽水音乐服务未配置（缺少 SODA_API_KEY / SODA_API_URL）', 503, 'soda_not_configured');
  }
  let parsed: URL;
  try {
    parsed = new URL(apiUrl);
  } catch {
    throw new HttpError('汽水音乐服务未配置（缺少 SODA_API_KEY / SODA_API_URL）', 503, 'soda_not_configured');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HttpError('汽水音乐服务未配置（缺少 SODA_API_KEY / SODA_API_URL）', 503, 'soda_not_configured');
  }
  return { apiKey, apiUrl: parsed.toString() };
}

/**
 * 调用上游拉取直链：GET {SODA_API_URL}?songid=<vid>&platform=qs，请求头 Authorization: bearer <卡密>。
 * 响应体语义（不看 HTTP 状态码）：
 * · 空（或全空白）→ 卡密不可用：502 soda_auth
 * · 不是 JSON → 502 soda_error
 * · {"msg":"..."} → 400 soda_bad_param（message 用上游原文）
 * · {"url":[...],"ekey":""} → 成功；url 为空数组表示该曲目暂无可用直链（返回空数组，不报错）
 * 返回项按上游顺序（高→低）。错误信息里绝不带上游地址或卡密。
 */
export async function fetchSodaUrls(env: Env, vid: string): Promise<SodaUpstreamItem[]> {
  const { apiKey, apiUrl } = readSodaConfig(env);
  const target = new URL(apiUrl);
  target.searchParams.set('songid', vid);
  target.searchParams.set('platform', 'qs');
  let response: Response;
  try {
    response = await fetchUpstream(
      target.toString(),
      {
        method: 'GET',
        headers: { authorization: `bearer ${apiKey}`, accept: 'application/json, text/plain, */*' },
      },
      SODA_TIMEOUT_MS,
    );
  } catch {
    throw new HttpError('请求外部汽水接口超时或网络异常', 502, 'soda_error');
  }
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  // 上游恒为 200：响应体空（或全空白）代表卡密不可用或已过期。
  if (!text.trim()) {
    throw new HttpError('外部汽水接口鉴权失败（卡密不可用或已过期）', 502, 'soda_auth');
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // 带上状态码与响应片段，便于排查上游返回了 HTML / 拦截页之类的情况；URL 一律打码。
    const snippet = text.replace(/https?:\/\/\S+/gi, '<url>').replace(/\s+/g, ' ').trim().slice(0, 120);
    throw new HttpError(
      '外部汽水接口返回了无法解析的数据（HTTP ' + response.status + '，响应：' + snippet + '）',
      502,
      'soda_error',
    );
  }
  const record = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  const msg = str(record.msg);
  if (msg) throw new HttpError(msg, 400, 'soda_bad_param');
  const list = Array.isArray(record.url) ? record.url : [];
  const items: SodaUpstreamItem[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const url = str(entry.url);
    if (!url) continue;
    items.push({ quality: str(entry.quality) || 'unknown', url });
  }
  return items;
}
