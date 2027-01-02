import type { Env } from '../env';
import type { AccountMeta, AccountProfile, NeteaseLevel, Service, Settings } from '../types';
import { NETEASE_LEVELS } from '../types';
import type { DeepPartial } from '../store';
import {
  deleteAccount,
  getAccountCookie,
  getSettings,
  listAccounts,
  normalizeCookie,
  renameAccount,
  saveSettings,
  setAccountEnabled,
  setDefaultAccount,
  updateAccountVerify,
  upsertAccount,
} from '../store';
import {
  adminConfigured,
  clearAdminSession,
  createAdminSession,
  isAdmin,
  verifyAdminPassword,
} from '../auth';
import { fail, HttpError, int, ok, readJson, sleep, str } from '../lib/http';
import { clampClientErrorLimit } from '../lib/client-error';
import { renderQrSvg } from '../lib/qr';
import {
  createNeteaseQr,
  getNeteaseProfile,
  pollNeteaseQr,
  verifyNeteaseCookie,
} from '../services/netease';
import {
  biliNav,
  biliTvStatus,
  createBiliQr,
  createBiliTvQr,
  pollBiliQr,
  pollBiliTvQr,
} from '../services/bilibili';

const PREFIX = '/api/admin';
const MAX_DAYS = 90;
const DEFAULT_DAYS = 14;

function methodNotAllowed(): Response {
  return fail('请求方法不允许', 405, 'method_not_allowed');
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseService(value: string): Service | null {
  return value === 'netease' || value === 'bilibili' ? value : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 读取 DO 返回的错误详情（{ error: { message } }），拿不到就返回空串，避免丢失诊断信息。 */
async function doErrorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return '';
    const parsed = JSON.parse(text) as { error?: { message?: unknown } };
    const message = parsed && parsed.error && typeof parsed.error.message === 'string' ? parsed.error.message : '';
    return message.replace(/\s+/g, ' ').trim().slice(0, 200);
  } catch {
    return '';
  }
}

function isHttpsRequest(request: Request): boolean {
  return new URL(request.url).protocol === 'https:';
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  if (!adminConfigured(env)) return fail('尚未配置管理员密码（ADMIN_PASSWORD）', 503, 'admin_not_configured');
  const body = await readJson<Record<string, unknown>>(request);
  const password = str(body.password);
  const valid = await verifyAdminPassword(env, password);
  if (!valid) {
    await sleep(400);
    return fail('管理员密码错误', 401, 'bad_password');
  }
  const cookie = await createAdminSession(env, isHttpsRequest(request));
  return ok({ authenticated: true }, { headers: { 'Set-Cookie': cookie } });
}

async function loadNeteaseProfile(env: Env, cookie: string): Promise<AccountProfile> {
  try {
    const profile = await getNeteaseProfile(env, cookie);
    if (!profile || typeof profile !== 'object') return {};
    return {
      uid: profile.uid,
      name: profile.name,
      vipType: profile.vipType,
      vipLabel: profile.vipLabel,
    };
  } catch {
    return {};
  }
}

async function loadNeteaseVerify(env: Env, cookie: string): Promise<{ ok: boolean; message: string }> {
  try {
    const verify = await verifyNeteaseCookie(env, cookie);
    const okFlag = Boolean(verify && verify.ok);
    const message = String((verify && verify.message) || (okFlag ? '验证通过' : '验证失败'));
    return { ok: okFlag, message };
  } catch (error) {
    return { ok: false, message: `验证失败：${errorText(error)}` };
  }
}

async function safeBiliNav(env: Env, cookie: string): Promise<Awaited<ReturnType<typeof biliNav>>> {
  try {
    return await biliNav(env, cookie);
  } catch (error) {
    return { ok: false, isLogin: false, message: `B 站账号验证失败：${errorText(error)}` };
  }
}

