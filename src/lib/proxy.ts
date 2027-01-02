import type { Env } from '../env';
import { fail } from './http';
import { recordStat } from '../stats';
import { fetchUpstream, UA_PC } from './upstream';
import { UA_TV } from './bili-tv';
import { clientIpHash, hitRateLimit } from './ratelimit';

function hostMatches(host: string, suffixes: string[]): boolean {
  return suffixes.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}

export function isAllowedProxyHost(host: string, service: string): boolean {
  const h = host.toLowerCase();
  // 网易云只放行音频 CDN（music.126.net，含 m701/p3 等子域）与 music.163.com 系（interface/interface3 均在子域内）：
  // 不再整域放行 163.com / 126.net（会被任意子域当作开放代理入口）。
  if (service === 'netease') return hostMatches(h, ['music.126.net', 'music.163.com', 'interface3.music.163.com']);
  if (service === 'bilibili') {
    return hostMatches(h, [
      'bilivideo.com', 'bilivideo.cn', 'hdslb.com', 'biliimg.com', 'akamaized.net',
      'bilibili.com', 'biliapi.net', 'biliapi.com', 'szbdyd.com', 'b23.tv',
      'mountaintoys.cn', 'acgvideo.com',
    ]);
  }
  return false;
}

/**
 * 302 直连白名单（专用，不复用 isAllowedProxyHost）：
 * 网易云只放行音频 CDN 的 music.126.net；B 站暂不支持直连。
 */
export function isAllowedDirectHost(host: string, service: string): boolean {
  const h = (host || '').toLowerCase();
  if (service === 'netease') return hostMatches(h, ['music.126.net']);
  return false;
}

export function isAllowedImageHost(host: string): boolean {
  // 图片白名单保持原样（含 126.net 整域：网易云封面 p1/p2/p3/p4.music.126.net）。
  return hostMatches(host.toLowerCase(), ['hdslb.com', '126.net', 'biliimg.com', 'bilivideo.com', 'bilivideo.cn']);
}

/** /api/img 限流：每 IP 每分钟 60 次。 */
export const IMAGE_RATE_LIMIT = 60;
export const IMAGE_RATE_WINDOW_SEC = 60;
/** /api/img 响应体上限 8MB：超限中断并回 502，避免大图/无限流占满内存与带宽。 */
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
/** 手动跟随的重定向最大跳数（/api/img 与 /api/proxy 共用，每跳都重新校验主机白名单）。 */
export const PROXY_MAX_REDIRECTS = 3;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface GuardedHopResult {
  /** 非 3xx 的最终响应；失败（网络错误 / 白名单拒绝 / 跳数超限）时为 null。 */
  response: Response | null;
  /** 最终（或失败时最后校验的）主机名。 */
  host: string;
  /** 失败原因，成功为空串；格式与 lastErrorText 既有文案一致。 */
  error: string;
  /** 最近一次上游 HTTP 状态（网络错误为 0）。 */
  status: number;
}

/**
 * 手动跟随重定向（redirect:'manual'）：最多 maxRedirects 跳，每跳都重新校验主机白名单与协议，
 * 避免「白名单域 302 到任意主机」被当作开放代理/SSRF 通道；跨主机时不复用上一条响应的 body。
 */
async function fetchGuardedHops(
  start: URL,
  options: {
    method: string;
    /** 每跳按目标 URL 生成请求头（/api/img 的 Referer 依赖主机）。 */
    headersFor: (url: URL) => Headers;
    timeoutMs: number;
    allow: (host: string) => boolean;
    maxRedirects?: number;
  },
): Promise<GuardedHopResult> {
  const maxRedirects = options.maxRedirects ?? PROXY_MAX_REDIRECTS;
  let current = start;
  let host = start.hostname;
  let status = 0;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let response: Response;
    try {
      response = await fetchUpstream(current.toString(), {
        method: options.method,
        headers: options.headersFor(current),
        redirect: 'manual',
      }, options.timeoutMs);
    } catch {
      return { response: null, host, error: `network:${host}`, status: 0 };
    }
    status = response.status;
    if (!REDIRECT_STATUSES.has(response.status)) return { response, host, error: '', status };
    const location = response.headers.get('location') || '';
    if (response.body) await response.body.cancel().catch(() => undefined);
    if (!location) return { response: null, host, error: `upstream_http_${response.status}:${host}`, status };
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return { response: null, host, error: `upstream_http_${response.status}:${host}`, status };
    }
    if ((next.protocol !== 'https:' && next.protocol !== 'http:') || !options.allow(next.hostname)) {
      return { response: null, host: next.hostname, error: `host_not_allowed:${next.hostname}`, status };
    }
    if (hop === maxRedirects) return { response: null, host: next.hostname, error: `redirect_limit:${host}`, status };
    current = next;
    host = next.hostname;
  }
  return { response: null, host, error: `redirect_limit:${start.hostname}`, status };
}

