#!/usr/bin/env node
/**
 * 静态 SEO 校验：构建产物（public/）与 seo/routes.mjs 元数据是否一致。
 *
 * 仅使用 Node 内置模块。校验失败时打印全部问题并以非零退出码结束；
 * 警告（如页面存在多个 H1）不会导致失败。
 *
 * 用法：node tools/check-seo.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HOME_VIEW_META, ROUTES, SITE_URL } from '../seo/routes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = join(ROOT, 'public');
const ORIGIN = String(SITE_URL || '').trim().replace(/\/+$/, '');
const errors = [];
const warnings = [];
const error = (message) => errors.push(message);
const warn = (message) => warnings.push(message);

if (!ORIGIN) {
  console.error('ERROR seo/routes.mjs 未导出有效的 SITE_URL');
  process.exit(1);
}

// ---------- 基础文本工具 ----------

/** 解码常见 HTML 实体（&amp; 必须最后处理，避免二次解码）。 */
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

/** 合并空白并解码实体。 */
function normText(input) {
  return decodeEntities(input).replace(/\s+/g, ' ').trim();
}

/** 去掉标签、脚本/样式与注释，得到可见文本。 */
function visibleText(html) {
  return normText(
    String(html ?? '')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
}

function stripTags(input) {
  return visibleText(String(input ?? '').replace(/<!--[\s\S]*?-->/g, ' '));
}

/** 解析标签属性（双引号/单引号/无引号）。 */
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
  return [...String(html).matchAll(/<meta\b[^>]*>/gi)].map((m) => parseAttrs(m[0]));
}

function linkTags(html) {
  return [...String(html).matchAll(/<link\b[^>]*>/gi)].map((m) => parseAttrs(m[0]));
}

function relTokens(attrs) {
  return String(attrs.rel ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/** 与键顺序无关的稳定 JSON 序列化，用于对象深比较。 */
function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}

// ---------- 路由工具 ----------

function cleanPath(path) {
  let value = String(path ?? '/').trim();
  if (!value.startsWith('/')) value = '/' + value;
  value = value.replace(/\/{2,}/g, '/');
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value;
}

/** 路由对应的绝对 URL（首页保留末尾斜杠，其余为 clean URL）。 */
function routeUrl(route) {
  const path = cleanPath(route.path);
  return path === '/' ? ORIGIN + '/' : ORIGIN + path;
}

/** 归类页面类型，兼容 kind 缺省或近义写法。 */
function routeKind(route) {
  const kind = String(route?.kind ?? '').toLowerCase();
  const path = cleanPath(route?.path);
  if (path === '/' || kind === 'home' || kind === 'website') return 'home';
  if (kind === 'faq' || Array.isArray(route?.faq)) return 'faq';
  if (kind === 'guide' || kind === 'article' || kind === 'techarticle' || path.startsWith('/guide/')) return 'guide';
  if (kind === 'changelog' || path === '/changelog') return 'changelog';
  return 'page';
}

function pageFile(route) {
  const file = String(route?.file ?? '').replace(/^\/+/, '');
  return join(PUBLIC_DIR, file);
}

function readPage(route) {
  const label = cleanPath(route?.path);
  if (!route || !route.file || typeof route.file !== 'string') {
    error(`${label}: route.file 缺失`);
    return null;
  }
  const file = pageFile(route);
  if (!existsSync(file) || !statSync(file).isFile()) {
    error(`${label}: 页面文件不存在 public/${String(route.file).replace(/^\/+/, '')}`);
    return null;
  }
  return readFileSync(file, 'utf8');
}

// ---------- JSON-LD ----------

function collectTypes(value, types) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectTypes(item, types);
    return;
  }
  const type = value['@type'];
  if (typeof type === 'string') types.add(type);
  else if (Array.isArray(type)) for (const item of type) if (typeof item === 'string') types.add(item);
  for (const key of Object.keys(value)) {
    if (key === '@type') continue;
    const child = value[key];
    if (child && typeof child === 'object') collectTypes(child, types);
  }
}