async function addNeteaseAccount(env: Env, request: Request): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request);
  const rawCookie = str(body.cookie);
  const name = str(body.name);
  if (!rawCookie) return fail('Cookie 不能为空', 400, 'bad_cookie');
  let cookie = '';
  try {
    cookie = normalizeCookie('netease', rawCookie);
  } catch (error) {
    return fail(errorText(error), 400, 'bad_cookie');
  }
  const [profile, verify] = await Promise.all([loadNeteaseProfile(env, cookie), loadNeteaseVerify(env, cookie)]);
  // 登录有效的主判据是账号资料：verifyNeteaseCookie 只用于展示当前 Cookie 的实际播放音质，
  // 无 Cookie 时也可能返回 exhigh URL，不能单凭 verify.ok 判断 Cookie 有效。
  const hasUid = profile.uid !== undefined && profile.uid !== null && String(profile.uid) !== '';
  if (!hasUid) return fail(verify.ok ? '无法获取网易云账号资料，Cookie 无效或已过期' : (verify.message || 'Cookie 无效或已过期'), 400, 'bad_cookie');
  let account = await upsertAccount(env, 'netease', cookie, profile, name);
  // 不把 profile.name 写回 name：用户通过 name/rename 指定的名称优先，upsertAccount 已在缺省时采用资料昵称。
  const updated = await updateAccountVerify(env, 'netease', account.id, {
    ok: verify.ok,
    message: verify.message,
    vipLabel: profile.vipLabel,
  });
  if (updated) account = updated;
  return ok(account);
}

async function addBilibiliAccount(env: Env, request: Request): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request);
  const rawCookie = str(body.cookie);
  const name = str(body.name);
  if (!rawCookie) return fail('Cookie 不能为空', 400, 'bad_cookie');
  let cookie = '';
  try {
    cookie = normalizeCookie('bilibili', rawCookie);
  } catch (error) {
    return fail(errorText(error), 400, 'bad_cookie');
  }
  const nav = await safeBiliNav(env, cookie);
  if (!nav.ok) return fail(nav.message || 'Cookie 无效或已过期', 400, 'bad_cookie');
  const account = await upsertAccount(
    env,
    'bilibili',
    cookie,
    {
      mid: nav.mid,
      name: nav.name,
      vipStatus: nav.vipStatus,
      vipLabel: nav.vipLabel,
      level: nav.level,
    },
    name,
  );
  return ok(account);
}

async function verifyAccount(env: Env, service: Service, id: string): Promise<Response> {
  const cookie = await getAccountCookie(env, service, id);
  if (!cookie) return fail('账号不存在', 404, 'not_found');
  if (service === 'netease') {
    const [profile, verify] = await Promise.all([loadNeteaseProfile(env, cookie), loadNeteaseVerify(env, cookie)]);
    const message = verify.message || (verify.ok ? '验证通过' : '验证失败');
    const meta = await updateAccountVerify(env, 'netease', id, {
      ok: verify.ok,
      message,
      vipLabel: profile.vipLabel,
    });
    if (!meta) return fail('账号不存在', 404, 'not_found');
    const data: Record<string, unknown> = { ok: verify.ok, message };
    if (profile.vipLabel) data.vipLabel = profile.vipLabel;
    if (meta.name) data.name = meta.name;
    return ok(data);
  }
  const nav = await safeBiliNav(env, cookie);
  const okFlag = Boolean(nav.ok);
  const message = nav.message || (okFlag ? '验证通过' : '验证失败');
  const meta = await updateAccountVerify(env, 'bilibili', id, {
    ok: okFlag,
    message,
    vipLabel: nav.vipLabel,
    level: nav.level,
  });
  if (!meta) return fail('账号不存在', 404, 'not_found');
  const data: Record<string, unknown> = { ok: okFlag, message };
  if (nav.vipLabel) data.vipLabel = nav.vipLabel;
  if (nav.level !== undefined) data.level = nav.level;
  if (meta.name) data.name = meta.name;
  return ok(data);
}

