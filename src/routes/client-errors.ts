import type { Env } from '../env';
import { sha256Hex } from '../lib/crypto';
import { fail } from '../lib/http';
import {
  CLIENT_ERROR_APP_MAX,
  CLIENT_ERROR_BATCH_MAX_BODY_BYTES,
  CLIENT_ERROR_BATCH_MAX_EVENTS,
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
  cleanClientErrorV2Fields,
  isClientErrorVisitorId,
  isViewTransitionNoise,
  normalizeClientErrorKind,
  normalizeClientErrorMode,
} from '../lib/client-error';
import { sanitizeTextSecrets } from '../lib/redact';
import { submitClientErrors, type ClientErrorInput } from '../stats';
import { isBotUserAgent } from './visit';

const PATH = '/api/client-error';

function noContent(accepted = 0, dropped = 0): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'cache-control': 'no-store',
      'x-telemetry-accepted': String(accepted),
      'x-telemetry-dropped': String(dropped),
    },
  });
}

/** 同源校验：跨站 Sec-Fetch-Site 或 Origin 与请求源不一致时丢弃（返回 true 表示拒绝）。 */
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

type PreparedItem = { event: ClientErrorInput; visitorRaw: string } | { errorCode: string; errorMessage: string };

async function prepareClientErrorItem(body: Record<string, unknown>, ua: string, cfColo: string, cfCountry: string): Promise<PreparedItem> {
  // feedback kind 不进公开 client-error 主表，由 /api/feedback 独立承接
  const kind = normalizeClientErrorKind(body.kind);
  if (!kind) return { errorCode: 'bad_kind', errorMessage: 'kind 只支持 ' + CLIENT_ERROR_KINDS.join('/') };
  const message = sanitizeTextSecrets(cleanClientErrorText(body.message, CLIENT_ERROR_MESSAGE_MAX), CLIENT_ERROR_MESSAGE_MAX);
  if (!message) return { errorCode: 'bad_message', errorMessage: 'message 不能为空' };

  let visitor = '';
  let visitorRaw = '';
  if (body.visitor !== undefined && body.visitor !== null && body.visitor !== '') {
    if (typeof body.visitor !== 'string') return { errorCode: 'bad_visitor', errorMessage: 'visitor 必须为 UUID 或 16–64 位十六进制字符串' };
    const rawVisitor = body.visitor.trim();
    if (rawVisitor) {
      if (!isClientErrorVisitorId(rawVisitor)) return { errorCode: 'bad_visitor', errorMessage: 'visitor 必须为 UUID 或 16–64 位十六进制字符串' };
      visitorRaw = rawVisitor;
      visitor = await sha256Hex(rawVisitor);
    }
  }

  const v2 = cleanClientErrorV2Fields(body);
  return {
    visitorRaw,
    event: {
      kind,
      message,
      source: sanitizeTextSecrets(cleanClientErrorText(body.source, CLIENT_ERROR_SOURCE_MAX), CLIENT_ERROR_SOURCE_MAX),
      line: clampClientErrorInt(body.line),
      col: clampClientErrorInt(body.col),
      stack: sanitizeTextSecrets(cleanClientErrorText(body.stack, CLIENT_ERROR_STACK_MAX, true), CLIENT_ERROR_STACK_MAX),
      page: cleanClientErrorPage(body.page),
      ua: cleanClientErrorText(ua, CLIENT_ERROR_UA_MAX),
      device: cleanClientErrorDevice(body.device),
      visitor,
      app: cleanClientErrorText(body.app, CLIENT_ERROR_APP_MAX),
      mode: normalizeClientErrorMode(body.mode),
      ...v2,
      edge_colo: v2.edge_colo || cfColo,
      country: v2.country || cfCountry,
    },
  };
}

/**
 * POST /api/client-error：匿名前端错误上报（兼容 v1 单条，支持 v2 单条与 { events: [...] } 批量）。
 * 返回 204，并通过 x-telemetry-accepted / x-telemetry-dropped 透传 DO 实际写入与丢弃条数。
 */
export async function handleClientErrorRoutes(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  if (url.pathname !== PATH) return null;
  if (request.method.toUpperCase() !== 'POST') return fail('请求方法不允许', 405, 'method_not_allowed');
  void ctx;

  // 跨站刷库防护：一律 204 丢弃，不暴露内部细节
  if (isCrossSiteTelemetryRequest(request, url)) return noContent(0, 1);

  const ua = request.headers.get('user-agent') || '';
  if (isBotUserAgent(ua)) return noContent(0, 0);

  let text = '';
  try {
    text = await request.text();
  } catch {
    return fail('请求体读取失败', 400, 'bad_body');
  }
  const byteLength = new TextEncoder().encode(text).byteLength;
  if (byteLength > CLIENT_ERROR_BATCH_MAX_BODY_BYTES) {
    return fail('请求体不能超过 48KB', 413, 'body_too_large');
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
  const isBatch = Array.isArray(body.events);
  if (!isBatch && byteLength > CLIENT_ERROR_MAX_BODY_BYTES) {
    return fail('请求体不能超过 16KB', 413, 'body_too_large');
  }

  const cf = (request as unknown as { cf?: { colo?: unknown; country?: unknown } }).cf || {};
  const cfColo = typeof cf.colo === 'string' ? cf.colo : '';
  const cfCountry = typeof cf.country === 'string' ? cf.country : '';

  const rawItems: Record<string, unknown>[] = [];
  let overflowDropped = 0;
  if (isBatch) {
    const list = body.events as unknown[];
    for (let i = 0; i < list.length; i++) {
      if (i >= CLIENT_ERROR_BATCH_MAX_EVENTS) {
        overflowDropped++;
        continue;
      }
      const item = list[i];
      if (item && typeof item === 'object' && !Array.isArray(item)) rawItems.push(item as Record<string, unknown>);
      else overflowDropped++;
    }
  } else {
    rawItems.push(body);
  }

  const events: ClientErrorInput[] = [];
  let dropped = overflowDropped;
  let firstError: { errorCode: string; errorMessage: string } | null = null;
  let visitorFallback = '';
  for (const item of rawItems) {
    const prepared = await prepareClientErrorItem(item, ua, cfColo, cfCountry);
    if ('errorCode' in prepared) {
      dropped++;
      if (!firstError) firstError = prepared;
      continue;
    }
    if (!visitorFallback && prepared.visitorRaw) visitorFallback = prepared.visitorRaw;
    events.push(prepared.event);
  }

  // 非批量 v1 保持原有 400 错误契约
  if (!isBatch && events.length === 0 && firstError) {
    return fail(firstError.errorMessage, 400, firstError.errorCode);
  }

  const ip = (request.headers.get('cf-connecting-ip') || '').trim();
  const rateSeed = ip ? 'ip:' + ip : 'visitor:' + (visitorFallback || request.headers.get('user-agent') || 'anon');
  const rateKey = await sha256Hex(rateSeed);

  if (!events.length) return noContent(0, dropped);

  // 服务端也先做一层 ViewTransition 过滤计数（DO 内会原子累计并跳过明细）
  const result = await submitClientErrors(env, events, { rateKey, edgeColo: cfColo, country: cfCountry });
  if (!result) return noContent(0, dropped + events.length);
  void isViewTransitionNoise;
  return noContent(result.accepted, dropped + result.dropped);
}
