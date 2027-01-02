import type { Env } from './env';
import type { AccountMeta, AccountProfile, Service, Settings } from './types';
import { DEFAULT_SETTINGS } from './types';
import { cookieString, maskValue, parseCookieString } from './lib/cookie';
import { randomToken } from './lib/crypto';
import { storeDelete, storeGetText, storeSetText } from './lib/cache-store';

const SETTINGS_KEY = 'settings';
const accountsKey = (service: Service) => `accounts:${service}`;
const accountCookieKey = (service: Service, id: string) => `account:${service}:${id}`;
const defaultKey = (service: Service) => `default:${service}`;

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isRecord(base) || !isRecord(patch)) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = isRecord(value) && isRecord((base as Record<string, unknown>)[key])
      ? deepMerge((base as Record<string, unknown>)[key], value)
      : value;
  }
  return out as T;
}

export async function getSettings(env: Env): Promise<Settings> {
  // 设置存 DO（settings 键永不过期），读不到再回退 KV（迁移前的旧数据）。
  const raw = await storeGetText(env, SETTINGS_KEY);
  if (!raw) return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as Settings;
  try {
    return deepMerge(JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as Settings, JSON.parse(raw));
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as Settings;
  }
}

export async function saveSettings(env: Env, patch: DeepPartial<Settings>): Promise<Settings> {
  const current = await getSettings(env);
  const next = deepMerge(current, patch);
  await storeSetText(env, SETTINGS_KEY, JSON.stringify(next));
  return next;
}

async function readAccountsRaw(env: Env, service: Service): Promise<AccountMeta[]> {
  const raw = await storeGetText(env, accountsKey(service));
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? (list as AccountMeta[]) : [];
  } catch {
    return [];
  }
}

async function writeAccountsRaw(env: Env, service: Service, list: AccountMeta[]): Promise<void> {
  const stored = list.map((item) => {
    const copy: Partial<AccountMeta> = { ...item };
    delete copy.isDefault;
    return copy;
  });
  await storeSetText(env, accountsKey(service), JSON.stringify(stored));
}

export async function getDefaultId(env: Env, service: Service): Promise<string> {
  return await storeGetText(env, defaultKey(service));
}

export async function listAccounts(env: Env, service: Service): Promise<AccountMeta[]> {
  const [list, defaultId] = await Promise.all([readAccountsRaw(env, service), getDefaultId(env, service)]);
  return list.map((item) => ({ ...item, isDefault: item.id === defaultId }));
}

export async function getDefaultAccount(env: Env, service: Service): Promise<AccountMeta | null> {
  const list = await listAccounts(env, service);
  return list.find((item) => item.isDefault && item.enabled) || list.find((item) => item.enabled) || null;
}

export async function getAccountCookie(env: Env, service: Service, id: string): Promise<string> {
  if (!id) return '';
  return await storeGetText(env, accountCookieKey(service, id));
}

export async function getDefaultCookie(env: Env, service: Service): Promise<string> {
  const account = await getDefaultAccount(env, service);
  if (!account) return '';
  return getAccountCookie(env, service, account.id);
}

export function normalizeCookie(service: Service, raw: string): string {
  const text = (raw || '').trim();
  if (!text) throw new Error('Cookie 不能为空');
  let map = parseCookieString(text);
  if (!text.includes('=') && text.length > 20) {
    map = service === 'netease' ? { MUSIC_U: text } : { SESSDATA: text };
  }
  if (service === 'netease') {
    if (!map.MUSIC_U) throw new Error('Cookie 中缺少 MUSIC_U');
    if (!map.os) map.os = 'pc';
    if (!map.appver) map.appver = '8.9.70';
    return cookieString(map);
  }
  if (!map.SESSDATA) throw new Error('Cookie 中缺少 SESSDATA');
  return cookieString(map);
}

export function previewCookie(service: Service, cookie: string): string {
  const map = parseCookieString(cookie);
  if (service === 'netease') return map.MUSIC_U ? `MUSIC_U=${maskValue(map.MUSIC_U)}` : '—';
  return map.SESSDATA ? `SESSDATA=${maskValue(map.SESSDATA)}` : '—';
}

export function accountMatchesProfile(service: Service, meta: AccountMeta, profile: AccountProfile): boolean {
  if (service === 'netease') {
    return profile.uid !== undefined && profile.uid !== null && meta.uid !== undefined && String(meta.uid) === String(profile.uid);
  }
  return profile.mid !== undefined && profile.mid !== null && meta.mid !== undefined && String(meta.mid) === String(profile.mid);
}