function readJsonLd(html, label) {
  const types = new Set();
  let count = 0;
  const scripts = [...String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  for (const [, attrs, body] of scripts) {
    if (!/type\s*=\s*["']?application\/ld\+json["']?/i.test(attrs)) continue;
    count += 1;
    try {
      collectTypes(JSON.parse(body), types);
    } catch (err) {
      error(`${label}: JSON-LD 解析失败（${err.message}）`);
    }
  }
  if (!count) error(`${label}: 缺少 application/ld+json 结构化数据`);
  return types;
}

// ---------- 页面校验 ----------

function checkRoute(route, index) {
  const label = cleanPath(route?.path) || `ROUTES[${index}]`;
  if (!route || typeof route !== 'object') {
    error(`ROUTES[${index}]: 路由项不是对象`);
    return;
  }
  const html = readPage(route);
  if (html == null) return;

  // seo 标记
  const startIdx = html.search(/<!--\s*seo:start\s*-->/);
  const endIdx = html.search(/<!--\s*seo:end\s*-->/);
  if (startIdx === -1) error(`${label}: 缺少 <!-- seo:start --> 标记`);
  if (endIdx === -1) error(`${label}: 缺少 <!-- seo:end --> 标记`);
  if (startIdx !== -1 && endIdx !== -1 && endIdx < startIdx) error(`${label}: seo:end 出现在 seo:start 之前`);

  // title
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const expectedTitle = normText(route.title ?? '');
  if (!titleMatch) {
    error(`${label}: 缺少 <title>`);
  } else if (!expectedTitle) {
    error(`${label}: route.title 为空`);
  } else {
    const actualTitle = stripTags(titleMatch[1]);
    if (actualTitle !== expectedTitle) {
      error(`${label}: <title> 与 route.title 不一致（期望: ${expectedTitle} / 实际: ${actualTitle}）`);
    }
  }

  // meta description
  const metas = metaTags(html);
  const descriptionMeta = metas.find((attrs) => String(attrs.name ?? '').toLowerCase() === 'description');
  const expectedDescription = normText(route.description ?? '');
  if (!descriptionMeta) {
    error(`${label}: 缺少 meta description`);
  } else if (!expectedDescription) {
    error(`${label}: route.description 为空`);
  } else {
    const actualDescription = normText(descriptionMeta.content ?? '');
    if (actualDescription !== expectedDescription) {
      error(`${label}: meta description 与 route.description 不一致（期望: ${expectedDescription} / 实际: ${actualDescription}）`);
    }
  }

  // meta robots 含 index
  const robotsMetas = metas.filter((attrs) => String(attrs.name ?? '').toLowerCase() === 'robots');
  if (!robotsMetas.length) {
    error(`${label}: 缺少 meta robots`);
  } else {
    const tokenLists = robotsMetas.map((attrs) =>
      String(attrs.content ?? '')
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean)
    );
    if (tokenLists.some((tokens) => tokens.includes('noindex') || tokens.includes('none'))) {
      error(`${label}: 可索引页的 meta robots 含 noindex`);
    }
    if (!tokenLists.some((tokens) => tokens.includes('index'))) {
      error(`${label}: 可索引页的 meta robots 未包含 index`);
    }
  }

  // canonical
  const canonicals = linkTags(html).filter((attrs) => relTokens(attrs).includes('canonical'));
  const expectedCanonical = routeUrl(route);
  if (!canonicals.length) {
    error(`${label}: 缺少 <link rel="canonical">`);
  } else {
    if (canonicals.length > 1) error(`${label}: 存在 ${canonicals.length} 个 canonical`);
    const actualCanonical = decodeEntities(canonicals[0].href ?? '').trim();
    if (actualCanonical !== expectedCanonical) {
      error(`${label}: canonical 不等于 SITE_URL + path（期望: ${expectedCanonical} / 实际: ${actualCanonical || '缺失'}）`);
    }
  }

  // Open Graph / Twitter Card 必备标签
  const metaByKey = new Map();
  for (const attrs of metas) {
    const property = String(attrs.property ?? '').toLowerCase();
    const name = String(attrs.name ?? '').toLowerCase();
    if (property && !metaByKey.has('property:' + property)) metaByKey.set('property:' + property, attrs);
    if (name && !metaByKey.has('name:' + name)) metaByKey.set('name:' + name, attrs);
  }
  const requiredSocialMeta = [
    ['property', 'og:title'],
    ['property', 'og:description'],
    ['property', 'og:url'],
    ['property', 'og:image'],
    ['name', 'twitter:card'],
    ['name', 'twitter:title'],
    ['name', 'twitter:description'],
    ['name', 'twitter:image'],
  ];
  for (const [attr, key] of requiredSocialMeta) {
    const attrs = metaByKey.get(attr + ':' + key);
    if (!attrs) error(`${label}: 缺少 <meta ${attr}="${key}">`);
    else if (!normText(attrs.content ?? '')) error(`${label}: <meta ${attr}="${key}"> 的 content 为空`);
  }
  const ogUrlMeta = metaByKey.get('property:og:url');
  if (ogUrlMeta && canonicals.length) {
    const ogUrl = decodeEntities(ogUrlMeta.content ?? '').trim();
    const canonicalUrl = decodeEntities(canonicals[0].href ?? '').trim();
    if (ogUrl !== canonicalUrl) {
      error(`${label}: og:url 与 canonical 不一致（og:url: ${ogUrl || '缺失'} / canonical: ${canonicalUrl}）`);
    }
  }

  // RSS alternate link
  const rssAlternates = linkTags(html).filter(
    (attrs) =>
      relTokens(attrs).includes('alternate') &&
      String(attrs.type ?? '')
        .toLowerCase()
        .split(';')[0]
        .trim() === 'application/rss+xml'
  );
  const expectedRssHref = ORIGIN + '/rss.xml';
  if (!rssAlternates.length) {
    error(`${label}: 缺少 <link rel="alternate" type="application/rss+xml">`);
  } else {
    const hrefs = rssAlternates.map((attrs) => decodeEntities(attrs.href ?? '').trim());
    if (!hrefs.includes(expectedRssHref)) {
      error(`${label}: RSS alternate 的 href 不是 ${expectedRssHref}（实际: ${hrefs.join(', ') || '缺失'}）`);
    }
  }

  // H1
  const h1s = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => stripTags(m[1])).filter(Boolean);
  if (!h1s.length) error(`${label}: 缺少非空 <h1>`);
  else if (h1s.length > 1) warn(`${label}: 存在 ${h1s.length} 个 <h1>`);

  // 正文文本长度
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const visible = bodyMatch ? visibleText(bodyMatch[1]) : '';
  if (!bodyMatch) error(`${label}: 缺少 <body>`);
  else if (visible.length <= 200) error(`${label}: 正文可见文本长度 ${visible.length}，未超过 200`);

  // JSON-LD
  const types = readJsonLd(html, label);
  const kind = routeKind(route);
  const requiredTypes = [];
  if (kind === 'home') requiredTypes.push('WebSite', 'Organization', 'WebApplication');
  else if (kind === 'faq') requiredTypes.push('FAQPage');
  else if (kind === 'guide') requiredTypes.push('TechArticle');
  else requiredTypes.push('WebPage');
  if (kind !== 'home') requiredTypes.push('BreadcrumbList');
  const missingTypes = requiredTypes.filter((type) => !types.has(type));
  if (missingTypes.length) {
    error(`${label}: JSON-LD 缺少类型 ${missingTypes.join(', ')}（实际: ${[...types].join(', ') || '无'}）`);
  }

  // FAQ 问题必须出现在可见正文
  if (kind === 'faq') {
    const faq = Array.isArray(route.faq) ? route.faq : [];
    if (!faq.length) error(`${label}: kind=faq 但 route.faq 缺失或为空`);
    const visibleCompact = visible.replace(/\s+/g, '');
    for (const [i, item] of faq.entries()) {
      const question = normText(item?.question ?? item?.name ?? '');
      if (!question) {
        error(`${label}: route.faq[${i}].question 为空`);
        continue;
      }
      const questionCompact = question.replace(/\s+/g, '');
      if (!visible.includes(question) && !visibleCompact.includes(questionCompact)) {
        error(`${label}: FAQ 问题未出现在页面可见正文: ${question}`);
      }
    }
  }
}

// ---------- 主流程 ----------

const allRoutes = Array.isArray(ROUTES) ? ROUTES.filter((route) => route && typeof route === 'object') : [];
if (!allRoutes.length) error('seo/routes.mjs 的 ROUTES 为空或不是数组');
const indexedRoutes = allRoutes.filter((route) => route.inSitemap !== false);

// 可索引页基础校验
for (const [index, route] of indexedRoutes.entries()) checkRoute(route, index);

// title / description 全局唯一（仅可索引页）
for (const field of ['title', 'description']) {
  const seen = new Map();
  for (const route of indexedRoutes) {
    const value = normText(route[field] ?? '');
    if (!value) {
      error(`${cleanPath(route.path)}: route.${field} 为空`);
      continue;
    }
    if (seen.has(value)) error(`${field} 重复: ${seen.get(value)} 与 ${cleanPath(route.path)}`);
    else seen.set(value, cleanPath(route.path));
  }
}

// path / file 全局唯一（全部 ROUTES，含非索引路由）
for (const field of ['path', 'file']) {
  const seen = new Map();
  for (const route of allRoutes) {
    const label = cleanPath(route.path);
    const raw = field === 'path' ? String(route.path ?? '').trim() : String(route.file ?? '').trim();
    if (!raw) {
      error(`${label}: route.${field} 为空`);
      continue;
    }
    const value = field === 'path' ? cleanPath(raw) : raw.replace(/^\/+/, '');
    const owner = field === 'path' ? String(route.file ?? label) : label;
    if (seen.has(value)) error(`route.${field} 重复: ${value}（${seen.get(value)} 与 ${owner}）`);
    else seen.set(value, owner);
  }
}

// sitemap.xml
const sitemapPath = join(PUBLIC_DIR, 'sitemap.xml');
let sitemapEntries = [];
let sitemapXml = '';
if (!existsSync(sitemapPath)) {
  error('public/sitemap.xml 不存在');
} else {
  sitemapXml = readFileSync(sitemapPath, 'utf8');
  const blocks = [...sitemapXml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)];
  if (!blocks.length) error('sitemap.xml 中没有任何 <url> 条目');
  for (const [, block] of blocks) {
    const locMatch = block.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/i);
    const lastmodMatch = block.match(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/i);
    const loc = locMatch ? normText(locMatch[1]) : '';
    if (!loc) {
      error('sitemap.xml 存在缺少 <loc> 的 <url> 条目');
      continue;
    }
    sitemapEntries.push({ loc, lastmod: lastmodMatch ? normText(lastmodMatch[1]) : null });
  }

  const locCounts = new Map();
  for (const entry of sitemapEntries) locCounts.set(entry.loc, (locCounts.get(entry.loc) ?? 0) + 1);
  for (const [loc, count] of locCounts) {
    if (count > 1) error(`sitemap.xml 含重复 URL: ${loc}（${count} 次）`);
  }

  const expected = new Map(indexedRoutes.map((route) => [routeUrl(route), route]));
  const byLoc = new Map(sitemapEntries.map((entry) => [entry.loc, entry]));

  for (const [url, route] of expected) {
    if (!byLoc.has(url)) {
      error(`sitemap.xml 缺少 <loc>: ${url}（${cleanPath(route.path)}）`);
      continue;
    }
    const entry = byLoc.get(url);
    const expectedLastmod = normText(route.lastmod ?? '');
    if (!expectedLastmod) {
      error(`${cleanPath(route.path)}: route.lastmod 为空`);
    } else if (entry.lastmod !== expectedLastmod) {
      error(`sitemap.xml 的 lastmod 与 route.lastmod 不一致: ${url}（期望 ${expectedLastmod} / 实际 ${entry.lastmod ?? '缺失'}）`);
    }
  }
  for (const entry of sitemapEntries) {
    if (!expected.has(entry.loc)) error(`sitemap.xml 含有多余或未知 <loc>: ${entry.loc}`);
  }

  // 404 / admin 不得进入 sitemap
  const sitemapPaths = new Set();
  for (const entry of sitemapEntries) {
    try {
      sitemapPaths.add(new URL(entry.loc).pathname.replace(/\/+$/, '') || '/');
    } catch {
      error(`sitemap.xml 的 <loc> 不是合法 URL: ${entry.loc}`);
    }
  }
  for (const [pathname, label] of [['/404', '404'], ['/404.html', '404'], ['/admin', 'admin'], ['/admin.html', 'admin']]) {
    if (sitemapPaths.has(pathname) || sitemapEntries.some((entry) => entry.loc === ORIGIN + pathname)) {
      error(`${label} 页面不得进入 sitemap.xml（发现 ${pathname}）`);
    }
  }
}

