// 前端错误日志字段校验/截断公共辅助：公开路由（routes/client-errors.ts）、
// Stats DO（durable/stats.ts）与管理员接口共用同一套限制。

import { sanitizeTextSecrets } from './redact';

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

export const CLIENT_ERROR_BATCH_MAX_BODY_BYTES = 48 * 1024;
export const CLIENT_ERROR_BATCH_MAX_EVENTS = 20;
export const CLIENT_ERROR_CONTEXT_MAX_BYTES = 4096;
export const CLIENT_ERROR_V2_CATEGORIES = ['exception', 'api_error', 'download_error', 'resource_error', 'capability_error', 'feedback', 'telemetry'] as const;
export const CLIENT_ERROR_V2_SEVERITIES = ['fatal', 'error', 'warn', 'info'] as const;
export const CLIENT_ERROR_V2_OUTCOMES = ['failed_unrecovered', 'recovered', 'cancelled', 'triggered_unverified'] as const;
export type ClientErrorCategory = (typeof CLIENT_ERROR_V2_CATEGORIES)[number];
export type ClientErrorSeverity = (typeof CLIENT_ERROR_V2_SEVERITIES)[number];
export type ClientErrorOutcome = (typeof CLIENT_ERROR_V2_OUTCOMES)[number];

export interface ClientErrorV2Fields {
  schema_v: number;
  category: string;
  severity: string;
  dedup_key: string;
  repeat_count: number;
  first_ts: number;
  operation_id: string;
  trace_id: string;
  session_id: string;
  stage: string;
  service: string;
  action: string;
  save_mode: string;
  channel: string;
  http_status: number;
  biz_code: string | number;
  upstream_http: number;
  target_host: string;
  final_host: string;
  edge_colo: string;
  country: string;
  outcome: string;
  app_build: string;
  context: Record<string, unknown>;
}

const CLEAN_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const HOST_RE = /^[a-zA-Z0-9.-]{1,120}$/;

export function cleanClientErrorId(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return CLEAN_ID_RE.test(text) ? text : '';
}

/** 严格域名清洗：只允许字母数字点横线，拒绝 /?=:% 空格等一切参数注入。 */
export function cleanClientErrorHost(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.trim().toLowerCase();
  if (!HOST_RE.test(text) || text.startsWith('.') || text.endsWith('.') || text.includes('..')) return '';
  return text;
}

export function clampClientErrorHttp(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return 0;
  return Math.min(999, Math.max(0, Math.trunc(n)));
}

export function cleanClientErrorBizCode(value: unknown): string | number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : '';
  if (typeof value === 'string') return cleanClientErrorText(value, 40);
  return '';
}

export function normalizeClientErrorCategory(value: unknown): string {
  const text = cleanClientErrorText(value, 32).toLowerCase();
  return (CLIENT_ERROR_V2_CATEGORIES as readonly string[]).includes(text) ? text : '';
}

export function normalizeClientErrorSeverity(value: unknown): string {
  const text = cleanClientErrorText(value, 16).toLowerCase();
  return (CLIENT_ERROR_V2_SEVERITIES as readonly string[]).includes(text) ? text : '';
}

export function normalizeClientErrorOutcome(value: unknown): string {
  const text = cleanClientErrorText(value, 32).toLowerCase();
  return (CLIENT_ERROR_V2_OUTCOMES as readonly string[]).includes(text) ? text : '';
}