export async function upsertAccount(
  env: Env,
  service: Service,
  rawCookie: string,
  profile: AccountProfile,
  name?: string,
): Promise<AccountMeta> {
  const cookie = normalizeCookie(service, rawCookie);
  const list = await readAccountsRaw(env, service);
  const now = Date.now();
  let meta = list.find((item) => accountMatchesProfile(service, item, profile));
  if (!meta) {
    meta = {
      id: `${service === 'netease' ? 'ne' : 'bl'}_${randomToken(6)}`,
      service,
      name: '',
      enabled: true,
      isDefault: false,
      cookiePreview: '',
      createdAt: now,
    };
    list.push(meta);
  }
  meta.name = (name || '').trim() || meta.name || profile.name || (service === 'netease' ? '网易云账号' : '哔哩哔哩账号');
  if (profile.uid !== undefined) meta.uid = profile.uid;
  if (profile.mid !== undefined) meta.mid = profile.mid;
  if (profile.vipType !== undefined) meta.vipType = profile.vipType;
  if (profile.vipStatus !== undefined) meta.vipStatus = profile.vipStatus;
  if (profile.vipLabel) meta.vipLabel = profile.vipLabel;
  if (profile.level !== undefined) meta.level = profile.level;
  meta.cookiePreview = previewCookie(service, cookie);
  meta.enabled = true;
  meta.verifyOk = true;
  meta.verifyMessage = '登录成功';
  meta.lastVerifiedAt = now;
  await storeSetText(env, accountCookieKey(service, meta.id), cookie);
  await writeAccountsRaw(env, service, list);
  const defaultId = await getDefaultId(env, service);
  if (!defaultId) await storeSetText(env, defaultKey(service), meta.id);
  const finalDefault = defaultId || meta.id;
  return { ...meta, isDefault: meta.id === finalDefault };
}

export async function setDefaultAccount(env: Env, service: Service, id: string): Promise<boolean> {
  const list = await readAccountsRaw(env, service);
  if (!list.some((item) => item.id === id)) return false;
  await storeSetText(env, defaultKey(service), id);
  return true;
}

export async function deleteAccount(env: Env, service: Service, id: string): Promise<boolean> {
  const list = await readAccountsRaw(env, service);
  const next = list.filter((item) => item.id !== id);
  if (next.length === list.length) return false;
  await writeAccountsRaw(env, service, next);
  await storeDelete(env, accountCookieKey(service, id));
  const defaultId = await getDefaultId(env, service);
  if (defaultId === id) {
    const fallback = next.find((item) => item.enabled) || next[0];
    if (fallback) await storeSetText(env, defaultKey(service), fallback.id);
    else await storeDelete(env, defaultKey(service));
  }
  return true;
}

export async function renameAccount(env: Env, service: Service, id: string, name: string): Promise<boolean> {
  const clean = (name || '').trim().slice(0, 40);
  if (!clean) return false;
  const list = await readAccountsRaw(env, service);
  const item = list.find((entry) => entry.id === id);
  if (!item) return false;
  item.name = clean;
  await writeAccountsRaw(env, service, list);
  return true;
}

export async function setAccountEnabled(env: Env, service: Service, id: string, enabled: boolean): Promise<boolean> {
  const list = await readAccountsRaw(env, service);
  const item = list.find((entry) => entry.id === id);
  if (!item) return false;
  item.enabled = enabled;
  await writeAccountsRaw(env, service, list);
  return true;
}

export async function updateAccountVerify(
  env: Env,
  service: Service,
  id: string,
  verify: { ok: boolean; message?: string; vipLabel?: string; level?: number; name?: string },
): Promise<AccountMeta | null> {
  const list = await readAccountsRaw(env, service);
  const item = list.find((entry) => entry.id === id);
  if (!item) return null;
  item.verifyOk = verify.ok;
  item.verifyMessage = verify.message || (verify.ok ? '验证通过' : '验证失败');
  item.lastVerifiedAt = Date.now();
  if (verify.vipLabel) item.vipLabel = verify.vipLabel;
  if (verify.level !== undefined) item.level = verify.level;
  if (verify.name) item.name = verify.name;
  await writeAccountsRaw(env, service, list);
  const defaultId = await getDefaultId(env, service);
  return { ...item, isDefault: item.id === defaultId };
}

export async function touchAccount(env: Env, service: Service, id: string): Promise<void> {
  const list = await readAccountsRaw(env, service);
  const item = list.find((entry) => entry.id === id);
  if (!item) return;
  item.lastUsedAt = Date.now();
  await writeAccountsRaw(env, service, list);
}
