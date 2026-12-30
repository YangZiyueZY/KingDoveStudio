import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

test('统计口径拆分：取消与 4xx 拒绝不计入 errors，详情包含具体原因（真实 SQLite DO）', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'bs-outcome-test-'));
  try {
    const out = execFileSync('node', ['--experimental-sqlite', path.join(root, 'tests/helpers/stats-outcome-runner.mjs'), root, tmp], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.ok(out.includes('OUTCOME E2E PASSED'), out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