function cleanNumberField(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** context 白名单清洗：序列化总大小 ≤4KB，超出时逐步裁掉可选子字段，绝不抛错。 */
export function cleanClientErrorContext(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  const input = value as Record<string, unknown>;
  const urlAgeSec = cleanNumberField(input.urlAgeSec, -1e7, 1e9);
  if (urlAgeSec !== undefined) out.urlAgeSec = urlAgeSec;
  const expRemainingSec = cleanNumberField(input.expRemainingSec, -1e7, 1e9);
  if (expRemainingSec !== undefined) out.expRemainingSec = expRemainingSec;
  if (input.fallback && typeof input.fallback === 'object' && !Array.isArray(input.fallback)) {
    const fb = input.fallback as Record<string, unknown>;
    const cleanFb: Record<string, unknown> = {};
    const from = sanitizeTextSecrets(fb.from, 80);
    const to = sanitizeTextSecrets(fb.to, 80);
    const reason = sanitizeTextSecrets(fb.reason, 80);
    const attemptMs = cleanNumberField(fb.attemptMs, 0, 600000);
    if (from) cleanFb.from = from;
    if (to) cleanFb.to = to;
    if (reason) cleanFb.reason = reason;
    if (attemptMs !== undefined) cleanFb.attemptMs = attemptMs;
    if (Object.keys(cleanFb).length) out.fallback = cleanFb;
  }
  if (input.retry && typeof input.retry === 'object' && !Array.isArray(input.retry)) {
    const rt = input.retry as Record<string, unknown>;
    const cleanRt: Record<string, unknown> = {};
    if (rt.attempted !== undefined) cleanRt.attempted = rt.attempted === true || rt.attempted === 1 ? 1 : 0;
    const count = cleanNumberField(rt.count, 0, 1000);
    if (count !== undefined) cleanRt.count = count;
    if (rt.firstCode !== undefined) {
      const code = cleanClientErrorBizCode(rt.firstCode);
      if (code !== '') cleanRt.firstCode = code;
    }
    if (Object.keys(cleanRt).length) out.retry = cleanRt;
  }
  if (typeof input.capability === 'string') {
    const cap = sanitizeTextSecrets(input.capability, 80);
    if (cap) out.capability = cap;
  } else if (input.capability && typeof input.capability === 'object' && !Array.isArray(input.capability)) {
    const capObj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input.capability as Record<string, unknown>).slice(0, 12)) {
      if (!/^[a-zA-Z0-9_]{1,24}$/.test(k)) continue;
      if (typeof v === 'boolean') capObj[k] = v;
      else if (typeof v === 'number' && Number.isFinite(v)) capObj[k] = v;
      else if (typeof v === 'string') capObj[k] = sanitizeTextSecrets(v, 40);
    }
    if (Object.keys(capObj).length) out.capability = capObj;
  }
  const uaDataPlatform = sanitizeTextSecrets(input.uaDataPlatform, 40);
  if (uaDataPlatform) out.uaDataPlatform = uaDataPlatform;
  const effectiveType = cleanClientErrorText(input.effectiveType, 20);
  if (effectiveType) out.effectiveType = effectiveType;
  if (input.isMobile !== undefined) out.isMobile = Number(input.isMobile) === 1 || input.isMobile === true ? 1 : 0;
  const entryIndex = cleanNumberField(input.entryIndex, 0, 100000);
  if (entryIndex !== undefined) out.entryIndex = entryIndex;
  const receivedBytes = cleanNumberField(input.receivedBytes, 0, 1e15);
  if (receivedBytes !== undefined) out.receivedBytes = receivedBytes;
  const expectedBytes = cleanNumberField(input.expectedBytes, 0, 1e15);
  if (expectedBytes !== undefined) out.expectedBytes = expectedBytes;
  const downloadMode = cleanClientErrorText(input.downloadMode, 24);
  if (downloadMode) out.downloadMode = downloadMode;

  // 超 4KB 时按优先级从低到高裁剪，保留 urlAgeSec 等核心诊断字段
  const dropOrder = ['expectedBytes', 'receivedBytes', 'entryIndex', 'effectiveType', 'uaDataPlatform', 'capability', 'downloadMode', 'fallback', 'retry', 'isMobile'];
  for (const key of dropOrder) {
    if (new TextEncoder().encode(JSON.stringify(out)).byteLength <= CLIENT_ERROR_CONTEXT_MAX_BYTES) break;
    delete out[key];
  }
  while (new TextEncoder().encode(JSON.stringify(out)).byteLength > CLIENT_ERROR_CONTEXT_MAX_BYTES && Object.keys(out).length) {
    delete out[Object.keys(out)[0]];
  }
  return out;
}

/** v2 扩展字段白名单清洗（不含 v1 基础字段）。 */
export function cleanClientErrorV2Fields(body: Record<string, unknown>): ClientErrorV2Fields {
  const firstTsRaw = Number(body.first_ts);
  return {
    schema_v: body.schema_v === 2 || body.schema_v === '2' ? 2 : 1,
    category: normalizeClientErrorCategory(body.category),
    severity: normalizeClientErrorSeverity(body.severity),
    dedup_key: cleanClientErrorText(body.dedup_key, 128),
    repeat_count: Math.max(1, Math.min(1000000, clampClientErrorInt(body.repeat_count === undefined ? 1 : body.repeat_count, 1000000) || 1)),
    first_ts: Number.isFinite(firstTsRaw) && firstTsRaw > 0 ? Math.min(Math.floor(firstTsRaw), Date.now() + 60000) : 0,
    operation_id: cleanClientErrorId(body.operation_id),
    trace_id: cleanClientErrorId(body.trace_id),
    session_id: cleanClientErrorId(body.session_id),
    stage: cleanClientErrorText(body.stage, 40),
    service: cleanClientErrorText(body.service, 40),
    action: cleanClientErrorText(body.action, 60),
    save_mode: cleanClientErrorText(body.save_mode, 24),
    channel: cleanClientErrorText(body.channel, 24),
    http_status: clampClientErrorHttp(body.http_status),
    biz_code: cleanClientErrorBizCode(body.biz_code),
    upstream_http: clampClientErrorHttp(body.upstream_http),
    target_host: cleanClientErrorHost(body.target_host),
    final_host: cleanClientErrorHost(body.final_host),
    edge_colo: cleanClientErrorText(body.edge_colo, 16).replace(/[^a-zA-Z0-9-]/g, ''),
    country: cleanClientErrorText(body.country, 8).replace(/[^a-zA-Z]/g, '').toUpperCase(),
    outcome: normalizeClientErrorOutcome(body.outcome),
    app_build: cleanClientErrorText(body.app_build, 80),
    context: cleanClientErrorContext(body.context),
  };
}

/** 已知无害的 ViewTransition 拒绝：计入噪声计数，不写错误明细。 */
export function isViewTransitionNoise(input: { kind?: unknown; message?: unknown; stack?: unknown }): boolean {
  const kind = typeof input.kind === 'string' ? input.kind : '';
  if (kind !== 'promise') return false;
  const message = typeof input.message === 'string' ? input.message : '';
  if (!/Transition was aborted because of invalid state|ViewTransition opt-in disabled|Skipping view transition/i.test(message)) {
    return false;
  }
  const stack = typeof input.stack === 'string' ? input.stack : '';
  return !stack || !/assets\//.test(stack);
}
