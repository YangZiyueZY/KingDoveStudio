import type { Env } from './env';
import { applyCors, fail } from './http';
import { reportStat } from './report';
import { parseAllowedTarget, secretOf, verifyProxyRequest } from './sign';

const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function contentDisposition(filename: string): string {
  const safe = filename || 'download';
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

async function fetchUpstream(url: string, init: RequestInit = {}, timeoutMs = 30000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: init.signal ?? controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function applyObsHeaders(out: Headers, url: URL, upstreamStatus?: number, host?: string): void {
  if (upstreamStatus !== undefined) out.set('x-upstream-status', String(upstreamStatus));
  if (host) out.set('x-upstream-host', host);
  const op = url.searchParams.get('op') || '';
  if (op && /^[a-zA-Z0-9_-]{1,64}$/.test(op)) out.set('x-op-id', op);
}

function streamWithStats(
  body: ReadableStream<Uint8Array>,
  onDone: (bytes: number) => void,
  onAbort: (bytes: number, reason: string) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  let finished = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          onDone(total);
          controller.close();
          return;
        }
        if (value && value.byteLength) total += value.byteLength;
        controller.enqueue(value);
      } catch (error) {
        if (!finished) {
          finished = true;
          onAbort(total, 'stream_abort');
        }
        controller.error(error);
      }
    },
    cancel() {
      if (!finished) {
        finished = true;
        onAbort(total, 'client_cancel');
      }
      return reader.cancel().catch(() => undefined);
    },
  });
}

/** 校验签名 → 白名单 → 逐候选（主地址 + backupUrls）转发，支持 Range 与跨域读取。 */
export async function handleProxy(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response> {
  const secret = secretOf(env);
  if (!secret) return fail('B 站下载代理未配置共享密钥', 503, 'not_configured');
  const target = await verifyProxyRequest(secret, url);
  if (!target) return fail('代理链接无效或已过期', 403, 'bad_signature');

  const started = Date.now();
  const action = target.download ? 'download' : 'stream';
  const headers = new Headers();
  headers.set('user-agent', UA_PC);
  headers.set('referer', 'https://www.bilibili.com/');
  headers.set('accept', '*/*');
  const range = request.headers.get('range');
  if (range) headers.set('range', range);
  // B 站部分 Akamai/COS 节点对无 Range 的整文件 GET 返回 567/拒绝；默认带 bytes=0-。
  else headers.set('range', 'bytes=0-');
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';

  const candidates = [target.url, ...target.backups].filter((item) => typeof item === 'string' && item);
  let upstream: Response | null = null;
  let lastErrorText = '';
  let lastHost = '';
  let lastUpstreamHttp = 0;
  for (const candidate of candidates) {
    const candidateUrl = parseAllowedTarget(candidate);
    if (!candidateUrl) {
      lastErrorText = 'host_not_allowed';
      continue;
    }
    try {
      const response = await fetchUpstream(candidateUrl.toString(), { method, headers, redirect: 'follow' }, 30000);
      if (!response.ok && response.status !== 206) {
        const text = await response.text().catch(() => '');
        lastUpstreamHttp = response.status;
        lastErrorText = `upstream_http_${response.status}:${candidateUrl.hostname}${text ? ':' + text.slice(0, 80) : ''}`;
        lastHost = candidateUrl.hostname;
        continue;
      }
      upstream = response;
      lastHost = candidateUrl.hostname;
      lastUpstreamHttp = response.status;
      break;
    } catch {
      lastUpstreamHttp = 0;
      lastErrorText = `network:${candidateUrl.hostname}`;
      lastHost = candidateUrl.hostname;
      continue;
    }
  }
  if (!upstream) {
    reportStat(env, ctx, { action, ok: false, ms: Date.now() - started, bytes: 0, detail: lastErrorText || 'no_upstream' });
    console.warn('bili proxy upstream failed', lastErrorText || 'no_upstream');
    let message = '上游直链不可用，请稍后重试或改用其他清晰度';
    const hostNotAllowed = /^host_not_allowed$/.test(lastErrorText);
    const httpFailed = /^upstream_http_(\d+):([^:]+)/.exec(lastErrorText);
    const networkFailed = /^network:(.+)$/.exec(lastErrorText);
    if (hostNotAllowed) message = '上游 CDN 域名不在允许列表';
    else if (httpFailed) message = `上游 CDN 拒绝访问（HTTP ${httpFailed[1]}，${httpFailed[2]}）`;
    else if (networkFailed) message = `上游 CDN 连接失败（${networkFailed[1]}）`;
    const errRes = fail(message, 502, 'upstream_error');
    applyCors(errRes.headers);
    applyObsHeaders(errRes.headers, url, lastUpstreamHttp, lastHost);
    return errRes;
  }

  const out = new Headers();
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  if (upstream.headers.get('content-encoding')) out.delete('content-length');
  if (target.download) out.set('content-disposition', contentDisposition(target.filename || 'download'));
  out.set('cache-control', 'private, max-age=0, no-store');
  out.set('x-content-type-options', 'nosniff');
  applyCors(out);
  applyObsHeaders(out, url, lastUpstreamHttp, lastHost);

  if (method === 'HEAD') {
    if (upstream.body) await upstream.body.cancel().catch(() => undefined);
    reportStat(env, ctx, { action, ok: true, ms: Date.now() - started, bytes: 0, detail: `head:${lastHost}` });
    return new Response(null, { status: upstream.status, headers: out });
  }

  const body = upstream.body;
  if (!body) {
    reportStat(env, ctx, { action, ok: true, ms: Date.now() - started, bytes: 0, detail: `${target.kind || 'file'}:${lastHost}` });
    return new Response(null, { status: upstream.status, headers: out });
  }

  // 响应头发出不再提前记成功；流结束才记成功，中断/取消记失败并带实际字节数。
  const tracked = streamWithStats(
    body,
    (bytes) => {
      reportStat(env, ctx, { action, ok: true, ms: Date.now() - started, bytes, detail: `${target.kind || 'file'}:${lastHost}` });
    },
    (bytes, reason) => {
      reportStat(env, ctx, { action, ok: false, ms: Date.now() - started, bytes, detail: `${reason}:${lastHost}:${bytes}` });
    },
  );
  return new Response(tracked, { status: upstream.status, headers: out });
}