#!/usr/bin/env node
// 由 seo/routes.mjs 生成所有页面的 SEO head、sitemap、RSS、llms.txt 与客户端视图标题表。
// 用法：node tools/build-seo.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE_URL, SITE_NAME, OG_IMAGE, HOME_VIEW_META, ROUTES, absoluteUrl } from '../seo/routes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const SEO_START = '<!-- seo:start -->';
const SEO_END = '<!-- seo:end -->';
const OG_IMAGE_ALT = 'KingDove Studio — 网易云音乐与哔哩哔哩解析工作台';
const ARTICLE_KINDS = new Set(['guide', 'faq', 'changelog']);

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function jsonLdScript(data) {
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return '  <script type="application/ld+json">' + json + '</script>';
}

function organizationNode(withLogo) {
  const node = {
    '@type': 'Organization',
    '@id': SITE_URL + '/#organization',
    name: SITE_NAME,
    url: SITE_URL + '/',
  };
  if (withLogo) node.logo = SITE_URL + '/assets/icon-512.png';
  return node;
}

function breadcrumbNode(route) {
  const url = absoluteUrl(route.path);
  return {
    '@type': 'BreadcrumbList',
    '@id': url + '#breadcrumb',
    itemListElement: (route.breadcrumbs || []).map((crumb, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: crumb.name,
      item: absoluteUrl(crumb.path),
    })),
  };
}

function buildJsonLd(route) {
  const url = absoluteUrl(route.path);
  const context = 'https://schema.org';
  if (route.kind === 'home') {
    return {
      '@context': context,
      '@graph': [
        {
          '@type': 'WebSite',
          '@id': SITE_URL + '/#website',
          url: SITE_URL + '/',
          name: SITE_NAME,
          alternateName: 'BetterStudio',
          description: route.description,
          inLanguage: 'zh-CN',
          publisher: { '@id': SITE_URL + '/#organization' },
        },
        organizationNode(true),
        {
          '@type': 'WebApplication',
          '@id': SITE_URL + '/#app',
          name: SITE_NAME,
          url: SITE_URL + '/',
          applicationCategory: 'UtilitiesApplication',
          operatingSystem: 'Web browser',
          browserRequirements: 'Requires JavaScript',
          isAccessibleForFree: true,
          inLanguage: 'zh-CN',
          description: route.description,
          featureList: [
            '网易云音乐解析与歌曲搜索',
            '歌单批量解析与专辑解析',
            'Bilibili / 哔哩哔哩视频解析',
            '番剧解析与大会员高清（需账号权限）',
            '浏览器内 ZIP 打包与音频格式转换',
            '字幕与弹幕获取',
          ],
          offers: { '@type': 'Offer', price: '0', priceCurrency: 'CNY' },
          isPartOf: { '@id': SITE_URL + '/#website' },
        },
      ],
    };
  }
  if (route.kind === 'faq') {
    return {
      '@context': context,
      '@graph': [
        {
          '@type': 'FAQPage',
          '@id': url + '#faq',
          url,
          name: '常见问题',
          description: route.description,
          inLanguage: 'zh-CN',
          isPartOf: { '@id': SITE_URL + '/#website' },
          mainEntity: (route.faq || []).map((item) => ({
            '@type': 'Question',
            name: item.question,
            acceptedAnswer: { '@type': 'Answer', text: item.answer },
          })),
        },
        breadcrumbNode(route),
      ],
    };
  }
  const webPage = {
    '@type': 'WebPage',
    '@id': url + '#webpage',
    url,
    name: route.title,
    description: route.description,
    inLanguage: 'zh-CN',
    isPartOf: { '@id': SITE_URL + '/#website' },
    datePublished: route.datePublished,
    dateModified: route.dateModified,
    breadcrumb: { '@id': url + '#breadcrumb' },
  };
  if (route.kind === 'guide') {
    return {
      '@context': context,
      '@graph': [
        webPage,
        {
          '@type': 'TechArticle',
          '@id': url + '#article',
          headline: route.title,
          description: route.description,
          inLanguage: 'zh-CN',
          datePublished: route.datePublished,
          dateModified: route.dateModified,
          author: organizationNode(false),
          publisher: organizationNode(true),
          mainEntityOfPage: { '@id': url + '#webpage' },
          image: OG_IMAGE,
        },
        breadcrumbNode(route),
      ],
    };
  }
  return {
    '@context': context,
    '@graph': [webPage, breadcrumbNode(route)],
  };
}

function buildSeoBlock(route) {
  const url = absoluteUrl(route.path);
  const isArticle = ARTICLE_KINDS.has(route.kind);
  const lines = [
    '  <title>' + escapeHtml(route.title) + '</title>',
    '  <meta name="description" content="' + escapeHtml(route.description) + '" />',
    '  <meta name="robots" content="index, follow, max-image-preview:large" />',
    '  <link rel="canonical" href="' + url + '" />',
    '  <link rel="alternate" type="application/rss+xml" title="' + escapeHtml(SITE_NAME + ' RSS') + '" href="' + SITE_URL + '/rss.xml" />',
    '  <meta property="og:type" content="' + (isArticle ? 'article' : 'website') + '" />',
  ];
  if (isArticle) {
    lines.push(
      '  <meta property="article:published_time" content="' + route.datePublished + '" />',
      '  <meta property="article:modified_time" content="' + route.dateModified + '" />'
    );
  }
  lines.push(
    '  <meta property="og:locale" content="zh_CN" />',
    '  <meta property="og:site_name" content="' + escapeHtml(SITE_NAME) + '" />',
    '  <meta property="og:title" content="' + escapeHtml(route.title) + '" />',
    '  <meta property="og:description" content="' + escapeHtml(route.description) + '" />',
    '  <meta property="og:url" content="' + url + '" />',
    '  <meta property="og:image" content="' + OG_IMAGE + '" />',
    '  <meta property="og:image:width" content="1200" />',
    '  <meta property="og:image:height" content="630" />',
    '  <meta property="og:image:alt" content="' + escapeHtml(OG_IMAGE_ALT) + '" />',
    '  <meta name="twitter:card" content="summary_large_image" />',
    '  <meta name="twitter:title" content="' + escapeHtml(route.title) + '" />',
    '  <meta name="twitter:description" content="' + escapeHtml(route.description) + '" />',
    '  <meta name="twitter:image" content="' + OG_IMAGE + '" />',
    jsonLdScript(buildJsonLd(route))
  );
  return lines.join('\n');
}

