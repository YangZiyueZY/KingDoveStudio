// 版本号一致性：package.json 为准，其它引用点必须同步（改版本请用 node tools/version.mjs bump patch|minor）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const version = JSON.parse(read('package.json')).version;

test('版本号一致：package.json / lock / src / boot.js / 页面 / changelog', () => {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(JSON.parse(read('package-lock.json')).version, version);
  assert.equal(JSON.parse(read('package-lock.json')).packages[''].version, version);
  assert.ok(read('src/index.ts').includes("export const VERSION = '" + version + "';"), 'src/index.ts VERSION');
  assert.ok(read('src/routes/diag.ts').includes("const DIAG_VERSION = '" + version + "';"), 'src/routes/diag.ts DIAG_VERSION');
  assert.ok(read('public/assets/js/boot.js').includes("'" + version + "', 40) || '" + version + "'"), 'boot.js 版本兜底');
  assert.ok(read('public/changelog.html').includes('当前版本 v' + version), 'changelog 当前版本');
  const dirs = ['public', 'public/guide'];
  let checked = 0;
  for (const dir of dirs) {
    for (const name of fs.readdirSync(path.join(ROOT, dir))) {
      if (!name.endsWith('.html')) continue;
      const text = read(dir + '/' + name);
      const m = /适用版本 v([0-9.]+)/.exec(text);
      if (m) {
        checked += 1;
        assert.equal(m[1], version, dir + '/' + name + ' 的 适用版本 与 package.json 不一致');
      }
    }
  }
  assert.ok(checked >= 5, '至少应检查到 5 个页面');
});
