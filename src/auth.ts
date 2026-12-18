import type { Env } from './env';
import { hmacSha256Hex, randomToken, sha256Hex, timingSafeEqual } from './lib/crypto';
import { parseCookieHeader } from './lib/cookie';

const COOKIE_NAME = 'bs_admin';
const MAX_AGE = 7 * 24 * 3600;

function secretOf(env: Env): string {
  return env.SESSION_SECRET || env.ADMIN_PASSWORD || '';
}

export function adminConfigured(env: Env): boolean {
  return Boolean(env.ADMIN_PASSWORD);
}

export async function verifyAdminPassword(env: Env, password: string): Promise<boolean> {
  if (!env.ADMIN_PASSWORD) return false;
  const [expected, actual] = await Promise.all([sha256Hex(env.ADMIN_PASSWORD), sha256Hex(password || '')]);
  return timingSafeEqual(expected, actual);
}

export async function createAdminSession(env: Env, secure = true): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + MAX_AGE;
  const payload = `v1.${exp}.${randomToken(12)}`;
  const signature = await hmacSha256Hex(secretOf(env), payload);
  const parts = [`${COOKIE_NAME}=${payload}.${signature}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${MAX_AGE}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearAdminSession(secure = true): string {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export async function isAdmin(request: Request, env: Env): Promise<boolean> {
  const secret = secretOf(env);
  if (!secret) return false;
  const cookies = parseCookieHeader(request.headers.get('cookie'));
  const raw = cookies[COOKIE_NAME];
  if (!raw) return false;
  const parts = raw.split('.');
  if (parts.length !== 4) return false;
  const payload = parts.slice(0, 3).join('.');
  const signature = parts[3];
  const expected = await hmacSha256Hex(secret, payload);
  if (!timingSafeEqual(signature, expected)) return false;
  const exp = Number(parts[1]);
  return Number.isFinite(exp) && exp > Math.floor(Date.now() / 1000);
}
