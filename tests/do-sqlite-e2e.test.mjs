import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// 在独立子进程里启用 --experimental-sqlite，用真实内存 SQLite 驱动完整 Stats DO 实例。
// 确保所有 SQL 语句（不只是 mock 能吞掉的）都真实执行通过：捕获类似 37 列 36 占位符的错误。
test('Stats DO 真实 SQLite 全链路 CRUD：错误写入、聚合、筛选、反馈与告警', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'bs-do-sqlite-'));
  try {
    execFileSync('node', ['--experimental-sqlite', path.join(root, 'tests/helpers/do-sqlite-runner.mjs'), tmp], { cwd: root, stdio: 'pipe' });
    assert.ok(true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});