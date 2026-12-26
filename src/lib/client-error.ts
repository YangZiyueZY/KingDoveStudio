// 前端错误日志字段校验/截断公共辅助：公开路由（routes/client-errors.ts）、
// Stats DO（durable/stats.ts）与管理员接口共用同一套限制。

export const CLIENT_ERROR_KINDS = ['js', 'promise', 'resource', 'module', 'startup', 'manual'] as const;
export type ClientErrorKind = (typeof CLIENT_ERROR_KINDS)[number];

export const CLIENT_ERROR_MAX_BODY_BYTES = 16 * 1024;
export const CLIENT_ERROR_MESSAGE_MAX = 500;
export const CLIENT_ERROR_SOURCE_MAX = 300;
export const CLIENT_ERROR_STACK_MAX = 3000;
export const CLIENT_ERROR_PAGE_MAX = 300;
export const CLIENT_ERROR_UA_MAX = 300;
export const CLIENT_ERROR_APP_MAX = 80;
export const CLIENT_ERROR_MODE_MAX = 16;
export const CLIENT_ERROR_LINE_MAX = 99999;
export const CLIENT_ERROR_LIMIT_DEFAULT = 100;
export const CLIENT_ERROR_LIMIT_MAX = 300;
export const CLIENT_ERROR_KEEP = 1000;

/** device 白名单字段与各自截断长度（其余字段一律忽略）。 */
export const CLIENT_ERROR_DEVICE_FIELDS: readonly { key: string; max: number }[] = [
  { key: 'platform', max: 80 },
  { key: 'language', max: 40 },
  { key: 'screen', max: 40 },
  { key: 'viewport', max: 40 },
  { key: 'dpr', max: 16 },
  { key: 'cores', max: 16 },
  { key: 'memory', max: 16 },
  { key: 'online', max: 8 },
  { key: 'features', max: 500 },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VISITOR_HEX_RE = /^[0-9a-f]{16,64}$/i;

/** 去控制字符并截断；multiline=true 时保留换行（用于 stack），其余空白折叠为单个空格。 */
export function cleanClientErrorText(value: unknown, max: number, multiline = false): string {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number' || typeof value === 'boolean') text = String(value);
  if (!text) return '';
  if (multiline) {
    text = text
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  } else {
    text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ');
  }
  return text.trim().slice(0, max);
}

/** line/col 等整数字段：非数字归 0，夹取 0..max。 */
export function clampClientErrorInt(value: unknown, max = CLIENT_ERROR_LINE_MAX): number {
  const n = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(0, Math.trunc(n)));
}

/** 只保留白名单 device 字段，全部字符串化并截断；非对象（含数组）返回 {}。 */
export function cleanClientErrorDevice(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  const input = value as Record<string, unknown>;
  for (const field of CLIENT_ERROR_DEVICE_FIELDS) {
    if (!(field.key in input)) continue;
    const text = cleanClientErrorText(input[field.key], field.max);
    if (text) out[field.key] = text;
  }
  return out;
}

/** page 只保留路径 + hash：去掉 URL 查询串（问号到 hash 之间），保留 hash 原文。 */
export function cleanClientErrorPage(value: unknown): string {
  const text = cleanClientErrorText(value, CLIENT_ERROR_PAGE_MAX);
  if (!text) return '';
  const hashAt = text.indexOf('#');
  const beforeHash = hashAt >= 0 ? text.slice(0, hashAt) : text;
  const hash = hashAt >= 0 ? text.slice(hashAt) : '';
  const queryAt = beforeHash.indexOf('?');
  const path = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  return (path + hash).slice(0, CLIENT_ERROR_PAGE_MAX);
}

/** kind 白名单校验：不在白名单返回 null。 */
export function normalizeClientErrorKind(value: unknown): ClientErrorKind | null {
  const kind = cleanClientErrorText(value, 20).toLowerCase();
  return (CLIENT_ERROR_KINDS as readonly string[]).includes(kind) ? (kind as ClientErrorKind) : null;
}

/** mode 归一化：'legacy' 保持；'modern'、前端历史值 'module' 与缺省/其他值统一为 'modern'。 */
export function normalizeClientErrorMode(value: unknown): 'modern' | 'legacy' {
  return cleanClientErrorText(value, CLIENT_ERROR_MODE_MAX).toLowerCase() === 'legacy' ? 'legacy' : 'modern';
}

/** visitor 允许标准 UUID 或 16–64 位十六进制；仅在存在时参与哈希。 */
export function isClientErrorVisitorId(value: string): boolean {
  return UUID_RE.test(value) || VISITOR_HEX_RE.test(value);
}

/** DO / 管理员接口的 limit：默认 100，夹取 1..300。 */
export function clampClientErrorLimit(value: unknown): number {
  const n = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number.parseInt(value, 10)
      : Number.NaN;
  if (!Number.isFinite(n)) return CLIENT_ERROR_LIMIT_DEFAULT;
  return Math.min(CLIENT_ERROR_LIMIT_MAX, Math.max(1, Math.trunc(n)));
}