function contentDisposition(filename: string): string {
  const safe = filename || 'download';
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

/** 浏览器内联播放音频时确保 MIME 正确，否则部分 CDN 返回 octet-stream 会导致浏览器下载而不是打开播放器。 */
function inlineAudioContentType(filename: string): string {
  const ext = (/\.([a-z0-9]{1,6})$/i.exec(filename || '')?.[1] || '').toLowerCase();
  const map: Record<string, string> = {
    mp3: 'audio/mpeg',
    flac: 'audio/flac',
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    aac: 'audio/aac',
    ogg: 'audio/ogg',
    wav: 'audio/wav',
  };
  return map[ext] || '';
}

export interface ProxyFetchTarget {
  url: string;
  service: string;
  kind?: string;
  filename?: string;
  download?: boolean;
  backups?: string[];
  /** 'tv'：TV 端直链，改用 TV UA 且不带 Referer（签名载荷见 sign.ts）。 */
  src?: 'tv';
}

export async function proxyFetch(
  request: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
  target: ProxyFetchTarget,
): Promise<Response> {
  const started = Date.now();
  const action = target.download ? 'download' : 'stream';
  const headers = new Headers();
  // TV 端 DASH 节点（如 *.bilivideo.com:4480）带 Referer 反而 403，且只认 BiliTV UA；
  // 仅 src==='tv' 走这条分支，Web 代理的头保持逐字不变。
  const tvSrc = target.src === 'tv';
  headers.set('user-agent', tvSrc ? UA_TV : UA_PC);
  if (!tvSrc) headers.set('referer', target.service === 'netease' ? 'https://music.163.com/' : 'https://www.bilibili.com/');
  headers.set('accept', '*/*');
  const range = request.headers.get('range');
  if (range) headers.set('range', range);
  // B 站部分 Akamai/COS 节点对无 Range 的整文件 GET 返回 567/拒绝；打包（fetch 无 Range）与单文件下载默认带 bytes=0-。
  else if (target.service === 'bilibili') headers.set('range', 'bytes=0-');
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';

  // 主地址 + backupUrls 依次尝试：B 站会把一部分视频分到 PCDN 节点（如 *.edge.mountaintoys.cn），
  // 这些节点在部分网络/Cloudflare 出口可能不可用；同一个文件的 backupUrls 通常在 bilivideo.com。
  const candidates = [target.url, ...(target.backups || [])].filter((item) => typeof item === 'string' && item);
  let upstream: Response | null = null;
  let lastErrorText = '';
  let lastHost = '';
  let lastUpstreamStatus = 0;
  let opId = '';
  try {
    const rawOp = new URL(request.url).searchParams.get('op') || request.headers.get('x-op-id') || '';
    opId = /^[a-zA-Z0-9_-]{1,64}$/.test(rawOp) ? rawOp : '';
  } catch {
    opId = '';
  }
  for (const candidate of candidates) {
    let candidateUrl: URL;
    try {
      candidateUrl = new URL(candidate);
    } catch {
      continue;
    }
    if (candidateUrl.protocol !== 'https:' && candidateUrl.protocol !== 'http:') continue;
    if (!isAllowedProxyHost(candidateUrl.hostname, target.service)) {
      lastErrorText = `host_not_allowed:${candidateUrl.hostname}`;
      continue;
    }
    // 手动逐跳跟随重定向（≤3 跳），每跳重新校验 isAllowedProxyHost：
    // 避免白名单域 302 到任意主机（审计 M3）。
    const hop = await fetchGuardedHops(candidateUrl, {
      method,
      headersFor: () => headers,
      timeoutMs: 30000,
      allow: (host) => isAllowedProxyHost(host, target.service),
    });
    if (!hop.response) {
      lastErrorText = hop.error;
      lastUpstreamStatus = hop.status;
      lastHost = hop.host;
      continue;
    }
    const response = hop.response;
    if (!response.ok && response.status !== 206) {
      const text = await response.text().catch(() => '');
      lastUpstreamStatus = response.status;
      lastErrorText = `upstream_http_${response.status}:${hop.host}${text ? ':' + text.slice(0, 80) : ''}`;
      lastHost = hop.host;
      continue;
    }
    upstream = response;
    lastHost = hop.host;
    break;
  }
  if (!upstream) {
    recordStat(env, ctx, {
      service: target.service,
      action,
      ok: false,
      ms: Date.now() - started,
      detail: lastErrorText || 'no_upstream',
      opId,
    });
    console.warn('proxy upstream failed', lastErrorText || 'no_upstream');
    let message = '上游直链不可用，请稍后重试或改用其他清晰度';
    const hostNotAllowed = /^host_not_allowed:(.+)$/.exec(lastErrorText);
    const httpFailed = /^upstream_http_(\d+):([^:]+)/.exec(lastErrorText);
    const networkFailed = /^network:(.+)$/.exec(lastErrorText);
    const redirectLoop = /^redirect_limit:(.+)$/.exec(lastErrorText);
    if (hostNotAllowed) message = `上游 CDN 域名不在允许列表（${hostNotAllowed[1]}）`;
    else if (httpFailed) message = `上游 CDN 拒绝访问（HTTP ${httpFailed[1]}，${httpFailed[2]}）`;
    else if (redirectLoop) message = `上游 CDN 重定向次数过多（${redirectLoop[1]}）`;
    else if (networkFailed) message = `上游 CDN 连接失败（${networkFailed[1]}）`;
    const errHeaders = new Headers({
      'x-upstream-status': String(Math.max(0, Math.trunc(lastUpstreamStatus || 0))),
      'x-upstream-host': lastHost || '',
    });
    if (opId) errHeaders.set('x-op-id', opId);
    return fail(message, 502, 'upstream_error', { headers: errHeaders });
  }
  const out = new Headers();
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  if (!target.download && target.kind === 'audio') {
    const inlineType = inlineAudioContentType(target.filename || '');
    if (inlineType) out.set('content-type', inlineType);
  }
  if (upstream.headers.get('content-encoding')) out.delete('content-length');
  if (target.download) out.set('content-disposition', contentDisposition(target.filename || 'download'));
  out.set('cache-control', target.download ? 'private, max-age=0, no-store' : 'private, max-age=300');
  out.set('x-content-type-options', 'nosniff');
  out.set('x-upstream-status', String(upstream.status));
  out.set('x-upstream-host', lastHost);
  if (opId) out.set('x-op-id', opId);

  if (method === 'HEAD' || !upstream.body) {
    recordStat(env, ctx, {
      service: target.service,
      action,
      ok: true,
      ms: Date.now() - started,
      bytes: 0,
      detail: `head:${target.kind || 'file'}:${lastHost}`,
      opId,
    });
    return new Response(null, { status: upstream.status, headers: out });
  }

  // 期望的响应体字节数（用于检测「上游提前断流」）：优先 content-length，其次 content-range 的区间长度。
  // 上游带 content-encoding 时长度不可信（我们会删掉 content-length），此时不校验。
  let expectedBytes = 0;
  if (!upstream.headers.get('content-encoding')) {
    const cl = Number(upstream.headers.get('content-length') || 0);
    if (Number.isFinite(cl) && cl > 0) expectedBytes = cl;
    else {
      const cr = /^bytes\s+(\d+)-(\d+)\/(?:\d+|\*)$/i.exec(String(upstream.headers.get('content-range') || '').trim());
      if (cr) {
        const len = Number(cr[2]) - Number(cr[1]) + 1;
        if (Number.isFinite(len) && len > 0) expectedBytes = len;
      }
    }
  }
  // 流式读取直到上游真正结束才记成功；中断或客户端取消分别记失败，避免 content-length 提前记 ok。
  const reader = upstream.body.getReader();
  const kindLabel = target.kind || 'file';
  let bytesSent = 0;
  let finished = false;
  const markDone = (okFlag: boolean, detailPrefix: string) => {
    if (finished) return;
    finished = true;
    recordStat(env, ctx, {
      service: target.service,
      action,
      ok: okFlag,
      ms: Date.now() - started,
      bytes: bytesSent,
      detail: okFlag ? `${kindLabel}:${lastHost}` : `${detailPrefix}:${lastHost}:${bytesSent}`,
      opId,
    });
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          // 上游提前结束（常见于 CDN / 长连接被中间层掐断）：不应静默当成功，否则客户端会拿到截断文件。
          if (expectedBytes > 0 && bytesSent < expectedBytes) {
            markDone(false, 'stream_truncated');
            controller.error(new Error('upstream stream truncated'));
            return;
          }
          markDone(true, '');
          controller.close();
          return;
        }
        if (value) {
          bytesSent += value.byteLength;
          controller.enqueue(value);
        }
      } catch (err) {
        markDone(false, 'stream_abort');
        controller.error(err);
      }
    },
    cancel(reason) {
      // 客户端主动取消流（切歌、关页面、下载器断开等）：单独标为 cancelled，不计入服务失败。
      if (!finished) {
        finished = true;
        recordStat(env, ctx, {
          service: target.service,
          action,
          ok: false,
          outcome: 'cancelled',
          ms: Date.now() - started,
          bytes: bytesSent,
          detail: `stream_cancel:${lastHost}:${bytesSent}`,
          opId,
        });
      }
      return reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(stream, { status: upstream.status, headers: out });
}

