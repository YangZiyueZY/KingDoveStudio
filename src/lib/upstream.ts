export const UA_PC =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export async function fetchUpstream(url: string, init: RequestInit = {}, timeoutMs = 20000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: init.signal ?? controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function getSetCookies(headers: Headers): string[] {
  // EdgeOne relay 会用一个自定义头回传完整的 Set-Cookie 数组（部分运行时/网关只保留第一个）。
  const relayList = headers.get('x-bili-set-cookie');
  if (relayList) {
    try {
      const parsed = JSON.parse(decodeURIComponent(relayList));
      if (Array.isArray(parsed)) {
        const cookies = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
        if (cookies.length > 0) return cookies;
      }
    } catch (error) {
      // 解析失败则回退到标准 Set-Cookie
    }
  }
  const anyHeaders = headers as unknown as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') return anyHeaders.getSetCookie();
  const raw = headers.get('set-cookie');
  return raw ? [raw] : [];
}

export function applySetCookies(target: Record<string, string>, headers: Headers): void {
  for (const line of getSetCookies(headers)) {
    const first = line.split(';')[0] || '';
    const idx = first.indexOf('=');
    if (idx <= 0) continue;
    const key = first.slice(0, idx).trim();
    const value = first.slice(idx + 1).trim();
    if (key && value) target[key] = value;
  }
}

export async function readJsonResponse<T = any>(response: Response): Promise<T> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`上游返回的不是 JSON（HTTP ${response.status}）：${text.slice(0, 120)}`);
  }
}
