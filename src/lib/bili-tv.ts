// B 站 TV 端（ott / android_tv_yst）常量、签名与直链分类工具。
// 契约见 plans/2027-01-02-实施契约-v3.md 第 1 节。
// 约定：本文件只放常量与纯函数，**不发任何网络请求**（请求统一走 services/bilibili.ts）。
import type { Env } from '../env';
import { md5Hex } from './crypto';
import { isAllowedProxyHost } from './proxy';

/** TV 端 UA（只给 ott 接口用；api.bilibili.com 的 web 接口仍用 UA_PC）。 */
export const UA_TV =
  'Mozilla/5.0 BiliTV/1.9.0.2 os/android model/HEY2-W09 mobi_app/android_tv_yst ' +
  'build/109002 channel/master innerVer/109002 osVer/14 network/0';

/** TV 端业务域名（/x/tv/playurl、/x/tv/account/myinfo）。注意不是 api.bilibili.com。 */
export const TV_HOST = 'https://api.snm0516.aisee.tv';
/** TV 端扫码登录域名。注意不是 passport.bilibili.com（用它会 -400）。 */
export const TV_PASSPORT_HOST = 'https://passport.snm0516.aisee.tv';

// ── 内置默认值（appkey/appsec 是公开常量）。运行时优先用 env 覆盖，见 tvConfig()。── //
export const TV_APPKEY = '4409e2ce8ffd12b8';
export const TV_APPSEC = '59b43e04ad6965f34319062b478f83dd';
export const TV_BUVID = 'XX7B26E7A06B34127B68A2600762DF234BEC0';
/** 游客 access_key：没有 TV 账号会话、也没配 env 时用它。 */
export const TV_DEFAULT_ACCESS_KEY = '643f5d6131c36d553566c370a0848a11';

/** env 里可覆盖 TV 端凭据的字段（Env 结构上满足本接口）。 */
export interface TvConfigEnv {
  BILI_TV_APPKEY?: string;
  BILI_TV_APPSEC?: string;
  BILI_TV_BUVID?: string;
  BILI_TV_ACCESS_KEY?: string;
}

export interface TvConfig {
  appkey: string;
  appsec: string;
  buvid: string;
  /** 缺省 access_key（不含 KV 里的 TV 账号会话，那一层由 services 自己叠加）。 */
  accessKey: string;
}

function pickText(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || fallback;
}

/**
 * 生效的 TV 端配置：env 覆盖优先，缺省回落到内置常量。
 * 模块级常量读不到 env，所以凡是要用 env 覆盖值的地方都先取 tvConfig(env)。
 */
export function tvConfig(env?: Partial<TvConfigEnv> | Env | null): TvConfig {
  const source = (env ?? {}) as Partial<TvConfigEnv>;
  return {
    appkey: pickText(source.BILI_TV_APPKEY, TV_APPKEY),
    appsec: pickText(source.BILI_TV_APPSEC, TV_APPSEC),
    buvid: pickText(source.BILI_TV_BUVID, TV_BUVID),
    accessKey: pickText(source.BILI_TV_ACCESS_KEY, TV_DEFAULT_ACCESS_KEY),
  };
}

/** 每个 TV 端接口都带的公共参数（对应参考实现的 COMMON）。 */
export function tvCommonParams(cfg: TvConfig = tvConfig()): Record<string, string> {
  return {
    appkey: cfg.appkey,
    build: '109002',
    mobi_app: 'android_tv_yst',
    platform: 'android',
    fourk: '1',
  };
}

/**
 * TV 端接口签名 query：
 *   缺 ts 时自动补 ts=Math.floor(Date.now()/1000)；
 *   keys 升序，encodeURIComponent(k)=encodeURIComponent(v) 拼 '&'；
 *   sign = md5(query + appsec)；返回 'query&sign=...'。
 * 与参考实现（bili.mjs signedQuery / auth.mjs tvSignQuery）逐字节一致：
 * 值为 undefined/null 的键按空串参与签名（不丢键）。
 */
