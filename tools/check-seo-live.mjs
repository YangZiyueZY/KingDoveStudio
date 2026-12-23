#!/usr/bin/env node
/**
 * 线上 SEO 冒烟检查：对 https://studio.sumuxi.cfd 做真实请求校验。
 *
 * 必须通过（失败 exit 1）：
 *   - /robots.txt 可访问且包含 Sitemap，未屏蔽 Baiduspider
 *   - /sitemap.xml 可解析，所有 <loc> 返回 200，HTML 含非空 <title>、meta description、canonical 与 application/ld+json
 *   - /rss.xml 返回 200，content-type 含 xml，且包含所有 inRss 路由链接
 *   - /llms.txt 返回 200，包含 sitemap 地址与所有可索引路由链接
 *   - 不存在的路径返回 404，且响应 HTML 含 noindex
 *   - /admin 返回 200 且 HTML 含 noindex meta
 * 仅警告（默认不影响退出码，--strict 时视为失败）：
 *   - http:// 根路径 301/308 跳转到 https
 *   - HSTS 响应头存在
 *   - /about/ 301 跳转到 /about（307/308 视为警告）
 *
 * 用法：node tools/check-seo-live.mjs [--strict]
 * 可用环境变量 SEO_SITE_URL 覆盖站点地址（默认 https://studio.sumuxi.cfd）。
 */
import { ROUTES, SITE_URL as ROUTES_SITE_URL } from '../seo/routes.mjs';

const SITE = String(process.env.SEO_SITE_URL || 'https://studio.sumuxi.cfd').trim().replace(/\/+$/, '');
const STRICT = process.argv.includes('--strict');
const SITE_ORIGIN = new URL(SITE).origin;
const ROUTES_ORIGIN = String(ROUTES_SITE_URL || '').trim().replace(/\/+$/, '');
const ROUTE_LIST = Array.isArray(ROUTES) ? ROUTES.filter((route) => route && typeof route === 'object') : [];
const INDEXABLE_ROUTES = ROUTE_LIST.filter((route) => route.inSitemap !== false);
const RSS_ROUTES = ROUTE_LIST.filter((route) => route.inRss === true);
const UA = 'Mozilla/5.0 (compatible; KingDoveStudioSEO/1.0; +' + SITE + '/)';
const TIMEOUT_MS = 20000;

const failures = [];
const warnings = [];
const pass = (message) => console.log('PASS  ' + message);
const fail = (message) => {
  failures.push(message);
  console.error('FAIL  ' + message);
};
const warn = (message) => {
  warnings.push(message);
  console.warn('WARN  ' + message);
};

function routeCleanPath(path) {
  let value = String(path ?? '/').trim();
  if (!value.startsWith('/')) value = '/' + value;
  value = value.replace(/\/{2,}/g, '/');
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value;
}

/** 与构建脚本一致的绝对地址（首页保留末尾斜杠）。 */
function routeUrl(route) {
  const path = routeCleanPath(route.path);
  return path === '/' ? ROUTES_ORIGIN + '/' : ROUTES_ORIGIN + path;
}

function decodeEntities(input) {
  return String(input ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&middot;/gi, '·')
    .replace(/&copy;/gi, '©')
    .replace(/&amp;/gi, '&');
}

function normText(input) {
  return decodeEntities(input).replace(/\s+/g, ' ').trim();
}

function parseAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match;
  while ((match = re.exec(String(tag)))) {
    const name = match[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function metaTags(html) {
  return [...String(html).matchAll(/<meta\b[^>]*>/gi)].map((match) => parseAttrs(match[0]));
}

function extractTitle(html) {
  const match = String(html).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return '';
  return normText(
    match[1]
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
}

function extractCanonical(html) {
  const links = [...String(html).matchAll(/<link\b[^>]*>/gi)].map((match) => parseAttrs(match[0]));
  const canonical = links.find((attrs) =>
    String(attrs.rel ?? '')
      .toLowerCase()
      .split(/\s+/)
      .includes('canonical')
  );
  return canonical ? decodeEntities(canonical.href ?? '').trim() : '';
}

function hasNoindex(html) {
  return metaTags(html).some(
    (attrs) =>
      String(attrs.name ?? '').toLowerCase() === 'robots' &&
      String(attrs.content ?? '')
        .toLowerCase()
        .split(/[\s,]+/)
        .includes('noindex')
  );
}

function extractDescription(html) {
  const description = metaTags(html).find((attrs) => String(attrs.name ?? '').toLowerCase() === 'description');
  return description ? normText(description.content ?? '') : '';
}

/** 统计页面内 application/ld+json 块数与可解析块数。 */
function jsonLdStats(html) {
  const blocks = [...String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attrs]) => /type\s*=\s*["']?application\/ld\+json["']?/i.test(attrs))
    .map(([, , body]) => body);
  let parsed = 0;
  for (const body of blocks) {
    try {
      JSON.parse(body);
      parsed += 1;
    } catch {
      // 解析失败只计入未解析数量
    }
  }
  return { count: blocks.length, parsed };
}

function parseRobotsGroups(text) {
  const groups = [];
  let current = null;
  let lastFieldWasAgent = false;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = line.match(/^([A-Za-z][A-Za-z-]*)\s*:\s*(.*)$/);
    if (!match) continue;
    const field = match[1].toLowerCase();
    const value = match[2].trim();
    if (field === 'user-agent') {
      if (!current || !lastFieldWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastFieldWasAgent = true;
    } else {
      if (!current) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.rules.push({ field, value });
      lastFieldWasAgent = false;
    }
  }
  return groups;
}

/** 去除末尾斜杠后比较（根路径 / 与空路径等价）。 */
function normalizeUrl(url) {
  let value = String(url ?? '').trim();
  try {
    const parsed = new URL(value);
    parsed.hash = '';
    value = parsed.toString();
  } catch {
    // 保持原值
  }
  return value.replace(/\/+$/, '');
}

async function request(url, { redirect = 'manual', timeout = TIMEOUT_MS } = {}) {
  const res = await fetch(url, {
    redirect,
    signal: AbortSignal.timeout(timeout),
    headers: {
      'user-agent': UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });
  const text = await res.text();
  return { res, text };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function describeStatus(res) {
  const location = res.headers.get('location');
  return 'HTTP ' + res.status + (location ? ' → ' + location : '');
}

async function checkRobots() {
  let text = '';
  try {
    const result = await request(SITE + '/robots.txt');
    if (result.res.status !== 200) {
      fail('/robots.txt 返回 ' + describeStatus(result.res));
      return;
    }
    text = result.text;
  } catch (err) {
    fail('/robots.txt 请求失败: ' + err.message);
    return;
  }
  if (!/^\s*sitemap\s*:/im.test(text)) {
    fail('/robots.txt 可访问但未包含 Sitemap 指令');
  } else {
    pass('/robots.txt 可访问（200）且包含 Sitemap');
  }
  const blockingGroup = parseRobotsGroups(text).find(
    (group) =>
      group.agents.includes('baiduspider') &&
      group.rules.some((rule) => rule.field === 'disallow' && rule.value === '/')
  );
  if (blockingGroup) {
    fail('/robots.txt 存在屏蔽 Baiduspider 的组（User-agent: Baiduspider + Disallow: /）');
  } else {
    pass('/robots.txt 未屏蔽 Baiduspider');
  }
}

async function checkSitemap() {
  let locs = [];
  try {
    const { res, text } = await request(SITE + '/sitemap.xml');
    if (res.status !== 200) {
      fail('/sitemap.xml 返回 ' + describeStatus(res));
      return;
    }
    locs = [...text.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)]
      .map((match) => decodeEntities(match[1]).trim())
      .filter(Boolean);
    if (!locs.length) {
      fail('/sitemap.xml 可访问但未解析出任何 <loc>');
      return;
    }
    if (new Set(locs).size !== locs.length) {
      fail('/sitemap.xml 存在重复的 <loc>');
      return;
    }
    pass('/sitemap.xml 可解析，共 ' + locs.length + ' 个 <loc>');
  } catch (err) {
    fail('/sitemap.xml 请求失败: ' + err.message);
    return;
  }

  const results = await mapLimit(locs, 4, async (loc) => {
    try {
      const { res, text } = await request(loc);
      if (res.status !== 200) return { loc, ok: false, reason: '返回 ' + describeStatus(res) };
      const problems = [];
      const title = extractTitle(text);
      if (!title) problems.push('缺少非空 <title>');
      const canonical = extractCanonical(text);
      if (!canonical) problems.push('缺少 canonical');
      else if (normalizeUrl(canonical) !== normalizeUrl(loc)) problems.push('canonical 不匹配（' + canonical + '）');
      const description = extractDescription(text);
      if (!description) problems.push('缺少非空 meta description');
      const ld = jsonLdStats(text);
      if (!ld.count) problems.push('缺少 application/ld+json');
      else if (!ld.parsed) problems.push('application/ld+json 无法解析');
      if (problems.length) return { loc, ok: false, reason: problems.join('；') };
      return { loc, ok: true };
    } catch (err) {
      return { loc, ok: false, reason: '请求失败: ' + err.message };
    }
  });

  for (const result of results) {
    if (result.ok) pass(result.loc + ' 200，title/canonical/description/JSON-LD 正常');
    else fail(result.loc + ' 校验失败: ' + result.reason);
  }
}

async function checkRss() {
  try {
    const { res, text } = await request(SITE + '/rss.xml');
    if (res.status !== 200) {
      fail('/rss.xml 返回 ' + describeStatus(res));
      return;
    }
    const contentType = res.headers.get('content-type') || '';
    if (!/xml/i.test(contentType)) {
      fail('/rss.xml 的 content-type 不含 xml（' + (contentType || '缺失') + '）');
    } else {
      pass('/rss.xml 200，content-type 含 xml（' + contentType + '）');
    }
    const decoded = decodeEntities(text);
    const missing = RSS_ROUTES.map(routeUrl).filter((url) => !decoded.includes(url));
    if (missing.length) {
      fail('/rss.xml 缺少 inRss 路由链接: ' + missing.join(', '));
    } else {
      pass('/rss.xml 包含全部 ' + RSS_ROUTES.length + ' 个 inRss 路由链接');
    }
  } catch (err) {
    fail('/rss.xml 请求失败: ' + err.message);
  }
}

async function checkLlms() {
  try {
    const { res, text } = await request(SITE + '/llms.txt');
    if (res.status !== 200) {
      fail('/llms.txt 返回 ' + describeStatus(res));
      return;
    }
    const decoded = decodeEntities(text);
    const missing = [];
    const sitemapUrl = ROUTES_ORIGIN + '/sitemap.xml';
    if (!decoded.includes(sitemapUrl)) missing.push('Sitemap 地址 ' + sitemapUrl);
    for (const route of INDEXABLE_ROUTES) {
      const url = routeUrl(route);
      if (!decoded.includes(url)) missing.push(url);
    }
    if (missing.length) {
      fail('/llms.txt 缺少: ' + missing.join(', '));
    } else {
      pass('/llms.txt 200，包含 Sitemap 地址与全部 ' + INDEXABLE_ROUTES.length + ' 个可索引路由链接');
    }
  } catch (err) {
    fail('/llms.txt 请求失败: ' + err.message);
  }
}

async function check404() {
  const url = SITE + '/__seo_smoke_404__';
  try {
    const { res, text } = await request(url);
    if (res.status !== 404) {
      fail('不存在路径应返回 404，实际 ' + describeStatus(res) + '（' + url + '）');
      return;
    }
    if (!hasNoindex(text)) {
      fail('不存在路径返回 404，但响应 HTML 未包含 noindex meta（' + url + '）');
      return;
    }
    pass('不存在路径返回 404 且 HTML 含 noindex meta');
  } catch (err) {
    fail('不存在路径请求失败: ' + err.message);
  }
}

async function checkAdmin() {
  try {
    const { res, text } = await request(SITE + '/admin', { redirect: 'follow' });
    if (res.status !== 200) {
      fail('/admin 返回 ' + describeStatus(res));
      return;
    }
    if (!hasNoindex(text)) {
      fail('/admin 返回 200 但 HTML 未包含 noindex meta');
      return;
    }
    pass('/admin 200 且 HTML 包含 noindex meta');
  } catch (err) {
    fail('/admin 请求失败: ' + err.message);
  }
}

// ---------- 仅警告项（Cloudflare 控制台配置） ----------

async function checkHttpToHttps() {
  const httpUrl = SITE.replace(/^https:/i, 'http:') + '/';
  if (!httpUrl.startsWith('http://')) return;
  try {
    const res = await fetch(httpUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': UA },
    });
    const location = res.headers.get('location') || '';
    let target = null;
    try {
      target = new URL(location, httpUrl);
    } catch {
      // 无 Location
    }
    const redirectsToHttps =
      (res.status === 301 || res.status === 308) &&
      target &&
      target.protocol === 'https:' &&
      target.host === SITE_ORIGIN.replace(/^https:\/\//, '');
    if (redirectsToHttps) {
      pass('http:// 根路径 ' + res.status + ' 跳转到 ' + target.toString());
    } else {
      warn('http:// 根路径未 301/308 跳转到 https（' + describeStatus(res) + '）');
    }
  } catch (err) {
    warn('http:// 根路径请求失败: ' + err.message);
  }
}

async function checkHsts() {
  try {
    const { res } = await request(SITE + '/');
    const hsts = res.headers.get('strict-transport-security');
    if (hsts) {
      pass('HSTS 响应头存在: ' + hsts);
    } else {
      warn('缺少 HSTS 响应头（Strict-Transport-Security），需在 Cloudflare 控制台开启');
    }
  } catch (err) {
    warn('获取 HSTS 响应头失败: ' + err.message);
  }
}

async function checkTrailingSlash() {
  const url = SITE + '/about/';
  try {
    const { res } = await request(url);
    const location = res.headers.get('location') || '';
    let target = null;
    try {
      target = new URL(location, url);
    } catch {
      // 无 Location
    }
    const pointsToAbout =
      target &&
      target.origin === SITE_ORIGIN &&
      target.pathname.replace(/\/+$/, '') === '/about';
    if (res.status === 301 && pointsToAbout) {
      pass('/about/ 301 跳转到 /about');
    } else if ((res.status === 307 || res.status === 308) && pointsToAbout) {
      warn('/about/ 使用 ' + res.status + ' 临时重定向到 /about（建议改为 301 永久重定向）');
    } else if (res.status === 301) {
      warn('/about/ 返回 301，但 Location 不是 /about（' + (location || '缺失') + '）');
    } else {
      warn('/about/ 未跳转到 /about（' + describeStatus(res) + '）');
    }
  } catch (err) {
    warn('/about/ 请求失败: ' + err.message);
  }
}

async function main() {
  console.log('SEO live smoke check — ' + SITE + (STRICT ? '（--strict：警告视为失败）' : ''));
  await checkRobots();
  await checkSitemap();
  await checkRss();
  await checkLlms();
  await check404();
  await checkAdmin();
  await checkHttpToHttps();
  await checkHsts();
  await checkTrailingSlash();

  const strictFailures = STRICT ? warnings.length : 0;
  if (failures.length || strictFailures) {
    console.error(
      'SEO live smoke check 失败：' +
        failures.length +
        ' 个失败' +
        (STRICT ? '，' + warnings.length + ' 个警告（--strict 下视为失败）' : '')
    );
    process.exitCode = 1;
  } else {
    console.log(
      'SEO live smoke check 通过' + (warnings.length ? '（含 ' + warnings.length + ' 个警告）' : '（无警告）')
    );
  }
}

main().catch((err) => {
  console.error('SEO live smoke check 运行异常: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
});
