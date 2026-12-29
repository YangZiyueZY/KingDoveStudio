export const CORS_EXPOSE_HEADERS = 'Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition, X-Upstream-Status, X-Upstream-Host, X-Op-Id';

export function applyCors(headers: Headers): void {
  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-expose-headers', CORS_EXPOSE_HEADERS);
}

export function preflightResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': 'Range, If-Range, Content-Type',
      'access-control-max-age': '86400',
      'cache-control': 'no-store',
    },
  });
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=utf-8');
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store');
  applyCors(headers);
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function ok<T>(data: T, init: ResponseInit = {}): Response {
  return json({ ok: true, data }, init);
}

export function fail(message: string, status = 400, code = 'bad_request'): Response {
  return json({ ok: false, error: { code, message } }, { status });
}

/** 去掉路径分隔符与控制字符，保留中文与常见符号。与主项目 src/lib/http.ts 保持一致。 */
export function sanitizeFilename(name: string, fallback = 'file'): string {
  const cleaned = (name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}
