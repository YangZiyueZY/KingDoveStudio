import type { Env } from '../env';
import { fail } from './http';
import { recordStat } from '../stats';
import { fetchUpstream, UA_PC } from './upstream';
import { UA_TV } from './bili-tv';

function hostMatches(host: string, suffixes: string[]): boolean {
  return suffixes.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}

export function isAllowedProxyHost(host: string, service: string): boolean {
  const h = host.toLowerCase();
  if (service === 'netease') return hostMatches(h, ['music.126.net', '126.net', 'music.163.com', '163.com']);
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
  return hostMatches(host.toLowerCase(), ['hdslb.com', '126.net', 'biliimg.com', 'bilivideo.com', 'bilivideo.cn']);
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
    try {
      const response = await fetchUpstream(candidateUrl.toString(), { method, headers, redirect: 'follow' }, 30000);
      if (!response.ok && response.status !== 206) {
        const text = await response.text().catch(() => '');
        lastUpstreamStatus = response.status;
        lastErrorText = `upstream_http_${response.status}:${candidateUrl.hostname}${text ? ':' + text.slice(0, 80) : ''}`;
        lastHost = candidateUrl.hostname;
        continue;
      }
      upstream = response;
      lastHost = candidateUrl.hostname;
      break;
    } catch {
      lastErrorText = `network:${candidateUrl.hostname}`;
      lastUpstreamStatus = 0;
      lastHost = candidateUrl.hostname;
      continue;
    }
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
    if (hostNotAllowed) message = `上游 CDN 域名不在允许列表（${hostNotAllowed[1]}）`;
    else if (httpFailed) message = `上游 CDN 拒绝访问（HTTP ${httpFailed[1]}，${httpFailed[2]}）`;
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

export async function imageFetch(request: Request, env: Env, ctx: ExecutionContext | undefined, rawUrl: string): Promise<Response> {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return fail('缺少合法的 url 参数', 400, 'bad_url');
  }
  if ((target.protocol !== 'https:' && target.protocol !== 'http:') || !isAllowedImageHost(target.hostname)) {
    return fail('图片域名不在允许列表内', 403, 'host_not_allowed');
  }
  const headers = new Headers({
    'user-agent': UA_PC,
    'accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'referer': target.hostname.endsWith('126.net') ? 'https://music.163.com/' : 'https://www.bilibili.com/',
  });
  const upstream = await fetchUpstream(target.toString(), { method: 'GET', headers, redirect: 'follow' }, 15000);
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
  const length = upstream.headers.get('content-length');
  if (length) out.set('content-length', length);
  return new Response(upstream.body, { status: 200, headers: out });
}
