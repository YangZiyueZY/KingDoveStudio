export function parseCookieString(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const text = (raw || '').trim();
  if (!text) return out;
  const parts = text.includes(';') ? text.split(';') : text.split(/\r?\n/);
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key && value) out[key] = value;
  }
  return out;
}

export function cookieString(map: Record<string, string>): string {
  return Object.entries(map)
    .filter(([k, v]) => k && v)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

export function parseCookieHeader(header: string | null): Record<string, string> {
  return parseCookieString(header || '');
}

export function maskValue(value: string): string {
  if (!value) return '';
  if (value.length <= 12) return value.slice(0, 2) + '***';
  return value.slice(0, 6) + '...' + value.slice(-4);
}