export function tvSignedQuery(
  params: Record<string, string | number | boolean | undefined>,
  appsec: string = TV_APPSEC,
): string {
  const all: Record<string, string> = {};
  for (const [key, value] of Object.entries(params ?? {})) {
    all[key] = String(value ?? '');
  }
  if (!all.ts) all.ts = String(Math.floor(Date.now() / 1000));
  const query = Object.keys(all)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(all[key])}`)
    .join('&');
  return `${query}&sign=${md5Hex(query + appsec)}`;
}

// ── 直链分类（A 类可经本站 /api/proxy 代理；B/C 类只能直连或工具模式）── //

const TV_PROXYABLE_PORTS = new Set(['', '80', '443']);

/**
 * 该 TV 直链能否走本站代理：host 命中 isAllowedProxyHost(host,'bilibili')，
 * 且端口 ∈ {80,443}（URL 解析后无显式端口即为空串）。
 */
export function isProxyableTvUrl(url: string): boolean {
  const text = typeof url === 'string' ? url.trim() : '';
  if (!text) return false;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!TV_PROXYABLE_PORTS.has(parsed.port)) return false;
  return isAllowedProxyHost(parsed.hostname, 'bilibili');
}

export interface TvStreamLike {
  baseUrl?: string;
  backupUrls?: string[];
}

/** baseUrl → backupUrls 顺序的全部非空候选。 */
function tvCandidates(stream: TvStreamLike | null | undefined): string[] {
  if (!stream || typeof stream !== 'object') return [];
  const out: string[] = [];
  const base = typeof stream.baseUrl === 'string' ? stream.baseUrl.trim() : '';
  if (base) out.push(base);
  for (const item of Array.isArray(stream.backupUrls) ? stream.backupUrls : []) {
    const text = typeof item === 'string' ? item.trim() : '';
    if (text) out.push(text);
  }
  return out;
}

/** 首个 A 类（可代理）候选；没有则返回 ''。 */
export function pickTvProxyableUrl(stream: TvStreamLike): string {
  return tvCandidates(stream).find((url) => isProxyableTvUrl(url)) || '';
}

/** 任意候选：A 类优先，其次按 baseUrl → backupUrls 顺序取第一个非空；都没有则 ''。 */
export function pickTvDirectUrl(stream: TvStreamLike): string {
  const candidates = tvCandidates(stream);
  return candidates.find((url) => isProxyableTvUrl(url)) || candidates[0] || '';
}

// ── 设备指纹 ── //

const TV_STATISTICS = '{"appId":"18","platform":"3","version":"109002"}';

/**
 * TV playurl 的整套设备/客户端指纹参数（照抄参考实现 bili.mjs:466-485，别随意删）。
 * 公共参数（appkey/build/mobi_app/platform/fourk）由 tvCommonParams 提供。
 */
export function tvPlayurlDeviceParams(): Record<string, string> {
  return {
    brand: 'HONOR',
    channel: 'master',
    child_lock: '0',
    cpu: 'qcom',
    explor_attr: '0',
    first_start: '0',
    from_out: '0',
    from_outside: '0',
    guest_access_key: 'GT_9694416520739',
    guest_id: '9694416520739',
    memory: '7662',
    mode_switch: 'true',
    model: 'HEY2-W09',
    mpi_id: '',
    mpi_model: 'HEY2-W09',
    mpi_type: '',
    product_top_speed: '0',
    resource_id: '',
    statistics: TV_STATISTICS,
    sys_ver: '34',
    teenager_mode: '1',
    top_speed: '0',
    tv_brand: 'master',
    uid: '0',
    build_sn: '33502408',
  };
}

function randHex(count: number): string {
  const bytes = new Uint8Array(Math.ceil(count / 2));
  crypto.getRandomValues(bytes);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out.slice(0, count);
}

/** yyyyMMddHHmmss（参考实现用本机时间拼 fingerprint）。 */
function stampNow(): string {
  const now = new Date();
  const pad = (value: number, length = 2): string => String(value).padStart(length, '0');
  return (
    String(now.getFullYear()) +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds())
  );
}

/**
 * TV 扫码登录的设备指纹（照抄参考实现 server/auth.mjs:515-575）。
 * 同一次登录流程（auth_code → poll）内必须保持稳定，所以由调用方保存进 KV；
 * 每次新的登录流程调用一次本函数即换一套 fingerprint / login_session_id。
 */
export function tvQrDeviceParams(cfg: TvConfig = tvConfig()): Record<string, string> {
  const fingerprint = stampNow() + randHex(40);
  return {
    appkey: cfg.appkey,
    bili_local_id: 'Pw09DT0NPQ09DT0NcQ1x',
    brand: 'HONOR',
    build: '109002',
    build_sn: '33502408',
    buvid: cfg.buvid,
    channel: 'master',
    child_lock: '0',
    cpu: 'qcom',
    device: 'HONOR',
    device_id: 'Pw09DT0NPQ09DT0NcQ1x',
    device_name: 'HNHEY2-Q',
    device_platform: 'Android14HONORHEY2-W09',
    device_tourist_id: '9694416520739',
    explor_attr: '0',
    extend: '{"option":"4"}',
    fingerprint,
    first_start: '0',
    fourk: '1',
    from_out: '0',
    gourl: '',
    guest_access_key: 'GT_9694416520739',
    guest_id: '9694416520739',
    guid: cfg.buvid,
    local_fingerprint: fingerprint,
    local_id: cfg.buvid,
    login_session_id: randHex(32),
    memory: '7662',
    mobi_app: 'android_tv_yst',
    mode_switch: 'true',
    model: 'HEY2-W09',
    mpi_id: '',
    mpi_model: 'HEY2-W09',
    mpi_type: '',
    networkstate: '',
    platform: 'android',
    product_top_speed: '0',
    resource_id: '',
    spm_id: 'ott-platform.ott.me.me-all.all.click',
    statistics: TV_STATISTICS,
    sys_ver: '34',
    teenager_mode: '3',
    top_speed: '0',
    tv_brand: 'master',
    uid: '0',
  };
}