/** 扫码登录通道：`mode=web` 走网页端二维码，其余（含缺省）走 TV 端双登二维码。 */
function qrMode(url: URL): 'tv' | 'web' {
  return str(url.searchParams.get('mode')).toLowerCase() === 'web' ? 'web' : 'tv';
}

/** TV 双登摘要：优先用轮询结果里的 tv，缺失时回读 KV 会话摘要（绝不回显 accessKey）。 */
async function tvSummary(env: Env, tv: unknown): Promise<Record<string, unknown>> {
  if (tv && typeof tv === 'object' && !Array.isArray(tv)) return tv as Record<string, unknown>;
  try {
    const status = await biliTvStatus(env);
    return {
      mid: status.mid,
      uname: status.uname,
      vipLabel: status.vipLabel,
      expiresAt: status.expiresAt ?? null,
      verified: status.verified,
    };
  } catch {
    return {};
  }
}

async function createQr(env: Env, service: Service, url: URL): Promise<Response> {
  try {
    if (service === 'netease') {
      const qr = await createNeteaseQr(env);
      return ok({ key: qr.key, url: qr.url, qrSvg: renderQrSvg(qr.url), expiresIn: 200 });
    }
    if (qrMode(url) === 'tv') {
      const qr = await createBiliTvQr(env);
      return ok({ key: qr.key, url: qr.url, qrSvg: qr.qrSvg, expiresIn: 180, mode: 'tv' });
    }
    const qr = await createBiliQr(env);
    return ok({ key: qr.key, url: qr.url, qrSvg: qr.qrSvg, expiresIn: 200 });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return fail(`生成二维码失败：${errorText(error)}`, 502, 'qr_failed');
  }
}

/** TV 扫码轮询：登录成功后与网页端共用同一条 upsertAccount 落库路径。 */
async function pollTvQr(env: Env, key: string): Promise<Response> {
  const result = await pollBiliTvQr(env, key);
  if (result.state !== 'success' || !result.cookie) {
    return ok({ state: result.state, message: result.message || '' });
  }
  const profile = result.profile || {};
  let account: AccountMeta;
  try {
    account = await upsertAccount(env, 'bilibili', result.cookie, {
      mid: profile.mid,
      name: profile.name,
      vipStatus: profile.vipStatus,
      vipLabel: profile.vipLabel,
      level: profile.level,
    });
  } catch (error) {
    return ok({ state: 'error', message: `登录成功但保存账号失败：${errorText(error)}` });
  }
  return ok({
    state: 'success',
    message: result.message || '登录成功',
    account,
    tv: await tvSummary(env, result.tv),
  });
}

async function pollQr(env: Env, service: Service, url: URL): Promise<Response> {
  const key = str(url.searchParams.get('key')).slice(0, 256);
  if (!key) return fail('缺少二维码 key', 400, 'bad_key');
  if (service === 'netease') {
    const result = await pollNeteaseQr(env, key);
    if (result.state !== 'success' || !result.cookie) {
      return ok({ state: result.state, message: result.message || '' });
    }
    const profile = await loadNeteaseProfile(env, result.cookie);
    const hasUid = profile.uid !== undefined && profile.uid !== null && String(profile.uid) !== '';
    if (!hasUid) {
      return ok({ state: 'error', message: '登录成功但获取账号资料失败，请重试或手动粘贴 Cookie' });
    }
    let account: AccountMeta;
    try {
      account = await upsertAccount(env, 'netease', result.cookie, profile);
    } catch (error) {
      return ok({ state: 'error', message: `登录成功但保存账号失败：${errorText(error)}` });
    }
    return ok({ state: 'success', message: result.message || '登录成功', account });
  }
  if (qrMode(url) === 'tv') return pollTvQr(env, key);
  const result = await pollBiliQr(env, key);
  if (result.state !== 'success' || !result.cookie) {
    return ok({ state: result.state, message: result.message || '' });
  }
  let profile = result.profile;
  if (!profile || (profile.mid === undefined && !profile.name)) {
    const nav = await safeBiliNav(env, result.cookie);
    if (nav.ok) {
      profile = { mid: nav.mid, name: nav.name, vipStatus: nav.vipStatus, vipLabel: nav.vipLabel, level: nav.level };
    }
  }
  let account: AccountMeta;
  try {
    account = await upsertAccount(env, 'bilibili', result.cookie, {
      mid: profile?.mid,
      name: profile?.name,
      vipStatus: profile?.vipStatus,
      vipLabel: profile?.vipLabel,
      level: profile?.level,
    });
  } catch (error) {
    return ok({ state: 'error', message: `登录成功但保存账号失败：${errorText(error)}` });
  }
  return ok({ state: 'success', message: result.message || '登录成功', account });
}

