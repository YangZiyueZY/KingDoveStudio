export class HttpError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'bad_request') {
    super(message);
    this.status = status;
    this.code = code;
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

export function fail(message: string, status = 400, code = 'bad_request'): Response {
  return json({ ok: false, error: { code, message } }, { status });
}

export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  let text = '';
  try {
    text = await request.text();
  } catch {
    throw new HttpError('请求体读取失败', 400, 'bad_body');
  }
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError('请求体不是合法的 JSON', 400, 'bad_json');
  }
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) return fail(error.message, error.status, error.code);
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
