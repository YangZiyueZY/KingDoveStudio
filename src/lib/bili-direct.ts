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