// rss.xml：<item> 项数与链接必须与 inRss=true 的路由完全一致
const rssPath = join(PUBLIC_DIR, 'rss.xml');
if (!existsSync(rssPath)) {
  error('public/rss.xml 不存在');
} else {
  const rss = readFileSync(rssPath, 'utf8');
  const expectedRssUrls = allRoutes.filter((item) => item.inRss === true).map(routeUrl);
  const itemBlocks = [...rss.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  if (itemBlocks.length !== expectedRssUrls.length) {
    error(`rss.xml 的 <item> 数量与 inRss=true 路由不一致（期望 ${expectedRssUrls.length} / 实际 ${itemBlocks.length}）`);
  }
  const itemLinks = itemBlocks.map((block) => {
    const body = block[1];
    const linkMatch = body.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    const guidMatch = body.match(/<guid\b[^>]*>([\s\S]*?)<\/guid>/i);
    return normText(linkMatch ? linkMatch[1] : guidMatch ? guidMatch[1] : '');
  });
  const linkCounts = new Map();
  for (const link of itemLinks) {
    if (!link) continue;
    linkCounts.set(link, (linkCounts.get(link) ?? 0) + 1);
  }
  for (const [link, count] of linkCounts) {
    if (count > 1) error(`rss.xml 含重复条目链接: ${link}（${count} 次）`);
  }
  for (const url of expectedRssUrls) {
    if (!itemLinks.includes(url)) {
      error(`rss.xml 缺少 inRss=true 路由条目链接: ${url}` + (rss.includes(url) ? '（链接文本存在但不在 <item> 的 <link>/<guid> 中）' : ''));
    }
  }
  for (const link of itemLinks) {
    if (link && !expectedRssUrls.includes(link)) error(`rss.xml 含有多余/未知条目链接: ${link}`);
  }
}

// llms.txt：包含每个可索引 route 的 URL
const llmsPath = join(PUBLIC_DIR, 'llms.txt');
if (!existsSync(llmsPath)) {
  error('public/llms.txt 不存在');
} else {
  const llms = readFileSync(llmsPath, 'utf8');
  for (const route of indexedRoutes) {
    const url = routeUrl(route);
    if (!llms.includes(url)) error(`llms.txt 缺少路由 URL: ${url}`);
  }
}

// seo-meta.js：必须存在，且 HOME_VIEW_META 与 seo/routes.mjs 保持一致
const seoMetaPath = join(PUBLIC_DIR, 'assets', 'js', 'seo-meta.js');
if (!existsSync(seoMetaPath)) {
  error('public/assets/js/seo-meta.js 不存在');
} else {
  try {
    const mod = await import(pathToFileURL(seoMetaPath).href + '?seo-check=' + Date.now());
    const generated = mod.HOME_VIEW_META;
    if (!generated || typeof generated !== 'object' || Array.isArray(generated)) {
      error('public/assets/js/seo-meta.js 未导出 HOME_VIEW_META 对象');
    } else {
      const expectedKeys = Object.keys(HOME_VIEW_META ?? {});
      if (!expectedKeys.length) {
        error('seo/routes.mjs 的 HOME_VIEW_META 缺失或为空');
      }
      for (const key of expectedKeys) {
        if (!(key in generated)) {
          error(`seo-meta.js 缺少 HOME_VIEW_META 键: ${key}`);
        } else if (canonicalJson(generated[key]) !== canonicalJson(HOME_VIEW_META[key])) {
          error(`seo-meta.js 的 HOME_VIEW_META.${key} 与 seo/routes.mjs 不一致`);
        }
      }
      for (const key of Object.keys(generated)) {
        if (!expectedKeys.includes(key)) error(`seo-meta.js 含有多余的 HOME_VIEW_META 键: ${key}`);
      }
    }
  } catch (err) {
    error(`public/assets/js/seo-meta.js 无法导入或解析: ${err.message}`);
  }
}

// robots.txt：存在、含 Sitemap、且不存在屏蔽 Baiduspider 的组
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

const robotsPath = join(PUBLIC_DIR, 'robots.txt');
if (!existsSync(robotsPath)) {
  error('public/robots.txt 不存在');
} else {
  const robots = readFileSync(robotsPath, 'utf8');
  const expectedSitemapUrl = ORIGIN + '/sitemap.xml';
  const sitemapDirectives = robots
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter((line) => /^sitemap\s*:/i.test(line))
    .map((line) => line.replace(/^sitemap\s*:\s*/i, '').trim());
  if (!sitemapDirectives.includes(expectedSitemapUrl)) {
    error(`robots.txt 未包含 Sitemap: ${expectedSitemapUrl}`);
  }
  const blockingGroup = parseRobotsGroups(robots).find(
    (group) =>
      group.agents.includes('baiduspider') &&
      group.rules.some((rule) => rule.field === 'disallow' && rule.value === '/')
  );
  if (blockingGroup) {
    error('robots.txt 中存在屏蔽 Baiduspider 的组（User-agent: Baiduspider + Disallow: /）');
  }
}

// admin.html / 404.html 必须 noindex（且已由 sitemap 检查确保未收录）
for (const [file, label] of [['admin.html', 'admin'], ['404.html', '404']]) {
  const path = join(PUBLIC_DIR, file);
  if (!existsSync(path)) {
    error(`public/${file} 不存在`);
    continue;
  }
  const html = readFileSync(path, 'utf8');
  const robotsMetas = metaTags(html).filter((attrs) => String(attrs.name ?? '').toLowerCase() === 'robots');
  if (!robotsMetas.some((attrs) => String(attrs.content ?? '').toLowerCase().includes('noindex'))) {
    error(`${label} 页面（public/${file}）的 meta robots 未包含 noindex`);
  }
}

// 站内链接：所有 href="/..."（排除 /api、/assets）必须指向存在的静态文件或 clean URL 对应 .html
function walkHtmlFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkHtmlFiles(full));
    else if (entry.isFile() && /\.html$/i.test(entry.name)) files.push(full);
  }
  return files;
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function internalTargets(pathname) {
  if (pathname === '/') return [join(PUBLIC_DIR, 'index.html')];
  const rel = pathname.replace(/^\/+/, '');
  const safe = resolve(PUBLIC_DIR, rel);
  if (safe !== PUBLIC_DIR && !safe.startsWith(PUBLIC_DIR + sep)) return [];
  const base = rel.replace(/\/+$/, '');
  const candidates = new Set();
  if (pathname.endsWith('/')) {
    candidates.add(join(PUBLIC_DIR, base, 'index.html'));
    candidates.add(join(PUBLIC_DIR, base + '.html'));
  } else {
    candidates.add(join(PUBLIC_DIR, rel));
    candidates.add(join(PUBLIC_DIR, rel + '.html'));
    candidates.add(join(PUBLIC_DIR, rel, 'index.html'));
  }
  return [...candidates];
}