async function handleAccounts(request: Request, env: Env, method: string, segments: string[]): Promise<Response> {
  if (segments.length === 1) {
    if (method !== 'GET') return methodNotAllowed();
    const [netease, bilibili] = await Promise.all([listAccounts(env, 'netease'), listAccounts(env, 'bilibili')]);
    return ok({ netease, bilibili });
  }
  const service = parseService(segments[1] || '');
  if (!service) return fail('不支持的服务类型', 400, 'bad_service');
  if (segments.length === 2) {
    if (method !== 'POST') return methodNotAllowed();
    return service === 'netease' ? addNeteaseAccount(env, request) : addBilibiliAccount(env, request);
  }
  if (segments.length === 3) {
    const id = segments[2] || '';
    if (method !== 'DELETE') return methodNotAllowed();
    if (!id) return fail('缺少账号 ID', 400, 'bad_id');
    const done = await deleteAccount(env, service, id);
    if (!done) return fail('账号不存在', 404, 'not_found');
    return ok({ id });
  }
  if (segments.length === 4) {
    const id = segments[2] || '';
    const action = segments[3] || '';
    if (!id) return fail('缺少账号 ID', 400, 'bad_id');
    if (action === 'default') {
      if (method !== 'POST') return methodNotAllowed();
      const done = await setDefaultAccount(env, service, id);
      if (!done) return fail('账号不存在', 404, 'not_found');
      return ok({ id });
    }
    if (action === 'verify') {
      if (method !== 'POST') return methodNotAllowed();
      return verifyAccount(env, service, id);
    }
    if (action === 'toggle') {
      if (method !== 'POST') return methodNotAllowed();
      const body = await readJson<Record<string, unknown>>(request);
      if (typeof body.enabled !== 'boolean') return fail('enabled 必须为布尔值', 400, 'bad_body');
      const done = await setAccountEnabled(env, service, id, body.enabled);
      if (!done) return fail('账号不存在', 404, 'not_found');
      return ok({ id, enabled: body.enabled });
    }
    if (action === 'rename') {
      if (method !== 'POST') return methodNotAllowed();
      const body = await readJson<Record<string, unknown>>(request);
      const name = str(body.name).slice(0, 40);
      if (!name) return fail('名称不能为空', 400, 'bad_name');
      const done = await renameAccount(env, service, id, name);
      if (!done) return fail('账号不存在', 404, 'not_found');
      return ok({ id, name });
    }
  }
  return fail('接口不存在', 404, 'not_found');
}

async function handleQr(request: Request, env: Env, method: string, segments: string[], url: URL): Promise<Response> {
  if (segments.length !== 3) return fail('接口不存在', 404, 'not_found');
  const service = parseService(segments[1] || '');
  if (!service) return fail('不支持的服务类型', 400, 'bad_service');
  const action = segments[2] || '';
  if (action === 'create') {
    if (method !== 'POST') return methodNotAllowed();
    return createQr(env, service, url);
  }
  if (action === 'poll') {
    if (method !== 'GET') return methodNotAllowed();
    return pollQr(env, service, url);
  }
  return fail('接口不存在', 404, 'not_found');
}