/**
 * /api/img：图片代理。
 * - 每 IP 每分钟 60 次限流（bucket 只含 IP 哈希）；
 * - 手动跟随重定向（≤3 跳），每跳重新校验 isAllowedImageHost（审计 M2）；
 * - 响应体上限 8MB（先看 content-length，再逐块计数），超限中断并回 502。
 */
export async function imageFetch(request: Request, env: Env, ctx: ExecutionContext | undefined, rawUrl: string): Promise<Response> {
  void ctx;
  const ipHash = await clientIpHash(request);
  const limit = await hitRateLimit(env, 'img:' + ipHash, IMAGE_RATE_LIMIT, IMAGE_RATE_WINDOW_SEC);
  if (!limit.ok) {
    return fail('请求过于频繁，请稍后再试', 429, 'rate_limited', {
      headers: { 'retry-after': String(limit.retryAfter), 'cache-control': 'no-store' },
    });
  }
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return fail('缺少合法的 url 参数', 400, 'bad_url');
  }
  if ((target.protocol !== 'https:' && target.protocol !== 'http:') || !isAllowedImageHost(target.hostname)) {
    return fail('图片域名不在允许列表内', 403, 'host_not_allowed');
  }
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
  const hop = await fetchGuardedHops(target, {
    method,
    headersFor: (url) => new Headers({
      'user-agent': UA_PC,
      'accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      'referer': url.hostname.endsWith('126.net') ? 'https://music.163.com/' : 'https://www.bilibili.com/',
    }),
    timeoutMs: 15000,
    allow: isAllowedImageHost,
  });
  const upstream = hop.response;
  if (!upstream) {
    if (hop.error.startsWith('host_not_allowed:')) return fail('图片域名不在允许列表内', 403, 'host_not_allowed');
    return fail('图片获取失败', 502, 'image_failed');
  }
  const type = upstream.headers.get('content-type') || '';
  if (!upstream.ok || !type.startsWith('image/')) {
    if (upstream.body) await upstream.body.cancel().catch(() => undefined);
    return fail('图片获取失败', 502, 'image_failed');
  }
  const out = new Headers({
    'content-type': type,
    'cache-control': 'public, max-age=86400',
    'x-content-type-options': 'nosniff',
  });
  if (method === 'HEAD' || !upstream.body) {
    const length = upstream.headers.get('content-length');
    if (length) out.set('content-length', length);
    return new Response(null, { status: 200, headers: out });
  }
  // 响应体上限：content-length 预检。
  const declared = Number(upstream.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > IMAGE_MAX_BYTES) {
    await upstream.body.cancel().catch(() => undefined);
    return fail('图片体积过大', 502, 'image_too_large');
  }
  // 无 content-length 或声明不实时逐块计数，超限中断。
  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > IMAGE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return fail('图片体积过大', 502, 'image_too_large');
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return fail('图片获取失败', 502, 'image_failed');
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  out.set('content-length', String(total));
  return new Response(merged, { status: 200, headers: out });
}
