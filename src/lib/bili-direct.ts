/** B 站 CDN 直链分类与显式 302 直连白名单。 */

export interface BiliCdnInfo {
  host: string;
  os: string;
  isIpv6Oi: boolean;
  tier: 'preferred' | 'ok' | 'low';
  directEligible: boolean;
}

function hostMatches(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith('.' + suffix);
}

/** 判断 hostname 是否带 mcdn（PCDN）标签。 */
export function isMcdnHost(host: string): boolean {
  const h = (host || '').toLowerCase();
  return h.split('.').some((label) => label.includes('mcdn'));
}

/**
 * 原生 302 直连专用白名单（比 /api/proxy 更严）：
 * 只允许 bilivideo.com / bilivideo.cn / akamaized.net 等 CDN 域，排除 mountaintoys.cn 高 403 PCDN。
 */
export function biliDirectAllowedHost(host: string): boolean {
  const h = (host || '').toLowerCase();
  if (!h || hostMatches(h, 'mountaintoys.cn')) return false;
  return (
    hostMatches(h, 'bilivideo.com')
    || hostMatches(h, 'bilivideo.cn')
    || hostMatches(h, 'akamaized.net')
    || hostMatches(h, 'acgvideo.com')
    || hostMatches(h, 'szbdyd.com')
  );
}

/** 判断 oi 参数是否为 IPv6 编码（B 站 IPv4 oi 是 32 位整数，IPv6 编码后远超 2^32）。 */
export function isIpv6OiValue(oi: string | null): boolean {
  if (!oi || !/^\d+$/.test(oi)) return false;
  try {
    return BigInt(oi) > BigInt('4294967295');
  } catch (e) {
    return false;
  }
}

export function classifyBiliCdnUrl(urlStr: string): BiliCdnInfo {
  const fallback: BiliCdnInfo = { host: '', os: '', isIpv6Oi: false, tier: 'low', directEligible: false };
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch (e) {
    return fallback;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
    return fallback;
  }
  const host = parsed.hostname.toLowerCase();
  const os = parsed.searchParams.get('os') || '';
  const isIpv6Oi = isIpv6OiValue(parsed.searchParams.get('oi'));
  const directEligible = biliDirectAllowedHost(host);

  let tier: 'preferred' | 'ok' | 'low' = 'ok';
  const isPreferredMirror =
    (hostMatches(host, 'bilivideo.com') && !isMcdnHost(host))
    || hostMatches(host, 'akamaized.net');
  if (isMcdnHost(host) || hostMatches(host, 'mountaintoys.cn') || isIpv6Oi) {
    // mcdn PCDN 常绑定地区/运营商，IPv6 oi 原生直连兼容性也较差，统一降权
    tier = 'low';
  } else if (isPreferredMirror) {
    tier = 'preferred';
  }
  return { host, os, isIpv6Oi, tier, directEligible };
}

/** 从流（dash stream 或 durl）里挑一个最适合原生直连的 URL；找不到返回 ''。 */
export function pickPreferredBiliDirectUrl(streamOrDurl: Record<string, unknown> | null | undefined): string {
  if (!streamOrDurl || typeof streamOrDurl !== 'object') return '';
  const main = typeof streamOrDurl.baseUrl === 'string' && streamOrDurl.baseUrl
    ? streamOrDurl.baseUrl
    : (typeof streamOrDurl.url === 'string' ? streamOrDurl.url : '');
  const rawBackups = Array.isArray(streamOrDurl.backupUrls)
    ? streamOrDurl.backupUrls
    : (Array.isArray(streamOrDurl.backup_url) ? streamOrDurl.backup_url : []);
  const candidates = [main, ...rawBackups].filter((u): u is string => typeof u === 'string' && u.length > 0);
  let firstEligible = '';
  for (const candidate of candidates) {
    const info = classifyBiliCdnUrl(candidate);
    if (!info.directEligible) continue;
    if (info.tier === 'preferred') return candidate;
    if (!firstEligible) firstEligible = candidate;
  }
  return firstEligible;
}

/** TV 直链允许的端口：CDN IP 节点用 8000/4480，域名镜像用 80/443（URL 默认端口在 URL.port 里是空串）。 */
export const TV_DIRECT_PORTS: ReadonlySet<string> = new Set(['', '80', '443', '8000', '4480']);

/**
 * 公网 IPv4 字面量判断（防 SSRF）：拒绝 0/8、10/8、100.64/10、127/8、169.254/16、172.16/12、
 * 192.168/16、224/4、240/4。域名、IPv6 字面量以及带前导零等非规范写法一律返回 false。
 */
export function isPublicIpv4(host: string): boolean {
  const parts = (host || '').trim().split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return false;
    const value = Number(part);
    if (value > 255) return false;
    octets.push(value);
  }
  const [a, b] = octets;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10
  if (a === 127) return false; // 127.0.0.0/8
  if (a === 169 && b === 254) return false; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a >= 224) return false; // 224.0.0.0/4 组播 + 240.0.0.0/4 保留（含 255.255.255.255 广播）
  return true;
}

/**
 * B 站 TV 端 DASH 直链（/api/dl 的 src='tv' 分支）放行判定：
 * 端口 ∈ {'', '80', '443', '8000', '4480'}；pathname 含 /upgcxcode/；
 * 主机命中 biliDirectAllowedHost，或是公网 IPv4 字面量（TV playurl 会发 http://<IP>:8000/v1/resource/...）。
 * IPv6 字面量一律拒绝；协议由调用方（routes/dl.ts）另行约束为 http/https。
 */
export function isTvDirectTarget(u: URL): boolean {
  if (!TV_DIRECT_PORTS.has(u.port)) return false;
  if (!u.pathname.includes('/upgcxcode/')) return false;
  const host = (u.hostname || '').toLowerCase();
  if (!host || host.startsWith('[') || host.includes(':')) return false; // IPv6 字面量（URL 里带方括号）
  if (biliDirectAllowedHost(host)) return true;
  return isPublicIpv4(host);
}
