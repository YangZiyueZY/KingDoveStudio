import type { Env } from '../env';
import { sha256Hex } from '../lib/crypto';
import { fail } from '../lib/http';
import {
  CLIENT_ERROR_APP_MAX,
  CLIENT_ERROR_KINDS,
  CLIENT_ERROR_MAX_BODY_BYTES,
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_SOURCE_MAX,
  CLIENT_ERROR_STACK_MAX,
  CLIENT_ERROR_UA_MAX,
  clampClientErrorInt,
  cleanClientErrorDevice,
  cleanClientErrorPage,
  cleanClientErrorText,
  isClientErrorVisitorId,
  normalizeClientErrorKind,
  normalizeClientErrorMode,
} from '../lib/client-error';
import { recordClientError } from '../stats';
import { isBotUserAgent } from './visit';

const PATH = '/api/client-error';
const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_TTL_SECONDS = 90;
const encoder = new TextEncoder();

function noContent(): Response {
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
}

/** 每分钟 30 次上限：只存 IP 的 SHA-256 与当前分钟计数；KV 异常时放行。 */
async function isRateLimited(env: Env, ip: string): Promise<boolean> {
  try {
    const minute = Math.floor(Date.now() / 60000);
    const key = 'cerr:rl:' + (await sha256Hex(ip)) + ':' + minute;
    const current = Number.parseInt((await env.KV.get(key)) || '0', 10);
    const count = Number.isFinite(current) && current > 0 ? current : 0;
    if (count >= RATE_LIMIT_MAX) return true;
    await env.KV.put(key, String(count + 1), { expirationTtl: RATE_LIMIT_TTL_SECONDS });
    return false;
  } catch {
    // KV 不可用时放行，避免错误上报被基础设施故障阻断
    return false;
  }
}

/**
 * POST /api/client-error：匿名前端错误上报。
 * body { kind, message, source?, line?, col?, stack?, page?, app?, mode?, visitor?, device? }。
 * 不保存 IP / Cookie；成功（含 bot、超限、限流跳过）一律 204 无响应体。
 * 请求体上限 16KB（>16KB 返回 413），JSON 非法/字段非法返回 400 失败信封。
 */
export async function handleClientErrorRoutes(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  if (url.pathname !== PATH) return null;
  if (request.method.toUpperCase() !== 'POST') return fail('请求方法不允许', 405, 'method_not_allowed');

  const ua = request.headers.get('user-agent') || '';
  // 常见爬虫/自动化 UA（空 UA 也按 bot）静默跳过，避免日志噪声
  if (isBotUserAgent(ua)) return noContent();

  const ip = (request.headers.get('cf-connecting-ip') || '').trim() || 'unknown';
  if (await isRateLimited(env, ip)) return noContent();

  // readJson 没有大小限制：先读原文并按 UTF-8 字节数检查，再做 JSON 解析
  let text = '';
  try {
    text = await request.text();
  } catch {
    return fail('请求体读取失败', 400, 'bad_body');
  }
  if (encoder.encode(text).byteLength > CLIENT_ERROR_MAX_BODY_BYTES) {
    return fail('请求体不能超过 16KB', 413, 'body_too_large');
  }
  if (!text.trim()) return fail('请求体不是合法的 JSON', 400, 'bad_json');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail('请求体不是合法的 JSON', 400, 'bad_json');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('请求体格式不正确', 400, 'bad_body');
  }
  const body = raw as Record<string, unknown>;

  const kind = normalizeClientErrorKind(body.kind);
  if (!kind) return fail('kind 只支持 ' + CLIENT_ERROR_KINDS.join('/'), 400, 'bad_kind');
  const message = cleanClientErrorText(body.message, CLIENT_ERROR_MESSAGE_MAX);
  if (!message) return fail('message 不能为空', 400, 'bad_message');

  let visitor = '';
  if (body.visitor !== undefined && body.visitor !== null && body.visitor !== '') {
    if (typeof body.visitor !== 'string') {
      return fail('visitor 必须为 UUID 或 16–64 位十六进制字符串', 400, 'bad_visitor');
    }
    const rawVisitor = body.visitor.trim();
    if (rawVisitor) {
      if (!isClientErrorVisitorId(rawVisitor)) {
        return fail('visitor 必须为 UUID 或 16–64 位十六进制字符串', 400, 'bad_visitor');
      }
      visitor = await sha256Hex(rawVisitor);
    }
  }

  recordClientError(env, ctx, {
    kind,
    message,
    source: cleanClientErrorText(body.source, CLIENT_ERROR_SOURCE_MAX),
    line: clampClientErrorInt(body.line),
    col: clampClientErrorInt(body.col),
    stack: cleanClientErrorText(body.stack, CLIENT_ERROR_STACK_MAX, true),
    page: cleanClientErrorPage(body.page),
    ua: cleanClientErrorText(ua, CLIENT_ERROR_UA_MAX),
    device: cleanClientErrorDevice(body.device),
    visitor,
    app: cleanClientErrorText(body.app, CLIENT_ERROR_APP_MAX),
    mode: normalizeClientErrorMode(body.mode),
  });
  return noContent();
}
