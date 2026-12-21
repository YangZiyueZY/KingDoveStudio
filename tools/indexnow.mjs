#!/usr/bin/env node
// 部署后通过 IndexNow 通知 Bing / Yandex / Seznam 等搜索引擎；无需 Webmaster 账号。
// 用法：node tools/indexnow.mjs [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KEY = '55cb7a0f7e367e7781e8c5e41bb1f9e2';
const HOST = 'studio.sumuxi.cfd';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keyFile = path.join(ROOT, 'public', KEY + '.txt');
const sitemapFile = path.join(ROOT, 'public', 'sitemap.xml');

if (!fs.existsSync(keyFile)) {
  console.error('IndexNow key file missing: ' + keyFile);
  process.exit(1);
}
if (!fs.existsSync(sitemapFile)) {
  console.error('sitemap.xml missing: ' + sitemapFile);
  process.exit(1);
}
const urls = [...fs.readFileSync(sitemapFile, 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1].trim());
if (!urls.length) {
  console.error('No URLs found in sitemap.xml');
  process.exit(1);
}
const payload = {
  host: HOST,
  key: KEY,
  keyLocation: 'https://' + HOST + '/' + KEY + '.txt',
  urlList: urls,
};
if (process.argv.includes('--dry-run')) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}
const response = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify(payload),
});
console.log('IndexNow ' + response.status + ' ' + response.statusText + ' (' + urls.length + ' urls)');
if (!response.ok) process.exit(1);