async function handleStats(env: Env, url: URL): Promise<Response> {
  const days = Math.min(MAX_DAYS, Math.max(1, int(url.searchParams.get('days'), DEFAULT_DAYS)));
  try {
    const stub = env.STATS.get(env.STATS.idFromName('global'));
    const response = await stub.fetch(`https://stats/snapshot?days=${days}`, { method: 'GET' });
    if (!response.ok) {
      await response.text().catch(() => '');
      return fail('读取统计数据失败', 502, 'stats_error');
    }
    const snapshot = await response.json();
    return ok(snapshot);
  } catch (error) {
    return fail(`读取统计数据失败：${errorText(error)}`, 502, 'stats_error');
  }
}

async function handleDiagnostics(env: Env): Promise<Response> {
  try {
    const stub = env.STATS.get(env.STATS.idFromName('global'));
    const response = await stub.fetch('https://stats/tasks', { method: 'GET' });
    if (!response.ok) {
      await response.text().catch(() => '');
      return fail('读取解析任务失败', 502, 'stats_error');
    }
    const snapshot = await response.json();
    return ok(snapshot);
  } catch (error) {
    return fail(`读取解析任务失败：${errorText(error)}`, 502, 'stats_error');
  }
}

const CLIENT_ERROR_FORWARD_PARAMS = ['limit', 'cursor', 'severity', 'category', 'stage', 'q', 'since', 'until', 'hideNoise', 'group'] as const;

/** TV 端登录状态摘要（biliTvStatus 只回摘要，绝不回显 accessKey）。 */
async function handleBiliTvStatus(env: Env): Promise<Response> {
  try {
    return ok(await biliTvStatus(env));
  } catch (error) {
    return fail('读取 TV 登录状态失败：' + errorText(error), 502, 'tv_status_failed');
  }
}

function forwardSearchParams(url: URL): string {
  const params = new URLSearchParams();
  for (const key of CLIENT_ERROR_FORWARD_PARAMS) {
    const value = url.searchParams.get(key);
    if (value !== null && value !== '') params.set(key, value);
  }
  return params.toString();
}

function doGet(env: Env, pathAndQuery: string): Promise<Response> {
  const stub = env.STATS.get(env.STATS.idFromName('global'));
  return stub.fetch('https://stats' + pathAndQuery, { method: 'GET' });
}

function doPost(env: Env, pathAndQuery: string, body: unknown): Promise<Response> {
  const stub = env.STATS.get(env.STATS.idFromName('global'));
  return stub.fetch('https://stats' + pathAndQuery, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
}

async function wrapDoJson(response: Response, fallbackMessage: string): Promise<Response> {
  const text = await response.text();
  let data: unknown = null;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!response.ok) {
    const code = response.status === 400 ? 'bad_request' : response.status === 404 ? 'not_found' : 'stats_error';
    return fail(fallbackMessage, response.status === 400 || response.status === 404 ? response.status : 502, code);
  }
  return ok(data);
}

async function handleFeedbackAdmin(request: Request, env: Env, method: string, sub: string, url: URL): Promise<Response> {
  try {
    if (sub === 'export') {
      if (method !== 'GET') return methodNotAllowed();
      return wrapDoJson(await doGet(env, '/feedback/export'), '导出反馈失败');
    }
    if (sub === 'update') {
      if (method !== 'POST') return methodNotAllowed();
      const body = await readJson<Record<string, unknown>>(request);
      return wrapDoJson(await doPost(env, '/feedback/update', body), '更新反馈失败');
    }
    if (sub === '') {
      if (method === 'GET') {
        const params = new URLSearchParams();
        for (const key of ['status', 'cursor', 'limit']) {
          const val = url.searchParams.get(key);
          if (val) params.set(key, val);
        }
        return wrapDoJson(await doGet(env, '/feedback/list' + (params.toString() ? '?' + params.toString() : '')), '读取反馈列表失败');
      }
      if (method === 'POST') {
        const body = await readJson<Record<string, unknown>>(request);
        return wrapDoJson(await doPost(env, '/feedback/update', body), '更新反馈失败');
      }
    }
    return methodNotAllowed();
  } catch (error) {
    return fail(`操作反馈失败：${errorText(error)}`, 502, 'stats_error');
  }
}

