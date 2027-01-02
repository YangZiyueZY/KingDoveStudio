import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// public/_headers 的 CSP 与 public/**/*.html 内联脚本 hash 的同步校验（契约 v6 §6 / 审计 L5）。
// 规则：可执行内联 <script>（排除带 src= 的外链脚本与 application/ld+json 数据块）内容变化后，
// 必须重算 sha256(base64) 并同步 public/_headers 的 script-src，否则浏览器会拦截该内联脚本。

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const headersPath = path.join(publicDir, '_headers');

/** 递归收集 public/ 下所有 .html（不跟符号链接，按路径排序保证输出稳定）。 */
function collectHtmlFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectHtmlFiles(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) out.push(full);
  }
  return out.sort();
}

/** 抽取一段 HTML 里所有「可执行内联 script」的内容：跳过 src= 外链与 ld+json 数据块。 */
function inlineScripts(html) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const attrs = match[1] || '';
    const body = match[2] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (/ld\+json/i.test(attrs)) continue;
    if (!body.trim()) continue;
    scripts.push(body);
  }
  return scripts;
}

function sha256Base64(text) {
  return 'sha256-' + createHash('sha256').update(text, 'utf8').digest('base64');
}

/** 从 _headers 的 Content-Security-Policy 行里取出 script-src 的 hash 白名单。 */
function cspScriptHashes() {
  const raw = fs.readFileSync(headersPath, 'utf8');
  const cspLine = raw.split(/\r?\n/).find((line) => /content-security-policy\s*:/i.test(line));
  assert.ok(cspLine, 'public/_headers 必须包含 Content-Security-Policy 行');
  const value = cspLine.slice(cspLine.indexOf(':') + 1);
  const directives = value.split(';').map((part) => part.trim()).filter(Boolean);
  const scriptSrc = directives.find((part) => /^script-src\b/i.test(part));
  assert.ok(scriptSrc, 'CSP 必须显式声明 script-src');
  return {
    csp: cspLine,
    scriptSrc,
    hashes: new Set((scriptSrc.match(/'sha256-[A-Za-z0-9+/=]+'/g) || []).map((item) => item.replace(/'/g, ''))),
  };
}

test('CSP script-src 不使用 unsafe-inline，且声明了 site 安全响应头', () => {
  const raw = fs.readFileSync(headersPath, 'utf8');
  assert.equal(/'unsafe-inline'/.test(cspScriptHashes().scriptSrc), false, 'script-src 不能用 unsafe-inline（否则 hash 白名单形同虚设）');
  assert.equal(/'unsafe-eval'/.test(cspScriptHashes().scriptSrc), true, '当前已知技术债：loadModule 的 new Function 需要 unsafe-eval（见 _headers 注释）');
  // 必须落地的安全头（审计 L5）
  for (const [name, pattern] of [
    ['X-Content-Type-Options', /x-content-type-options:\s*nosniff/i],
    ['Referrer-Policy', /referrer-policy:\s*strict-origin-when-cross-origin/i],
    ['X-Frame-Options', /x-frame-options:\s*DENY/i],
    ['frame-ancestors', /frame-ancestors\s+'none'/i],
  ]) {
    assert.match(raw, pattern, '_headers 缺少 ' + name);
  }
});

test('public/**/*.html 的内联可执行 script hash 与 _headers CSP 双向完全一致', () => {
  const files = collectHtmlFiles(publicDir);
  assert.ok(files.length >= 8, '应当扫描到全站 HTML，实际 ' + files.length);
  const pageHashes = new Map();
  for (const file of files) {
    const html = fs.readFileSync(file, 'utf8');
    for (const body of inlineScripts(html)) {
      const hash = sha256Base64(body);
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (!pageHashes.has(hash)) pageHashes.set(hash, []);
      pageHashes.get(hash).push(rel);
    }
  }
  const { hashes } = cspScriptHashes();
  // 缺失：页面里有的内联脚本没被 CSP 放行 → 浏览器会拦截
  const missing = [...pageHashes.keys()].filter((hash) => !hashes.has(hash));
  // 多余：CSP 放行了站内已不存在的 hash → 内容改过却没同步
  const stale = [...hashes].filter((hash) => !pageHashes.has(hash));
  assert.deepEqual(
    missing.map((hash) => hash + ' ← ' + pageHashes.get(hash).join(', ')),
    [],
    '有内联脚本未出现在 CSP 白名单里（改了 public/*.html 请按 _headers 注释里的命令重算）',
  );
  assert.deepEqual(stale, [], 'CSP 里有未使用的 hash（页面内联脚本已变化，请重算并删掉旧 hash）');
  assert.equal(pageHashes.size, hashes.size, '双向比对后 hash 集合大小必须相等');
  assert.ok(pageHashes.size >= 1, '站点至少要有一处被 hash 放行的内联脚本');
});
