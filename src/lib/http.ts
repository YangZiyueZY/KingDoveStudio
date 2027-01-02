export class HttpError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(message: string, status = 400, code = 'bad_request', details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function ok<T>(data: T, init: ResponseInit = {}): Response {
  return json({ ok: true, data }, init);
}

export function fail(message: string, status = 400, code = 'bad_request', init: ResponseInit = {}): Response {
  return json({ ok: false, error: { code, message } }, { ...init, status });
}

/** JSON 请求体字节上限（默认 64KB）：防止未鉴权 JSON POST 入口被大体积请求打爆内存/CPU。 */
export const JSON_BODY_MAX_BYTES = 64 * 1024;
/** 解析任务诊断采样（captureTaskInput）只读前 2KB，避免为统计再读一遍完整请求体。 */
export const CAPTURE_INPUT_MAX_BYTES = 2048;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function mergeChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * 读取请求体文本（字节计数，不依赖 content-length）：最多 maxBytes 字节。
 * strict=false 时超限就停读、cancel 余流并返回已读部分；strict=true 时抛 413 payload_too_large。
 */
async function readBodyText(request: Request, maxBytes: number, strict: boolean): Promise<string> {
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 0) || JSON_BODY_MAX_BYTES);
  if (strict) {
    const declared = Number(request.headers.get('content-length') || '');
    if (Number.isFinite(declared) && declared > limit) {
      try { await request.body?.cancel(); } catch { /* 忽略取消失败 */ }
      throw new HttpError('请求体过大（上限 ' + Math.round(limit / 1024) + 'KB）', 413, 'payload_too_large');
    }
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      if (total + value.byteLength > limit) {
        if (strict) {
          try { await reader.cancel(); } catch { /* 忽略取消失败 */ }
          throw new HttpError('请求体过大（上限 ' + Math.round(limit / 1024) + 'KB）', 413, 'payload_too_large');
        }
        // 非严格模式：只截取放得下的字节，然后放弃余流。
        const room = limit - total;
        if (room > 0) chunks.push(value.subarray(0, room));
        total = limit;
        try { await reader.cancel(); } catch { /* 忽略取消失败 */ }
        break;
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError('请求体读取失败', 400, 'bad_body');
  }
  if (!total) return '';
  return decoder.decode(mergeChunks(chunks, total));
}

/**
 * 读取请求体文本，最多 maxBytes 字节；content-length 预检 + 读取计数。
 * 超限时取消余流并抛 HttpError(413, 'payload_too_large')。
 */
export async function readTextLimited(request: Request, maxBytes = JSON_BODY_MAX_BYTES): Promise<string> {
  return readBodyText(request, maxBytes, true);
}

/**
 * 只读请求体前 maxBytes 字节并 cancel 余流，超限不报错（用于 captureTaskInput 这类诊断采样）。
 */
export async function readTextPrefix(request: Request, maxBytes = CAPTURE_INPUT_MAX_BYTES): Promise<string> {
  return readBodyText(request, maxBytes, false);
}

export async function readJson<T = Record<string, unknown>>(request: Request, maxBytes = JSON_BODY_MAX_BYTES): Promise<T> {
  const text = await readTextLimited(request, maxBytes);
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError('请求体不是合法的 JSON', 400, 'bad_json');
  }
}

/**
 * 同源校验：跨站 Sec-Fetch-Site 或 Origin 与请求源不一致时返回 true（表示拒绝）。
 * 逻辑与 routes/client-errors.ts 的同名函数一致；公开遥测入口（visit / client-error / feedback）共用一套规则。
 */
export function isCrossSiteTelemetryRequest(request: Request, url: URL): boolean {
  if ((request.headers.get('sec-fetch-site') || '').toLowerCase() === 'cross-site') return true;
  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    const originUrl = new URL(origin);
    if (originUrl.origin === url.origin) return false;
    // Cloudflare 代理或本地 http/https 差异时兜底比较 host
    return originUrl.host !== url.host;
  } catch {
    return true;
  }
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    const headers: Record<string, string> = {};
    if (error.details) {
      if (typeof error.details.upstreamStatus === 'number') headers['x-upstream-status'] = String(error.details.upstreamStatus);
      if (typeof error.details.upstreamHost === 'string') headers['x-upstream-host'] = error.details.upstreamHost;
    }
    return json({ ok: false, error: Object.assign({ code: error.code, message: error.message }, error.details ? { details: error.details } : {}) }, { status: error.status, headers });
  }
  const message = error instanceof Error ? error.message : String(error);
  return fail(message || '服务器内部错误', 500, 'internal_error');
}

export function requireMethod(request: Request, methods: string[]): void {
  if (!methods.includes(request.method.toUpperCase())) {
    throw new HttpError('请求方法不允许', 405, 'method_not_allowed');
  }
}

export function str(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback;
  return String(value).trim();
}

export function int(value: unknown, fallback = 0): number {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
}

/** 去掉路径分隔符与控制字符，保留中文与常见符号。 */
export function sanitizeFilename(name: string, fallback = 'file'): string {
  const cleaned = (name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