async function handleAlertsAdmin(env: Env, method: string, evaluate: boolean): Promise<Response> {
  try {
    const res = evaluate
      ? await doPost(env, '/alerts/evaluate', {})
      : await doGet(env, '/alerts');
    if (!res.ok) { await res.text().catch(() => ''); return fail('读取告警失败', 502, 'stats_error'); }
    const data = await res.json();
    return ok(data);
  } catch (error) {
    return fail(`读取告警失败：${errorText(error)}`, 502, 'stats_error');
  }
}

async function handleClientErrors(env: Env, url: URL): Promise<Response> {
  const qs = forwardSearchParams(url);
  try {
    const response = await doGet(env, '/client-errors' + (qs ? '?' + qs : ''));
    if (!response.ok) {
      const detail = await doErrorDetail(response);
      return fail(detail ? `读取前端错误日志失败：${detail}` : '读取前端错误日志失败', 502, 'stats_error');
    }
    const snapshot = await response.json();
    return ok(snapshot);
  } catch (error) {
    return fail(`读取前端错误日志失败：${errorText(error)}`, 502, 'stats_error');
  }
}

async function handleExportClientErrors(env: Env, url?: URL): Promise<Response> {
  const qs = url ? forwardSearchParams(url) : '';
  try {
    const stub = env.STATS.get(env.STATS.idFromName('global'));
    const response = await stub.fetch('https://stats/client-errors/export' + (qs ? '?' + qs : ''), { method: 'GET' });
    if (!response.ok) {
      const detail = await doErrorDetail(response);
      return fail(detail ? `导出前端错误日志失败：${detail}` : '导出前端错误日志失败', 502, 'stats_error');
    }
    const snapshot = await response.json();
    return ok(snapshot);
  } catch (error) {
    return fail(`导出前端错误日志失败：${errorText(error)}`, 502, 'stats_error');
  }
}

async function handleClearClientErrors(env: Env): Promise<Response> {
  try {
    const stub = env.STATS.get(env.STATS.idFromName('global'));
    const response = await stub.fetch('https://stats/client-errors', { method: 'DELETE' });
    if (!response.ok) {
      const detail = await doErrorDetail(response);
      return fail(detail ? `清空前端错误日志失败：${detail}` : '清空前端错误日志失败', 502, 'stats_error');
    }
    const result = await response.json() as { cleared?: unknown };
    const raw = result && typeof result === 'object' ? Number(result.cleared) : 0;
    return ok({ cleared: true, count: Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0 });
  } catch (error) {
    return fail(`清空前端错误日志失败：${errorText(error)}`, 502, 'stats_error');
  }
}

