import type { Env } from '../env';
import { biliProxySecret } from '../lib/bili-proxy';
import { hmacSha256Hex, timingSafeEqual } from '../lib/crypto';
import { fail, ok } from '../lib/http';
import { recordStat } from '../stats';

const REPORT_PATH = '/api/internal/bili-proxy/stat';
const MAX_SKEW_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 8192;

function clampNumber(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.round(value)));
}

/**
 * 独立 B 站下载代理 Worker 的用量回传入口（HMAC 认证）。
 * 把外部代理完成的 download / stream 统计写回本项目的 Stats Durable Object。
 */
export async function handleInternalRoutes(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response | null> {
  if (url.pathname !== REPORT_PATH) return null;
  if (request.method.toUpperCase() !== 'POST') return fail('请求方法不允许', 405, 'method_not_allowed');
  let secret = '';
  try {
    secret = biliProxySecret(env);
  } catch {
    return fail('未配置代理密钥，无法校验回传', 503, 'not_configured');
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return fail('请求体过大', 413, 'too_large');
  const ts = request.headers.get('x-bili-proxy-ts') || '';
  const sig = request.headers.get('x-bili-proxy-sig') || '';
  const tsNumber = Number(ts);
  if (!ts || !Number.isFinite(tsNumber) || Math.abs(Date.now() - tsNumber) > MAX_SKEW_MS) {
    return fail('时间戳无效或已过期', 401, 'expired');
  }
  const expected = await hmacSha256Hex(secret, ts + '\n' + raw);
  if (!timingSafeEqual(sig, expected)) return fail('签名无效', 401, 'bad_signature');
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad_body');
    body = parsed as Record<string, unknown>;
  } catch {
    return fail('请求体不是合法的 JSON 对象', 400, 'bad_json');
  }
  const action = body.action === 'download' || body.action === 'stream' ? body.action : '';
  if (!action) return fail('action 只支持 download 或 stream', 400, 'bad_body');
  recordStat(env, ctx, {
    service: 'bilibili',
    action,
    ok: body.ok !== false,
    ms: clampNumber(Number(body.ms), 1_000_000),
    bytes: clampNumber(Number(body.bytes), 1_000_000_000_000),
    detail: typeof body.detail === 'string' ? body.detail.slice(0, 200) : '',
  });
  return ok({ recorded: true });
}
