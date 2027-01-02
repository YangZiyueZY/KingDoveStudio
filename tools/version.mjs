#!/usr/bin/env node
// 版本号统一维护：读/设置/递增 package.json 版本，并同步所有引用点。
// 用法：node tools/version.mjs current | check | set <x.y.z> | bump <patch|minor>
// 规则（见 AGENTS.md 与 .agent-memory/60-版本与发布.md）：
//   - 每次推送远端前递增一次；仅 bug 修复 / 优化 → patch+1；有小改动或新增小功能 → minor+1 且 patch 归零。
//   - 大版本（x）只能由项目负责人明确指定，脚本不提供 bump major（用 set x.0.0）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (rel) => path.join(ROOT, rel);
const read = (rel) => fs.readFileSync(P(rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(P(rel), text);

function currentVersion() {
  const pkg = JSON.parse(read('package.json'));
  return String(pkg.version || '');
}

function nextVersion(mode) {
  const [x, y, z] = currentVersion().split('.').map((n) => Number.parseInt(n, 10));
  if (![x, y, z].every((n) => Number.isInteger(n) && n >= 0)) throw new Error('package.json 版本号格式不合法');
  if (mode === 'patch') return x + '.' + y + '.' + (z + 1);
  if (mode === 'minor') return x + '.' + (y + 1) + '.0';
  throw new Error('只支持 patch / minor；大版本请用 set x.0.0（需负责人明确指定）');
}

const TARGETS = [
  ['package.json', (s, v) => s.replace(/"version":\s*"[^"]+"/, '"version": "' + v + '"')],
  ['src/index.ts', (s, v) => s.replace(/export const VERSION = '[^']+';/, "export const VERSION = '" + v + "';")],
  ['src/routes/diag.ts', (s, v) => s.replace(/const DIAG_VERSION = '[^']+';/, "const DIAG_VERSION = '" + v + "';")],
  ['public/assets/js/boot.js', (s, v) => s.replace(/var VERSION = clean\(global\.__BS_BUILD__ \|\| '([^']+)', 40\) \|\| '([^']+)';/, "var VERSION = clean(global.__BS_BUILD__ || '" + v + "', 40) || '" + v + "';")],
  ['public/changelog.html', (s, v) => s.replace(/当前版本 v[0-9.]+/g, '当前版本 v' + v)],
];

function htmlFiles() {
  const out = [];
  for (const dir of ['public', 'public/guide']) {
    const abs = P(dir);
    if (!fs.existsSync(abs)) continue;
    for (const name of fs.readdirSync(abs)) {
      if (name.endsWith('.html')) out.push(dir + '/' + name);
    }
  }
  return out;
}

function apply(version) {
  // package.json
  write('package.json', TARGETS[0][1](read('package.json'), version));
  // package-lock.json（只改根条目）
  const lock = JSON.parse(read('package-lock.json'));
  lock.version = version;
  if (lock.packages && lock.packages['']) lock.packages[''].version = version;
  write('package-lock.json', JSON.stringify(lock, null, 2) + '\n');
  for (const [rel, fn] of TARGETS.slice(1)) write(rel, fn(read(rel), version));
  for (const rel of htmlFiles()) {
    const s = read(rel);
    if (/适用版本 v[0-9.]+/.test(s)) write(rel, s.replace(/适用版本 v[0-9.]+/g, '适用版本 v' + version));
  }
}

function check() {
  const v = currentVersion();
  const problems = [];
  const expect = (rel, ok) => { if (!ok) problems.push(rel); };
  expect('package-lock.json', JSON.parse(read('package-lock.json')).version === v);
  expect('package-lock.json(packages)', JSON.parse(read('package-lock.json')).packages[''].version === v);
  expect('src/index.ts', read('src/index.ts').includes("export const VERSION = '" + v + "';"));
  expect('src/routes/diag.ts', read('src/routes/diag.ts').includes("const DIAG_VERSION = '" + v + "';"));
  expect('public/assets/js/boot.js', read('public/assets/js/boot.js').includes("'" + v + "', 40) || '" + v + "'"));
  expect('public/changelog.html', read('public/changelog.html').includes('当前版本 v' + v));
  for (const rel of htmlFiles()) {
    const s = read(rel);
    const m = /适用版本 v([0-9.]+)/.exec(s);
    if (m) expect(rel, m[1] === v);
  }
  return { version: v, problems };
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'current') {
  console.log(currentVersion());
} else if (cmd === 'check') {
  const { version, problems } = check();
  if (problems.length) { console.error('版本号不一致（应为 ' + version + '）：\n  ' + problems.join('\n  ')); process.exit(1); }
  console.log('版本号一致：v' + version + '（' + htmlFiles().length + ' 个 HTML 已核对）');
} else if (cmd === 'set' || cmd === 'bump') {
  const target = cmd === 'set' ? String(arg || '') : nextVersion(String(arg || ''));
  if (!/^\d+\.\d+\.\d+$/.test(target)) throw new Error('版本号必须形如 x.y.z');
  apply(target);
  const { problems } = check();
  if (problems.length) { console.error('同步后仍不一致：' + problems.join(', ')); process.exit(1); }
  console.log('版本号已设为 v' + target + '（package.json / lock / src / boot.js / 页面 适用版本 / changelog 当前版本）');
} else {
  console.log('用法：node tools/version.mjs current | check | set <x.y.z> | bump <patch|minor>');
}