const htmlFiles = existsSync(PUBLIC_DIR) ? walkHtmlFiles(PUBLIC_DIR) : [];

// 提示：可索引但未登记在 ROUTES 的 HTML 页面（不会进入 sitemap / llms.txt）
const registeredFiles = new Set(allRoutes.map((route) => resolve(pageFile(route))));
for (const file of htmlFiles) {
  if (registeredFiles.has(resolve(file))) continue;
  const html = readFileSync(file, 'utf8');
  const robotsMetas = metaTags(html).filter((attrs) => String(attrs.name ?? '').toLowerCase() === 'robots');
  const indexable = robotsMetas.some((attrs) => {
    const tokens = String(attrs.content ?? '')
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean);
    return tokens.includes('index') && !tokens.includes('noindex');
  });
  if (indexable) {
    warn(`可索引页面未登记在 ROUTES（不会进入 sitemap/llms.txt）: ${relative(ROOT, file).split(sep).join('/')}`);
  }
}

let checkedLinks = 0;
for (const file of htmlFiles) {
  const html = readFileSync(file, 'utf8');
  const label = relative(ROOT, file).split(sep).join('/');
  for (const match of html.matchAll(/href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const href = match[1] ?? match[2] ?? '';
    if (!href.startsWith('/') || href.startsWith('//')) continue;
    let pathname = decodeEntities(href).split('#')[0].split('?')[0];
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // 保留原始路径
    }
    if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/assets' || pathname.startsWith('/assets/')) continue;
    checkedLinks += 1;
    const targets = internalTargets(pathname);
    if (!targets.some(isFile)) {
      error(`内链指向不存在的文件: ${label} → ${href}`);
    }
  }
}