function replaceSeoBlock(html, block, file) {
  const start = html.indexOf(SEO_START);
  const end = html.indexOf(SEO_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error('缺少 SEO 标记（<!-- seo:start --> / <!-- seo:end -->）：' + file);
  }
  const before = html.slice(0, start);
  const after = html.slice(end + SEO_END.length);
  return before + SEO_START + '\n' + block + '\n  ' + SEO_END + after;
}

function generateSitemap() {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ];
  for (const route of ROUTES.filter((item) => item.inSitemap !== false)) {
    lines.push(
      '  <url>',
      '    <loc>' + escapeXml(absoluteUrl(route.path)) + '</loc>',
      '    <lastmod>' + route.lastmod + '</lastmod>',
      '    <changefreq>' + route.changefreq + '</changefreq>',
      '    <priority>' + Number(route.priority).toFixed(1) + '</priority>',
      '  </url>'
    );
  }
  lines.push('</urlset>');
  return lines.join('\n') + '\n';
}

function toRfc822(dateString) {
  return new Date(dateString + 'T00:00:00Z').toUTCString();
}

function generateRss() {
  const items = ROUTES.filter((route) => route.inRss).slice().sort((a, b) => b.dateModified.localeCompare(a.dateModified));
  const lastBuildDate = items.reduce((latest, route) => (route.dateModified > latest ? route.dateModified : latest), items[0] ? items[0].dateModified : '');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    '    <title>' + escapeXml(SITE_NAME) + '</title>',
    '    <link>' + escapeXml(SITE_URL + '/') + '</link>',
    '    <description>' + escapeXml('KingDove Studio 使用指南与更新日志') + '</description>',
    '    <language>zh-CN</language>',
    '    <lastBuildDate>' + toRfc822(lastBuildDate) + '</lastBuildDate>',
    '    <atom:link href="' + escapeXml(SITE_URL + '/rss.xml') + '" rel="self" type="application/rss+xml" />',
  ];
  for (const route of items) {
    const url = absoluteUrl(route.path);
    lines.push(
      '    <item>',
      '      <title>' + escapeXml(route.title) + '</title>',
      '      <link>' + escapeXml(url) + '</link>',
      '      <guid isPermaLink="true">' + escapeXml(url) + '</guid>',
      '      <pubDate>' + toRfc822(route.datePublished) + '</pubDate>',
      '      <description>' + escapeXml(route.description) + '</description>',
      '    </item>'
    );
  }
  lines.push('  </channel>', '</rss>');
  return lines.join('\n') + '\n';
}

function generateLlmsTxt() {
  const guides = ROUTES.filter((route) => route.kind === 'guide');
  const sitePages = ROUTES.filter((route) => route.kind !== 'guide');
  const lines = [
    '# KingDove Studio',
    '',
    '> KingDove Studio 是一个网易云音乐与哔哩哔哩（B 站）在线解析工作台，支持歌曲、专辑与歌单批量解析、番剧解析、在线试听、下载与浏览器内 ZIP 打包。',
    '',
    '## 指南',
    '',
  ];
  for (const route of guides) {
    lines.push('- [' + route.title + '](' + absoluteUrl(route.path) + '): ' + route.description);
  }
  lines.push('', '## 站点', '');
  for (const route of sitePages) {
    lines.push('- [' + route.title + '](' + absoluteUrl(route.path) + '): ' + route.description);
  }
  lines.push('', '## Sitemap 与 RSS', '', '- Sitemap: ' + SITE_URL + '/sitemap.xml', '- RSS: ' + SITE_URL + '/rss.xml');
  return lines.join('\n') + '\n';
}

function generateSeoMetaJs() {
  const lines = [
    '// 此文件由 tools/build-seo.mjs 根据 seo/routes.mjs 自动生成，请勿手动修改。',
    'export const HOME_VIEW_META = ' + JSON.stringify(HOME_VIEW_META, null, 2) + ';',
  ];
  return lines.join('\n') + '\n';
}

function writeFile(relativePath, content) {
  const target = path.join(PUBLIC, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  console.log('wrote public/' + relativePath);
}

for (const route of ROUTES) {
  const filePath = path.join(PUBLIC, route.file);
  const html = fs.readFileSync(filePath, 'utf8');
  const next = replaceSeoBlock(html, buildSeoBlock(route), route.file);
  fs.writeFileSync(filePath, next, 'utf8');
  console.log('updated public/' + route.file);
}
writeFile('sitemap.xml', generateSitemap());
writeFile('rss.xml', generateRss());
writeFile('llms.txt', generateLlmsTxt());
writeFile('assets/js/seo-meta.js', generateSeoMetaJs());
console.log('SEO build complete: ' + ROUTES.length + ' pages, sitemap/rss/llms/seo-meta generated.');
