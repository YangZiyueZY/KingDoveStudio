import type { Env } from '../env';
import { sha256Hex } from '../lib/crypto';
import { cleanClientErrorHost, cleanClientErrorId, cleanClientErrorPage, cleanClientErrorText, cleanClientErrorDevice, clampClientErrorHttp } from '../lib/client-error';
import { fail, ok } from '../lib/http';
import { sanitizeTextSecrets, redactUrlString } from '../lib/redact';
import { isCrossSiteTelemetryRequest } from './client-errors';

const FEEDBACK_PATH = '/api/feedback';
const FEEDBACK_STATUS_PATH = '/api/feedback/status';
const MAX_BODY_BYTES = 40 * 1024;
const CODE_RE = /^FB-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;
const encoder = new TextEncoder();

const TRACE_STRING_KEYS: { key: string; max: number }[] = [
  { key: 'stage', max: 40 },
  { key: 'outcome', max: 32 },
  { key: 'channel', max: 24 },
  { key: 'downloadMode', max: 24 },
  { key: 'action', max: 40 },
  { key: 'service', max: 32 },
  { key: 'errorCode', max: 40 },
];

/** env 白名单：仅保留客户端上报的设备与能力摘要字段，字符串全部脱敏。 */
function cleanFeedbackEnv(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = { ...cleanClientErrorDevice(value) };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  const input = value as Record<string, unknown>;
  const extraKeys: { key: string; max: number }[] = [
    { key: 'effectiveType', max: 20 },
    { key: 'uaPlatform', max: 40 },
    { key: 'hardwareConcurrency', max: 8 },
    { key: 'deviceMemory', max: 8 },
    { key: 'capabilities', max: 600 },
    { key: 'downloadMode', max: 24 },
    { key: 'channel', max: 24 },
    { key: 'saveMode', max: 24 },
    { key: 'viewport', max: 40 },
  ];
  for (const item of extraKeys) {
    if (input[item.key] === undefined || input[item.key] === null) continue;
    const text = sanitizeTextSecrets(String(input[item.key]).slice(0, item.max), item.max);
    if (text) out[item.key] = text;
  }
  for (const flag of ['isMobile', 'touch', 'swSupported', 'streamSupported', 'showSaveFilePicker', 'blobSupported']) {
    if (typeof input[flag] === 'boolean') out[flag] = input[flag];
  }
  return out;
}

/** trace span 白名单清洗：每条序列化 ≤400 字节，最多 30 条。 */
export function cleanFeedbackTrace(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  const out: Record<string, unknown>[] = [];
  for (const raw of value.slice(0, 30)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const input = raw as Record<string, unknown>;
    const span: Record<string, unknown> = {};
    for (const field of TRACE_STRING_KEYS) {
      if (input[field.key] !== undefined) {
        const text = sanitizeTextSecrets(cleanClientErrorText(input[field.key], field.max), field.max);
        if (text) span[field.key] = text;
      }
    }
    if (input.ms !== undefined) {
      const ms = Number(input.ms);
      span.ms = Number.isFinite(ms) ? Math.min(3600000, Math.max(0, Math.round(ms))) : 0;
    }
    if (input.httpStatus !== undefined) span.httpStatus = clampClientErrorHttp(input.httpStatus);
    if (input.bizCode !== undefined) {
      span.bizCode = typeof input.bizCode === 'number' && Number.isFinite(input.bizCode)
        ? Math.trunc(input.bizCode)
        : sanitizeTextSecrets(input.bizCode, 40);
    }
    const host = cleanClientErrorHost(input.targetHost);
    if (host) span.targetHost = host;
    if (input.ts !== undefined) {
      const ts = Number(input.ts);
      if (Number.isFinite(ts) && ts > 0) span.ts = Math.floor(ts);
    }
    if (typeof input.url === 'string') span.url = redactUrlString(input.url);
    if (encoder.encode(JSON.stringify(span)).byteLength > 400) {
      delete span.url;
      delete span.errorCode;
      delete span.action;
    }
    out.push(span);
  }
  return out;
}

export function cleanFeedbackReport(body: Record<string, unknown>): Record<string, unknown> {
  const categoryRaw = cleanClientErrorText(body.category, 20).toLowerCase();
  const category = categoryRaw === 'download' || categoryRaw === 'parse' ? categoryRaw : 'other';
  const note = sanitizeTextSecrets(cleanClientErrorText(body.note, 1000), 1000);
  const visitorRaw = cleanClientErrorText(body.visitor, 64);
  return {
    category,
    note,
    operation_id: cleanClientErrorId(body.operationId),
    session_id: cleanClientErrorId(body.sessionId),
    page: cleanClientErrorPage(body.page),
    app: cleanClientErrorText(body.app, 80),
    mode: cleanClientErrorText(body.mode, 16),
    env: cleanFeedbackEnv(body.env),
    trace: cleanFeedbackTrace(body.trace),
    work_id: sanitizeTextSecrets(cleanClientErrorText(body.workId, 80), 80),
    visitorRaw,
  };
}