// ---------- 站点图标（favicon / apple-touch-icon / manifest） ----------
const ICON_FILES = [
  'favicon.ico',
  'apple-touch-icon.png',
  'site.webmanifest',
  'assets/favicon-16x16.png',
  'assets/favicon-32x32.png',
  'assets/icon-192.png',
  'assets/icon-512.png',
];
for (const rel of ICON_FILES) {
  if (!isFile(join(PUBLIC_DIR, rel))) error(`缺少站点图标文件: public/${rel}`);
}
for (const file of htmlFiles) {
  const html = readFileSync(file, 'utf8');
  const label = relative(ROOT, file).split(sep).join('/');
  if (!/href="\/favicon\.ico"/i.test(html)) error(`页面缺少 favicon.ico 链接: ${label}`);
  if (!/rel="apple-touch-icon"/i.test(html)) error(`页面缺少 apple-touch-icon 链接: ${label}`);
  if (!/rel="manifest"/i.test(html)) error(`页面缺少 manifest 链接: ${label}`);
}
const manifestPath = join(PUBLIC_DIR, 'site.webmanifest');
if (isFile(manifestPath)) {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    for (const icon of Array.isArray(manifest.icons) ? manifest.icons : []) {
      const src = String(icon && icon.src ? icon.src : '').replace(/^\/+/, '');
      if (!src || !isFile(join(PUBLIC_DIR, src))) error(`manifest 图标文件不存在: ${icon && icon.src}`);
    }
    if (!Array.isArray(manifest.icons) || manifest.icons.length === 0) error('site.webmanifest 缺少 icons');
  } catch (err) {
    error(`site.webmanifest 不是合法 JSON: ${err && err.message ? err.message : err}`);
  }
}

// ---------- 汇总输出 ----------

for (const message of warnings) console.warn(`WARN  ${message}`);
if (errors.length) {
  console.error(`\nSEO 静态校验失败：${errors.length} 个错误（${indexedRoutes.length} 个可索引路由，检查了 ${checkedLinks} 个站内链接）`);
  for (const message of errors) console.error(`ERROR ${message}`);
  process.exitCode = 1;
} else {
  console.log(
    `SEO 静态校验通过：${indexedRoutes.length} 个可索引路由、${htmlFiles.length} 个 HTML 文件、${checkedLinks} 个站内链接、sitemap/${sitemapEntries.length} 条 URL、rss、llms.txt、seo-meta.js、robots.txt、OG/Twitter 与 RSS alternate、admin/404 noindex 均正常`
  );
}