async function handleSaveSettings(env: Env, request: Request): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('请求体格式不正确', 400, 'bad_settings');
  }
  const patch: DeepPartial<Settings> = {};
  if (body.netease !== undefined) {
    const raw = body.netease;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail('netease 设置格式不正确', 400, 'bad_settings');
    }
    const input = raw as Record<string, unknown>;
    const next: { enabled?: boolean; defaultLevel?: NeteaseLevel; direct?: boolean } = {};
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') return fail('netease.enabled 必须为布尔值', 400, 'bad_settings');
      next.enabled = input.enabled;
    }
    if (input.defaultLevel !== undefined) {
      if (typeof input.defaultLevel !== 'string' || !NETEASE_LEVELS.some((item) => item.value === input.defaultLevel)) {
        return fail('不支持的默认音质档位', 400, 'bad_level');
      }
      next.defaultLevel = input.defaultLevel as NeteaseLevel;
    }
    if (input.direct !== undefined) {
      if (typeof input.direct !== 'boolean') return fail('netease.direct 必须为布尔值', 400, 'bad_settings');
      next.direct = input.direct;
    }
    patch.netease = next;
  }
  if (body.bilibili !== undefined) {
    const raw = body.bilibili;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail('bilibili 设置格式不正确', 400, 'bad_settings');
    }
    const input = raw as Record<string, unknown>;
    const next: { enabled?: boolean; defaultQn?: number; biliDirect?: boolean; unwatermark?: boolean; homeNode?: { enabled?: boolean } } = {};
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') return fail('bilibili.enabled 必须为布尔值', 400, 'bad_settings');
      next.enabled = input.enabled;
    }
    if (input.defaultQn !== undefined) {
      if (typeof input.defaultQn !== 'number' || !Number.isInteger(input.defaultQn) || input.defaultQn <= 0) {
        return fail('defaultQn 必须为正整数', 400, 'bad_qn');
      }
      next.defaultQn = input.defaultQn;
    }
    if (input.biliDirect !== undefined) {
      if (typeof input.biliDirect !== 'boolean') return fail('bilibili.biliDirect 必须为布尔值', 400, 'bad_settings');
      next.biliDirect = input.biliDirect;
    }
    if (input.unwatermark !== undefined) {
      if (typeof input.unwatermark !== 'boolean') return fail('bilibili.unwatermark 必须为布尔值', 400, 'bad_settings');
      next.unwatermark = input.unwatermark;
    }
    if (input.homeNode !== undefined) {
      const rawHome = input.homeNode;
      if (!rawHome || typeof rawHome !== 'object' || Array.isArray(rawHome)) {
        return fail('bilibili.homeNode 格式不正确', 400, 'bad_settings');
      }
      const homeIn = rawHome as Record<string, unknown>;
      const homeOut: { enabled?: boolean } = {};
      if (homeIn.enabled !== undefined) {
        if (typeof homeIn.enabled !== 'boolean') return fail('bilibili.homeNode.enabled 必须为布尔值', 400, 'bad_settings');
        homeOut.enabled = homeIn.enabled;
      }
      next.homeNode = homeOut;
    }
    patch.bilibili = next;
  }
  if (body.announcement !== undefined) {
    const raw = body.announcement;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail('公告设置格式不正确', 400, 'bad_settings');
    }
    const input = raw as Record<string, unknown>;
    const next: { title?: string; content?: string; active?: boolean; updatedAt?: number } = {};
    if (input.title !== undefined) {
      if (typeof input.title !== 'string') return fail('公告标题必须为文本', 400, 'bad_announcement');
      const title = input.title.trim();
      if (title.length > 100) return fail('公告标题不能超过 100 个字符', 400, 'bad_announcement');
      next.title = title;
    }
    if (input.content !== undefined) {
      if (typeof input.content !== 'string') return fail('公告正文必须为文本', 400, 'bad_announcement');
      const content = input.content.replace(/\r\n?/g, '\n').trim();
      if (content.length > 4000) return fail('公告正文不能超过 4000 个字符', 400, 'bad_announcement');
      next.content = content;
    }
    if (input.active !== undefined) {
      if (typeof input.active !== 'boolean') return fail('公告 active 必须为布尔值', 400, 'bad_announcement');
      next.active = input.active;
    }
    const current = await getSettings(env);
    const mergedTitle = next.title !== undefined ? next.title : current.announcement.title;
    const mergedContent = next.content !== undefined ? next.content : current.announcement.content;
    if (next.active === true && (!mergedTitle || !mergedContent)) {
      return fail('发布公告需要填写标题和正文', 400, 'bad_announcement');
    }
    const changed = (next.title !== undefined && next.title !== current.announcement.title)
      || (next.content !== undefined && next.content !== current.announcement.content)
      || (next.active !== undefined && next.active !== current.announcement.active);
    next.updatedAt = changed ? Math.max(Date.now(), (current.announcement.updatedAt || 0) + 1) : current.announcement.updatedAt;
    patch.announcement = next;
  }
  const settings = await saveSettings(env, patch);
  return ok(settings);
}