/**
 * 反馈接口：
 * - POST /api/feedback：提交反馈（同源校验 + DO 内 5 次/小时滑动窗口限流），成功返回 ok({ feedbackCode, id })。
 * - GET /api/feedback/status?code=FB-XXXXXX：公开只读查询处理状态与公开回复。
 */
export async function handleFeedbackRoutes(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  void ctx;
  const method = request.method.toUpperCase();

  if (url.pathname === FEEDBACK_PATH) {
    if (method !== 'POST') return fail('请求方法不允许', 405, 'method_not_allowed');
    if (isCrossSiteTelemetryRequest(request, url)) return fail('请求来源不合法', 403, 'forbidden_origin');

    let text = '';
    try {
      text = await request.text();
    } catch {
      return fail('请求体读取失败', 400, 'bad_body');
    }
    if (encoder.encode(text).byteLength > MAX_BODY_BYTES) return fail('请求体不能超过 40KB', 400, 'body_too_large');
    if (!text.trim()) return fail('请求体不能为空', 400, 'bad_json');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return fail('请求体不是合法的 JSON', 400, 'bad_json');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('请求体格式不正确', 400, 'bad_body');
    const body = raw as Record<string, unknown>;
    const report = cleanFeedbackReport(body);
    const visitorRaw = String(report.visitorRaw || '');
    delete report.visitorRaw;

    const ua = cleanClientErrorText(request.headers.get('user-agent') || '', 300);
    const ip = (request.headers.get('cf-connecting-ip') || '').trim();
    const rateSeed = ip ? 'ip:' + ip : 'visitor:' + (visitorRaw || ua || 'anon');
    const rateKey = await sha256Hex(rateSeed);
    const visitor = visitorRaw ? await sha256Hex('vid:' + visitorRaw) : await sha256Hex('ip:' + (ip || rateKey));

    try {
      const stub = env.STATS.get(env.STATS.idFromName('global'));
      const res = await stub.fetch('https://stats/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Object.assign({}, report, { report: Object.assign({}, report, { ua, visitor }), ua, visitor, operationId: report.operation_id, workId: report.work_id, rateKey })),
      });
      const data = await res.json() as { ok?: boolean; feedbackCode?: string; id?: string; error?: { code?: string; message?: string } };
      if (res.status === 429) return fail('提交过于频繁，请稍后再试', 429, 'rate_limited');
      if (!res.ok || !data || data.ok !== true || !data.feedbackCode) {
        return fail(data && data.error && data.error.message ? data.error.message : '反馈提交失败，请稍后重试', 503, 'feedback_unavailable');
      }
      return ok({ feedbackCode: data.feedbackCode, feedback_code: data.feedbackCode, id: data.id || '' }, { headers: { 'cache-control': 'no-store' } });
    } catch {
      return fail('反馈服务暂时不可用，请稍后重试', 503, 'feedback_unavailable');
    }
  }

  if (url.pathname === FEEDBACK_STATUS_PATH) {
    if (method !== 'GET') return fail('请求方法不允许', 405, 'method_not_allowed');
    const code = (url.searchParams.get('code') || '').trim().toUpperCase();
    if (!CODE_RE.test(code)) return fail('反馈编号格式不正确', 400, 'bad_code');
    try {
      const stub = env.STATS.get(env.STATS.idFromName('global'));
      const res = await stub.fetch('https://stats/feedback/public?code=' + encodeURIComponent(code), { method: 'GET' });
      const data = await res.json() as { ok?: boolean; item?: { feedbackCode: string; status: string; publicReply: string; ts: number } };
      if (res.status === 404 || !data || !data.ok || !data.item) return fail('未找到该反馈编号', 404, 'not_found');
      return ok({
        feedbackCode: data.item.feedbackCode,
        status: data.item.status,
        publicReply: data.item.publicReply || '',
        createdAt: Number(data.item.ts) || 0,
      }, { headers: { 'cache-control': 'no-store' } });
    } catch {
      return fail('查询服务暂时不可用', 503, 'feedback_unavailable');
    }
  }

  return null;
}