export async function handleAdminRoutes(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== PREFIX && !path.startsWith(PREFIX + '/')) return null;
  void ctx;
  const method = request.method.toUpperCase();
  const segments = path.slice(PREFIX.length).split('/').filter(Boolean).map(decodeSegment);
  if (segments.length === 0) return fail('接口不存在', 404, 'not_found');

  // 公共接口：会话状态、登录、登出
  if (segments.length === 1 && segments[0] === 'session') {
    if (method !== 'GET') return methodNotAllowed();
    return ok({ authenticated: await isAdmin(request, env), configured: adminConfigured(env) });
  }
  if (segments.length === 1 && segments[0] === 'login') {
    if (method !== 'POST') return methodNotAllowed();
    return handleLogin(request, env);
  }
  if (segments.length === 1 && segments[0] === 'logout') {
    if (method !== 'POST') return methodNotAllowed();
    return ok({ authenticated: false }, { headers: { 'Set-Cookie': clearAdminSession(isHttpsRequest(request)) } });
  }

  // 其余接口一律要求管理员会话
  if (!(await isAdmin(request, env))) return fail('未登录管理后台', 401, 'unauthorized');

  if (segments[0] === 'accounts') return handleAccounts(request, env, method, segments);
  if (segments[0] === 'qr') return handleQr(request, env, method, segments, url);
  if (segments.length === 2 && segments[0] === 'bilibili-tv' && segments[1] === 'status') {
    if (method !== 'GET') return methodNotAllowed();
    return handleBiliTvStatus(env);
  }
  if (segments.length === 1 && segments[0] === 'stats') {
    if (method !== 'GET') return methodNotAllowed();
    return handleStats(env, url);
  }
  if (segments.length === 1 && segments[0] === 'diagnostics') {
    if (method !== 'GET') return methodNotAllowed();
    return handleDiagnostics(env);
  }
  if (segments.length === 2 && segments[0] === 'client-errors' && segments[1] === 'export') {
    if (method !== 'GET') return methodNotAllowed();
    return handleExportClientErrors(env, url);
  }
  if (segments[0] === 'feedback') {
    return handleFeedbackAdmin(request, env, method, segments[1] || '', url);
  }
  if (segments[0] === 'operations' && segments.length === 2) {
    if (method !== 'GET') return methodNotAllowed();
    const opId = segments[1] || url.searchParams.get('opId') || '';
    if (!opId) return fail('缺少 operationId', 400, 'bad_op_id');
    return wrapDoJson(await doGet(env, '/operation?opId=' + encodeURIComponent(opId)), '读取操作时间线失败');
  }
  if (segments[0] === 'operations' && segments.length === 1) {
    if (method !== 'GET') return methodNotAllowed();
    const opId = url.searchParams.get('opId') || '';
    if (!opId) return fail('缺少 operationId', 400, 'bad_op_id');
    return wrapDoJson(await doGet(env, '/operation?opId=' + encodeURIComponent(opId)), '读取操作时间线失败');
  }
  if (segments.length === 1 && segments[0] === 'alerts') {
    if (method !== 'GET') return methodNotAllowed();
    return handleAlertsAdmin(env, method, false);
  }
  if (segments.length === 2 && segments[0] === 'alerts' && segments[1] === 'evaluate') {
    if (method !== 'POST') return methodNotAllowed();
    return handleAlertsAdmin(env, method, true);
  }
  if (segments.length === 1 && segments[0] === 'client-errors') {
    if (method === 'GET') return handleClientErrors(env, url);
    if (method === 'DELETE') return handleClearClientErrors(env);
    return methodNotAllowed();
  }
  if (segments.length === 1 && segments[0] === 'settings') {
    if (method === 'GET') return ok(await getSettings(env));
    if (method === 'POST') return handleSaveSettings(env, request);
    return methodNotAllowed();
  }
  return fail('接口不存在', 404, 'not_found');
}
