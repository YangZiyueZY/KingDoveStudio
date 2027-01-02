import type { Env } from '../env';
import {
  CLIENT_ERROR_APP_MAX,
  CLIENT_ERROR_DEVICE_FIELDS,
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_SOURCE_MAX,
  CLIENT_ERROR_STACK_MAX,
  CLIENT_ERROR_UA_MAX,
  clampClientErrorInt,
  clampClientErrorLimit,
  cleanClientErrorDevice,
  cleanClientErrorId,
  cleanClientErrorPage,
  cleanClientErrorText,
  cleanClientErrorV2Fields,
  normalizeClientErrorKind,
  normalizeClientErrorMode,
} from '../lib/client-error';
import { redactTaskInput, sanitizeTextSecrets } from '../lib/redact';
import { json } from '../lib/http';

const TZ_OFFSET_MS = 8 * 3600 * 1000; // Asia/Shanghai（UTC+8，无夏令时）
const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const MAX_DAYS = 90;
const DEFAULT_DAYS = 14;
const RECENT_LIMIT = 50;
const RECENT_KEEP = 500;
const ACTION_LIMIT = 30;
const TASK_LIMIT = 100;
const TASK_KEEP = 500;
const VISITOR_KEEP_DAYS = 90;
const WAU_DAYS = 7;
const MAU_DAYS = 30;

// 可观测性 v2 常量
const CLIENT_ERROR_RATE_MAX = 30;
const CLIENT_ERROR_RATE_WINDOW_MS = 60 * 1000;
const CE_RETAIN_DAYS = 14;
const CE_HARD_CAP = 10000;
const FEEDBACK_RETAIN_DAYS = 30;
const HOURLY_RETAIN_DAYS = 90;
const FEEDBACK_RATE_MAX = 5;
const FEEDBACK_RATE_WINDOW_MS = 60 * 60 * 1000;
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;
const ALARM_INTERVAL_MS = 6 * HOUR_MS;
const CLEANUP_EVERY_WRITES = 50;
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ALERT_RULE_KEYS = ['bad_signature_spike', 'upstream_reject_spike', 'download_fail_rate', 'suspected_crash_spike'] as const;
export type AlertRuleKey = (typeof ALERT_RULE_KEYS)[number];

export interface SqlExecLike {
  exec(query: string, ...params: unknown[]): { toArray(): Array<Record<string, unknown>> };
}

// 基础建表语句全部使用 CREATE TABLE IF NOT EXISTS，可在任何版本库上安全重复执行。
export const BASE_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS daily (
    day TEXT PRIMARY KEY,
    requests INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    downloads INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    netease INTEGER NOT NULL DEFAULT 0,
    bilibili INTEGER NOT NULL DEFAULT 0,
    proxy INTEGER NOT NULL DEFAULT 0,
    cancelled INTEGER NOT NULL DEFAULT 0,
    client_rejected INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS actions (
    service TEXT NOT NULL,
    action TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    cancelled INTEGER NOT NULL DEFAULT 0,
    client_rejected INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (service, action)
  )`,
  `CREATE TABLE IF NOT EXISTS recent (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    service TEXT NOT NULL,
    action TEXT NOT NULL,
    ok INTEGER NOT NULL,
    ms INTEGER NOT NULL,
    detail TEXT NOT NULL,
    outcome TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS parse_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    service TEXT NOT NULL,
    action TEXT NOT NULL,
    input TEXT NOT NULL,
    ok INTEGER NOT NULL,
    ms INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    error_code TEXT NOT NULL,
    error_message TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS visitor_days (
    day TEXT NOT NULL,
    visitor TEXT NOT NULL,
    visits INTEGER NOT NULL DEFAULT 0,
    uses INTEGER NOT NULL DEFAULT 0,
    first_ts INTEGER NOT NULL,
    last_ts INTEGER NOT NULL,
    PRIMARY KEY (day, visitor)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_visitor_days_visitor ON visitor_days(visitor)`,
  `CREATE TABLE IF NOT EXISTS client_errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    line INTEGER NOT NULL DEFAULT 0,
    col INTEGER NOT NULL DEFAULT 0,
    stack TEXT NOT NULL DEFAULT '',
    page TEXT NOT NULL DEFAULT '',
    ua TEXT NOT NULL DEFAULT '',
    device_json TEXT NOT NULL DEFAULT '{}',
    visitor TEXT NOT NULL DEFAULT '',
    app TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_client_errors_ts ON client_errors(ts)`,
  `CREATE TABLE IF NOT EXISTS client_error_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    total INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS client_error_hourly (
    bucket INTEGER NOT NULL,
    dedup_key TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    severity TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL DEFAULT '',
    biz_code TEXT NOT NULL DEFAULT '',
    http_status INTEGER NOT NULL DEFAULT 0,
    target_host TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT '',
    is_mobile INTEGER NOT NULL DEFAULT 0,
    cnt INTEGER NOT NULL DEFAULT 0,
    sample_message TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (bucket, dedup_key, category, severity, stage, biz_code, http_status, target_host, mode, is_mobile)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ceh_bucket ON client_error_hourly(bucket)`,
  `CREATE TABLE IF NOT EXISTS ceh_visitors (
    bucket INTEGER NOT NULL,
    dedup_key TEXT NOT NULL DEFAULT '',
    visitor TEXT NOT NULL,
    PRIMARY KEY (bucket, dedup_key, visitor)
  )`,
  `CREATE TABLE IF NOT EXISTS feedback_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    feedback_code TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'new',
    category TEXT NOT NULL DEFAULT 'other',
    note TEXT NOT NULL DEFAULT '',
    app TEXT NOT NULL DEFAULT '',
    ua TEXT NOT NULL DEFAULT '',
    page TEXT NOT NULL DEFAULT '',
    visitor TEXT NOT NULL DEFAULT '',
    operation_id TEXT NOT NULL DEFAULT '',
    trace_json TEXT NOT NULL DEFAULT '[]',
    env_json TEXT NOT NULL DEFAULT '{}',
    admin_note TEXT NOT NULL DEFAULT '',
    public_reply TEXT NOT NULL DEFAULT '',
    work_id TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_ts ON feedback_reports(ts DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_status_ts ON feedback_reports(status, ts DESC)`,
  `CREATE TABLE IF NOT EXISTS feedback_rate_limits (
    rate_key TEXT NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (rate_key, ts)
  )`,
  `CREATE TABLE IF NOT EXISTS noise_meta (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS cache_kv (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL,
    exp INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS alert_state (
    rule_key TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'resolved',
    value REAL NOT NULL DEFAULT 0,
    last_fired_at INTEGER NOT NULL DEFAULT 0,
    resolved_at INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT 0
  )`,
];

export const INDEX_STATEMENTS: string[] = [
  'CREATE INDEX IF NOT EXISTS idx_ce_severity_ts ON client_errors(severity, ts)',
  'CREATE INDEX IF NOT EXISTS idx_ce_dedup_ts ON client_errors(dedup_key, ts)',
  'CREATE INDEX IF NOT EXISTS idx_ce_op ON client_errors(operation_id)',
  'CREATE INDEX IF NOT EXISTS idx_cache_kv_exp ON cache_kv(exp)',
  'CREATE INDEX IF NOT EXISTS idx_recent_op ON recent(op_id)',
];

/** client_errors 新增列定义：键为列名，值为完整列 DDL（用于 ALTER TABLE ADD COLUMN）。 */
export const CLIENT_ERROR_NEW_COLUMNS: Record<string, string> = {
  schema_v: 'schema_v INTEGER NOT NULL DEFAULT 1',
  category: 'category TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  severity: 'severity TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  dedup_key: 'dedup_key TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  repeat_count: 'repeat_count INTEGER NOT NULL DEFAULT 1',
  first_ts: 'first_ts INTEGER NOT NULL DEFAULT 0',
  operation_id: 'operation_id TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  trace_id: 'trace_id TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  session_id: 'session_id TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  stage: 'stage TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  service: 'service TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  action: 'action TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  save_mode: 'save_mode TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  channel: 'channel TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  http_status: 'http_status INTEGER NOT NULL DEFAULT 0',
  biz_code: 'biz_code TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  upstream_http: 'upstream_http INTEGER NOT NULL DEFAULT 0',
  target_host: 'target_host TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  final_host: 'final_host TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  edge_colo: 'edge_colo TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  country: 'country TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  outcome: 'outcome TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
  context_json: 'context_json TEXT NOT NULL DEFAULT "{}"'.replace('"{}"', "'{}'"),
  app_build: 'app_build TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"),
};

/** 纯函数：根据现有表的列集合计算需要补的 ALTER 语句，保证重复执行幂等。 */
export function collectMigrationStatements(tableColumns: Record<string, Iterable<string>>): string[] {
  const out: string[] = [];
  const usageNew: Record<string, string> = {
    cancelled: 'cancelled INTEGER NOT NULL DEFAULT 0',
    client_rejected: 'client_rejected INTEGER NOT NULL DEFAULT 0',
  };
  for (const table of ['daily', 'actions']) {
    const cols = new Set(Array.from(tableColumns[table] || []).map(String));
    for (const [col, ddl] of Object.entries(usageNew)) {
      if (!cols.has(col)) out.push('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl);
    }
  }
  const ceCols = new Set(Array.from(tableColumns.client_errors || []).map(String));
  for (const [col, ddl] of Object.entries(CLIENT_ERROR_NEW_COLUMNS)) {
    if (!ceCols.has(col)) out.push('ALTER TABLE client_errors ADD COLUMN ' + ddl);
  }
  const recentCols = new Set(Array.from(tableColumns.recent || []).map(String));
  if (!recentCols.has('op_id')) out.push('ALTER TABLE recent ADD COLUMN op_id TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"));
  if (!recentCols.has('outcome')) out.push('ALTER TABLE recent ADD COLUMN outcome TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"));
  const taskCols = new Set(Array.from(tableColumns.parse_tasks || []).map(String));
  if (!taskCols.has('op_id')) out.push('ALTER TABLE parse_tasks ADD COLUMN op_id TEXT NOT NULL DEFAULT ""'.replace(/""/g, "''"));
  return out;
}

/**
 * 从 CREATE TABLE 语句文本解析列名（避免使用 PRAGMA：
 * Cloudflare Durable Objects SQLite 运行时会拒绝执行 PRAGMA，抛 "not authorized: SQLITE_AUTH"）。
 */
function parseColumnsFromCreateSql(createSql: string): string[] {
  const open = createSql.indexOf('(');
  const close = createSql.lastIndexOf(')');
  if (open < 0 || close <= open) return [];
  const body = createSql.slice(open + 1, close);
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of body) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  const cols: string[] = [];
  for (const part of parts) {
    const m = /^("?[a-zA-Z_][a-zA-Z0-9_]*"?)\s+/.exec(part);
    if (!m) continue;
    const name = m[1].replace(/"/g, '');
    if (['PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN', 'CONSTRAINT'].includes(name.toUpperCase())) continue;
    cols.push(name);
  }
  return cols;
}

function readTableColumns(sql: SqlExecLike, table: string): string[] {
  // 首选标准 sqlite_master 查询；若驱动未返回（如极简 mock），回退 SELECT * LIMIT 0 的列名探测。
  try {
    const rows = sql.exec('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?', 'table', table).toArray();
    if (rows.length && rows[0] && rows[0].sql) return parseColumnsFromCreateSql(String(rows[0].sql));
  } catch {
    // 落到下方 SELECT * LIMIT 0 方式
  }
  const sample = sql.exec('SELECT * FROM ' + table + ' LIMIT 0').toArray();
  return sample.length && typeof sample[0] === 'object' ? Object.keys(sample[0] as Record<string, unknown>) : [];
}

/** 执行幂等迁移：建基础表 → sqlite_master 检查现有列 → 补缺失列（忽略重复列竞争）→ 建索引。绝不使用 PRAGMA。 */
export function runStatsMigration(sql: SqlExecLike): number {
  for (const stmt of BASE_SCHEMA) sql.exec(stmt);
  const tableColumns: Record<string, string[]> = {};
  for (const table of ['daily', 'actions', 'client_errors', 'recent', 'parse_tasks']) {
    tableColumns[table] = readTableColumns(sql, table);
  }
  // 若空库/极简驱动没解析出已有列，但 select * limit 0 返回了字段名，补充合并避免重复 ALTER。
  for (const table of ['daily', 'actions', 'client_errors', 'recent', 'parse_tasks']) {
    if (!tableColumns[table].length) {
      try {
        const probe = sql.exec('SELECT * FROM ' + table + ' LIMIT 0');
        const arr = probe.toArray();
        if (arr.length && typeof arr[0] === 'object') tableColumns[table] = Object.keys(arr[0] as Record<string, unknown>);
      } catch {
        // 表刚建好必有列定义；解析不出则由下方 ALTER 异常兜底。
      }
    }
  }
  const alters = collectMigrationStatements(tableColumns);
  let applied = 0;
  for (const stmt of alters) {
    try {
      sql.exec(stmt);
      applied++;
    } catch (error) {
      // 列已存在（如历史已部分升级或并发迁移）时忽略，其余错误继续抛出以便发现。
      const msg = error instanceof Error ? error.message : String(error);
      if (!/duplicate column name/i.test(msg)) throw error;
    }
  }
  for (const stmt of INDEX_STATEMENTS) sql.exec(stmt);
  return applied;
}

export interface AlertRuleMetrics {
  badSigRepeatSum: number;
  badSigVisitors: number;
  upstreamRejectCnt: number;
  downloadFailCnt: number;
  downloadTotalCnt: number;
  crashVisitors: number;
}

export interface AlertStateItem {
  ruleKey: string;
  status: string;
  value: number;
  lastFiredAt: number;
  resolvedAt: number;
  message: string;
  updatedAt: number;
}

export const ALERT_RULE_LABELS: Record<string, string> = {
  bad_signature_spike: '签名参数拒绝突增（bad_signature）',
  upstream_reject_spike: '上游 CDN 拒绝访问突增（403/567）',
  download_fail_rate: '下载未恢复失败率偏高',
  suspected_crash_spike: '疑似浏览器崩溃/中断（多访客）',
};

/** 纯函数告警规则引擎：同规则 30 分钟冷却，恢复时标 resolved 并记 resolved_at。 */
export function evaluateAlertRules(
  metrics: AlertMetricsInput,
  previous: Record<string, Partial<AlertStateItem>>,
  now: number,
): AlertStateItem[] {
  const specs: { key: string; firing: boolean; value: number; message: string }[] = [
    {
      key: 'bad_signature_spike',
      firing: metrics.badSigRepeatSum >= 10 || metrics.badSigVisitors >= 3,
      value: Math.max(metrics.badSigRepeatSum, metrics.badSigVisitors),
      message: `近10分钟 bad_signature 重复 ${metrics.badSigRepeatSum} 次、独立访客 ${metrics.badSigVisitors} 人`,
    },
    {
      key: 'upstream_reject_spike',
      firing: metrics.upstreamRejectCnt >= 20,
      value: metrics.upstreamRejectCnt,
      message: `近15分钟上游 HTTP 403/567 共 ${metrics.upstreamRejectCnt} 次`,
    },
    {
      key: 'download_fail_rate',
      firing: metrics.downloadTotalCnt >= 20 && (metrics.downloadFailCnt / Math.max(1, metrics.downloadTotalCnt)) > 0.3,
      value: metrics.downloadTotalCnt > 0 ? Number((metrics.downloadFailCnt / metrics.downloadTotalCnt).toFixed(4)) : 0,
      message: `近1小时下载失败未恢复 ${metrics.downloadFailCnt}/${metrics.downloadTotalCnt}`,
    },
    {
      key: 'suspected_crash_spike',
      firing: metrics.crashVisitors >= 3,
      value: metrics.crashVisitors,
      message: `近15分钟疑似中断涉及 ${metrics.crashVisitors} 个不同访客`,
    },
  ];
  return specs.map((spec) => {
    const prev = previous[spec.key] || {};
    const prevStatus = String(prev.status || 'resolved');
    const prevFiredAt = Number(prev.lastFiredAt || 0);
    if (spec.firing) {
      const cooldownElapsed = now - prevFiredAt >= ALERT_COOLDOWN_MS;
      const lastFiredAt = prevStatus !== 'firing' || cooldownElapsed ? now : prevFiredAt;
      return {
        ruleKey: spec.key,
        status: 'firing',
        value: spec.value,
        lastFiredAt,
        resolvedAt: 0,
        message: spec.message,
        updatedAt: now,
      };
    }
    return {
      ruleKey: spec.key,
      status: prevStatus === 'firing' ? 'resolved' : prevStatus,
      value: spec.value,
      lastFiredAt: prevFiredAt,
      resolvedAt: prevStatus === 'firing' ? now : Number(prev.resolvedAt || 0),
      message: prevStatus === 'firing' ? '条件已恢复：' + spec.message : String(prev.message || ''),
      updatedAt: now,
    };
  });
}

export interface AlertMetricsInput {
  badSigRepeatSum: number;
  badSigVisitors: number;
  upstreamRejectCnt: number;
  downloadFailCnt: number;
  downloadTotalCnt: number;
  crashVisitors: number;
}

function cleanText(value: unknown, max: number): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

type StatOutcome = 'success' | 'error' | 'client' | 'cancelled';

/** 归一化单条统计的 outcome；兼容旧数据（outcome 为空）时按 ok + detail 前缀派生。 */
export function deriveStatOutcome(rawOutcome: unknown, okFlag: number | boolean, detail: unknown): StatOutcome {
  const ok = okFlag === true || Number(okFlag) === 1;
  const d = String(detail || '').trim().toLowerCase();
  if (ok) return 'success';
  const raw = String(rawOutcome || '').trim();
  if (raw === 'cancelled' || raw === 'client' || raw === 'error') return raw;
  if (d.startsWith('stream_cancel')) return 'cancelled';
  const codeHead = d.split(/[:： ·]/)[0] || '';
  if (codeHead === 'method_not_allowed' || codeHead === 'bad_request' || codeHead === 'bad_json' || codeHead === 'bad_body') return 'client';
  return 'error';
}

function toCount(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.round(n), 1e15);
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseJsonArray(raw: unknown): unknown[] {
  try {
    const parsed = JSON.parse(String(raw || '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseClientErrorDevice(raw: unknown): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const input = parsed as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const field of CLIENT_ERROR_DEVICE_FIELDS) {
      if (!(field.key in input)) continue;
      const text = cleanClientErrorText(input[field.key], field.max);
      if (text) out[field.key] = text;
    }
    return out;
  } catch {
    return {};
  }
}

export function shanghaiDay(ts: number): string {
  return new Date(ts + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function dayStartUtc(day: string): number {
  const [year, month, date] = day.split('-').map((part) => Number.parseInt(part, 10));
  return Date.UTC(year || 1970, (month || 1) - 1, date || 1);
}

export function shiftDay(day: string, delta: number): string {
  return new Date(dayStartUtc(day) + delta * DAY_MS).toISOString().slice(0, 10);
}

export function clampDays(value: unknown): number {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return DEFAULT_DAYS;
  return Math.min(MAX_DAYS, Math.max(1, n));
}

function methodNotAllowed(): Response {
  return json({ ok: false, error: { code: 'method_not_allowed', message: '请求方法不允许' } }, { status: 405 });
}

function badRequest(code: string, message: string): Response {
  return json({ ok: false, error: { code, message } }, { status: 400 });
}


export class Stats implements DurableObject {
  private writesSinceCleanup = 0;

  constructor(private ctx: DurableObjectState, private env: Env) {
    this.ctx.blockConcurrencyWhile(async () => {
      runStatsMigration(this.ctx.storage.sql);
      // 确保有一个定期清理/评估的 alarm 已排队（不覆盖已有更早的调度）
      try {
        const existing = await this.ctx.storage.getAlarm();
        if (existing === null || existing === undefined) {
          await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
        }
      } catch {
        // 测试桩不支持 alarm 时忽略
      }
    });
  }

  async alarm(): Promise<void> {
    try {
      this.cleanupRetention();
      this.runAlertEvaluation();
    } finally {
      try {
        await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
      } catch {
        // ignore
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case '/inc':
          return request.method === 'POST' ? this.handleInc(request) : methodNotAllowed();
        case '/snapshot':
          return request.method === 'GET' ? this.handleSnapshot(url) : methodNotAllowed();
        case '/tasks':
          return request.method === 'GET' ? this.handleTasks() : methodNotAllowed();
        case '/visit':
          return request.method === 'POST' ? this.handleVisit(request) : methodNotAllowed();
        case '/cache/get':
          return request.method === 'POST' ? this.handleCacheGet(request) : methodNotAllowed();
        case '/cache/set':
          return request.method === 'POST' ? this.handleCacheSet(request) : methodNotAllowed();
        case '/cache/delete':
          return request.method === 'POST' ? this.handleCacheDelete(request) : methodNotAllowed();
        case '/counter/incr':
          return request.method === 'POST' ? this.handleCounterIncr(request) : methodNotAllowed();
        case '/client-error':
          return request.method === 'POST' ? this.handleClientErrorWrite(request) : methodNotAllowed();
        case '/client-errors':
          if (request.method === 'GET') return this.handleClientErrors(url, false);
          if (request.method === 'DELETE') return this.handleDeleteClientErrors();
          return methodNotAllowed();
        case '/client-errors/export':
          return request.method === 'GET' ? this.handleClientErrors(url, true) : methodNotAllowed();
        case '/feedback':
          return request.method === 'POST' ? this.handleFeedbackCreate(request) : methodNotAllowed();
        case '/feedback/list':
          return request.method === 'GET' ? this.handleFeedbackList(url, false) : methodNotAllowed();
        case '/feedback/export':
          return request.method === 'GET' ? this.handleFeedbackList(url, true) : methodNotAllowed();
        case '/feedback/update':
          return request.method === 'POST' ? this.handleFeedbackUpdate(request) : methodNotAllowed();
        case '/feedback/public':
          return request.method === 'GET' ? this.handleFeedbackPublic(url) : methodNotAllowed();
        case '/operation':
          return request.method === 'GET' ? this.handleOperation(url) : methodNotAllowed();
        case '/alerts':
          if (request.method === 'GET') return this.handleAlertsGet();
          if (request.method === 'POST') return this.handleAlertsEvaluate(request);
          return methodNotAllowed();
        case '/alerts/evaluate':
          return request.method === 'POST' ? this.handleAlertsEvaluate(request) : methodNotAllowed();
        default:
          return json({ ok: false, error: { code: 'not_found', message: '未知的统计接口' } }, { status: 404 });
      }
    } catch (error) {
      return json(
        { ok: false, error: { code: 'stats_error', message: error instanceof Error ? error.message : '统计处理失败' } },
        { status: 500 },
      );
    }
  }

  private bumpNoise(key: string, delta = 1): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO noise_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = value + excluded.value`,
      key,
      delta,
    );
  }

  private readNoise(): { viewTransitionFiltered: number; rateLimitedDropped: number } {
    const rows = this.ctx.storage.sql.exec<{ key: string; value: number }>(`SELECT key, value FROM noise_meta`).toArray();
    const map: Record<string, number> = {};
    for (const row of rows) map[String(row.key)] = Number(row.value) || 0;
    return {
      viewTransitionFiltered: map.viewTransitionFiltered || 0,
      rateLimitedDropped: map.rateLimitedDropped || 0,
    };
  }

  private cleanupRetention(): void {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec(`DELETE FROM client_errors WHERE ts < ?`, now - CE_RETAIN_DAYS * DAY_MS);
    sql.exec(`DELETE FROM client_errors WHERE id < (SELECT COALESCE(MIN(id), 0) FROM (SELECT id FROM client_errors ORDER BY id DESC LIMIT 1 OFFSET ?))`, CE_HARD_CAP);
    // 上面查询在表不足 CE_HARD_CAP 时子查询为 NULL，COALESCE 回退 MIN(id)-1 以免误删
    sql.exec(`DELETE FROM feedback_reports WHERE ts < ?`, now - FEEDBACK_RETAIN_DAYS * DAY_MS);
    sql.exec(`DELETE FROM client_error_hourly WHERE bucket < ?`, now - HOURLY_RETAIN_DAYS * DAY_MS);
    sql.exec(`DELETE FROM ceh_visitors WHERE bucket < ?`, now - 14 * DAY_MS);
    sql.exec(`DELETE FROM feedback_rate_limits WHERE ts < ?`, now - FEEDBACK_RATE_WINDOW_MS * 2);
    sql.exec(`DELETE FROM ceh_visitors WHERE bucket < ?`, now - HOURLY_RETAIN_DAYS * DAY_MS);
    sql.exec('DELETE FROM cache_kv WHERE exp > 0 AND exp <= ?', now);
  }

private async handleInc(request: Request): Promise<Response> {
    const body = await readObjectBody(request);
    if (!body) return badRequest('bad_json', '请求体不是合法的 JSON 对象');
    const service = cleanText(body.service, 40) || 'unknown';
    const action = cleanText(body.action, 60) || 'unknown';
    const okFlag = body.ok === false || body.ok === 0 || body.ok === 'false' ? 0 : 1;
    const outcome = deriveStatOutcome(body.outcome, okFlag, body.detail);
    const errorInc = outcome === 'error' ? 1 : 0;
    const clientRejectedInc = outcome === 'client' ? 1 : 0;
    const cancelledInc = outcome === 'cancelled' ? 1 : 0;
    const ms = toCount(body.ms);
    const bytes = toCount(body.bytes);
    const opId = cleanClientErrorId(body.opId);
    const detail = cleanText(body.detail, 200);
    const rawTask = body.task && typeof body.task === 'object' && !Array.isArray(body.task)
      ? body.task as Record<string, unknown>
      : null;
    const taskInput = rawTask ? redactTaskInput(String(rawTask.input || '').slice(0, 2000)).slice(0, 200) : '';
    const taskOutcome = rawTask ? cleanText(rawTask.outcome, 300) : '';
    const taskErrorCode = rawTask ? cleanText(rawTask.errorCode, 80) : '';
    // 管理侧错误信息脱敏：抹掉 URL query / Cookie / Authorization / token 等（审计 L4）。
    const taskErrorMessage = rawTask ? sanitizeTextSecrets(cleanText(rawTask.errorMessage, 300), 300) : '';
    const ts = Date.now();
    const day = shanghaiDay(ts);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO daily (day, requests, errors, downloads, bytes, netease, bilibili, proxy, client_rejected, cancelled)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET
           requests = requests + 1,
           errors = errors + excluded.errors,
           downloads = downloads + excluded.downloads,
           bytes = bytes + excluded.bytes,
           netease = netease + excluded.netease,
           bilibili = bilibili + excluded.bilibili,
           proxy = proxy + excluded.proxy,
           client_rejected = client_rejected + excluded.client_rejected,
           cancelled = cancelled + excluded.cancelled`,
        day,
        errorInc,
        action === 'download' || action === 'redirect' ? 1 : 0,
        bytes,
        service === 'netease' ? 1 : 0,
        service === 'bilibili' ? 1 : 0,
        service === 'proxy' ? 1 : 0,
        clientRejectedInc,
        cancelledInc,
      );
      sql.exec(
        `INSERT INTO actions (service, action, count, errors, bytes, client_rejected, cancelled)
         VALUES (?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(service, action) DO UPDATE SET
           count = count + 1,
           errors = errors + excluded.errors,
           bytes = bytes + excluded.bytes,
           client_rejected = client_rejected + excluded.client_rejected,
           cancelled = cancelled + excluded.cancelled`,
        service,
        action,
        errorInc,
        bytes,
        clientRejectedInc,
        cancelledInc,
      );
      sql.exec(
        `INSERT INTO recent (ts, service, action, ok, ms, detail, op_id, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ts,
        service,
        action,
        outcome === 'success' ? 1 : 0,
        ms,
        detail,
        opId,
        outcome,
      );
      sql.exec(
        `DELETE FROM recent WHERE id < (SELECT COALESCE(MIN(id), 0) FROM (SELECT id FROM recent ORDER BY id DESC LIMIT 1 OFFSET ?))`,
        RECENT_KEEP,
      );
      if (rawTask) {
        sql.exec(
          `INSERT INTO parse_tasks (ts, service, action, input, ok, ms, outcome, error_code, error_message, op_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ts,
          service,
          action,
          taskInput,
          okFlag,
          ms,
          taskOutcome,
          taskErrorCode,
          taskErrorMessage,
          opId,
        );
        sql.exec(
          `DELETE FROM parse_tasks WHERE id < (SELECT COALESCE(MIN(id), 0) FROM (SELECT id FROM parse_tasks ORDER BY id DESC LIMIT 1 OFFSET ?))`,
          TASK_KEEP,
        );
      }
    });
    return json({ ok: true });
  }

  private async handleVisit(request: Request): Promise<Response> {
    const body = await readObjectBody(request);
    if (!body) return badRequest('bad_json', '请求体不是合法的 JSON 对象');
    const visitor = String(body.visitor ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{16,64}$/.test(visitor)) return badRequest('bad_visitor', 'visitor 必须为 16–64 位十六进制字符串');
    const event = body.event === 'open' ? 'open' : body.event === 'use' ? 'use' : '';
    if (!event) return badRequest('bad_event', 'event 只支持 open 或 use');
    const now = Date.now();
    let ts = now;
    if (body.ts !== undefined && body.ts !== null) {
      const raw = Number(body.ts);
      if (!Number.isFinite(raw) || raw <= 0) return badRequest('bad_ts', 'ts 必须为毫秒时间戳');
      ts = Math.min(Math.floor(raw), now);
    }
    const day = shanghaiDay(ts);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      if (event === 'open') {
        sql.exec(
          `INSERT INTO visitor_days (day, visitor, visits, uses, first_ts, last_ts)
           VALUES (?, ?, 1, 0, ?, ?)
           ON CONFLICT(day, visitor) DO UPDATE SET
             visits = visits + 1, first_ts = MIN(first_ts, excluded.first_ts), last_ts = MAX(last_ts, excluded.last_ts)`,
          day, visitor, ts, ts,
        );
      } else {
        sql.exec(
          `INSERT INTO visitor_days (day, visitor, visits, uses, first_ts, last_ts)
           VALUES (?, ?, 0, 1, ?, ?)
           ON CONFLICT(day, visitor) DO UPDATE SET
             uses = uses + 1, first_ts = MIN(first_ts, excluded.first_ts), last_ts = MAX(last_ts, excluded.last_ts)`,
          day, visitor, ts, ts,
        );
      }
    });
    return json({ ok: true, day });
  }

  // ===== 通用短缓存 / 计数器（替代 KV 高频写；见 src/lib/cache-store.ts） ===== //

  private cacheKeyOf(body: Record<string, unknown>): string {
    return String(body.key ?? '').slice(0, 512);
  }

  /** 0 = 永不过期（设置 / 账号等长期数据）；负数或非数字返回 -1 视作非法。 */
  private cacheTtlOf(body: Record<string, unknown>): number {
    const raw = Number(body.ttlSec ?? 0);
    if (!Number.isFinite(raw) || raw < 0) return -1;
    const n = Math.floor(raw);
    if (n === 0) return 0;
    return Math.min(n, 30 * 24 * 3600);
  }

  private async handleCacheGet(request: Request): Promise<Response> {
    const body = await readObjectBody(request);
    if (!body) return badRequest('bad_json', '请求体不是合法的 JSON 对象');
    const key = this.cacheKeyOf(body);
    if (!key) return badRequest('bad_key', '缺少 key');
    const now = Date.now();
    const rows = this.ctx.storage.sql.exec<{ v: string; exp: number }>('SELECT v, exp FROM cache_kv WHERE k = ?', key).toArray();
    const row = rows[0];
    const exp = row ? Number(row.exp) : 0;
    // exp = 0 表示永不过期（设置 / 账号等长期数据）
    const live = Boolean(row) && (exp === 0 || exp > now);
    if (!live) {
      if (row) this.ctx.storage.sql.exec('DELETE FROM cache_kv WHERE k = ?', key);
      return json({ ok: true, value: null });
    }
    return json({ ok: true, value: String(row.v), exp });
  }

  private async handleCacheSet(request: Request): Promise<Response> {
    const body = await readObjectBody(request);
    if (!body) return badRequest('bad_json', '请求体不是合法的 JSON 对象');
    const key = this.cacheKeyOf(body);
    if (!key) return badRequest('bad_key', '缺少 key');
    const ttlSec = this.cacheTtlOf(body);
    if (ttlSec < 0) return badRequest('bad_ttl', 'ttlSec 必须是非负整数（0 表示永不过期）');
    const value = typeof body.value === 'string' ? body.value : JSON.stringify(body.value ?? null);
    if (value.length > 512 * 1024) return badRequest('too_large', '缓存值过大（上限 512KB）');
    this.ctx.storage.sql.exec(
      `INSERT INTO cache_kv (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp`,
      key, value, ttlSec === 0 ? 0 : Date.now() + ttlSec * 1000,
    );
    return json({ ok: true });
  }

  private async handleCacheDelete(request: Request): Promise<Response> {
    const body = await readObjectBody(request);
    if (!body) return badRequest('bad_json', '请求体不是合法的 JSON 对象');
    const key = this.cacheKeyOf(body);
    if (!key) return badRequest('bad_key', '缺少 key');
    this.ctx.storage.sql.exec('DELETE FROM cache_kv WHERE k = ?', key);
    return json({ ok: true });
  }

  /** 原子自增（限流计数）：同一 key 在 ttl 内累加，过期后从 1 重新开始。 */
  private async handleCounterIncr(request: Request): Promise<Response> {
    const body = await readObjectBody(request);
    if (!body) return badRequest('bad_json', '请求体不是合法的 JSON 对象');
    const key = this.cacheKeyOf(body);
    if (!key) return badRequest('bad_key', '缺少 key');
    const ttlSec = this.cacheTtlOf(body);
    if (ttlSec <= 0) return badRequest('bad_ttl', 'ttlSec 必须为正整数');
    const now = Date.now();
    let count = 0;
    this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec<{ v: string; exp: number }>('SELECT v, exp FROM cache_kv WHERE k = ?', key).toArray();
      const row = rows[0];
      const prev = row && (Number(row.exp) === 0 || Number(row.exp) > now) ? (Number.parseInt(String(row.v), 10) || 0) : 0;
      count = prev + 1;
      this.ctx.storage.sql.exec(
        `INSERT INTO cache_kv (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp`,
        key, String(count), now + ttlSec * 1000,
      );
    });
    return json({ ok: true, count });
  }

  /** DO 内滑动窗口限流：按 rateKey 哈希在 60 秒内最多 30 次（按事件条数计）。返回该批允许写入的最大条数。 */
  private allowClientErrorBatch(rateKey: string, requestedCount: number, now: number): number {
    if (!rateKey) return requestedCount;
    // 内存滑动窗口：单 DO 实例内原子（单线程事件循环），重启自动清空，无 KV 两次非原子 IO。
    const store = getRateWindowMap(this);
    const cutoff = now - CLIENT_ERROR_RATE_WINDOW_MS;
    let stamps = (store.get(rateKey) || []).filter((t) => t > cutoff);
    const remaining = Math.max(0, CLIENT_ERROR_RATE_MAX - stamps.length);
    const allowed = Math.min(requestedCount, remaining);
    for (let i = 0; i < allowed; i++) stamps.push(now);
    if (stamps.length) store.set(rateKey, stamps);
    else store.delete(rateKey);
    return allowed;
  }

  private async handleClientErrorWrite(request: Request): Promise<Response> {
    let parsed: unknown;
    try {
      parsed = await request.json();
    } catch {
      return badRequest('bad_json', '请求体不是合法的 JSON');
    }
    const envelope = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    const rawList: Record<string, unknown>[] = [];
    if (Array.isArray(parsed)) {
      for (const item of parsed) if (item && typeof item === 'object' && !Array.isArray(item)) rawList.push(item as Record<string, unknown>);
    } else if (envelope && Array.isArray(envelope.events)) {
      for (const item of envelope.events.slice(0, 20)) {
        if (item && typeof item === 'object' && !Array.isArray(item)) rawList.push(item as Record<string, unknown>);
      }
    } else if (envelope) {
      rawList.push(envelope);
    } else {
      return badRequest('bad_json', '请求体不是合法的 JSON 对象或数组');
    }
    const rateKey = envelope ? cleanText(envelope.rateKey, 80) : '';
    const topColo = envelope ? cleanText(envelope.edgeColo, 16) : '';
    const topCountry = envelope ? cleanText(envelope.country, 8) : '';
    const now = Date.now();
    const allowedByRate = this.allowClientErrorBatch(rateKey, rawList.length, now);

    const sql = this.ctx.storage.sql;
    let accepted = 0;
    let dropped = Math.max(0, rawList.length - allowedByRate);
    if (dropped > 0) this.bumpNoise('rateLimitedDropped', dropped);

    this.ctx.storage.transactionSync(() => {
      for (let i = 0; i < Math.min(rawList.length, allowedByRate); i++) {
        const body = rawList[i];
        const message = cleanClientErrorText(body.message, CLIENT_ERROR_MESSAGE_MAX);
        if (!message) { dropped++; continue; }
        const kind = normalizeClientErrorKind(body.kind) || 'manual';
        const stack = cleanClientErrorText(body.stack, CLIENT_ERROR_STACK_MAX, true);
        // 已知无害 ViewTransition：计入噪声统计，不写 client_errors 明细
        if ((kind === 'promise' && /Transition was aborted because of invalid state|ViewTransition opt-in disabled|Skipping view transition/i.test(message) && (!stack || !/assets\//.test(stack))) || (kind === 'js' && message === 'Script error.' && !stack)) {
          this.bumpNoise('viewTransitionFiltered', 1);
          dropped++;
          continue;
        }
        const visitorRaw = cleanClientErrorText(body.visitor, 64).toLowerCase();
        const visitor = /^[0-9a-f]{16,64}$/.test(visitorRaw) ? visitorRaw : '';
        const v2 = cleanClientErrorV2Fields(body);
        // v1 未传 severity/category 时给合理默认，便于按严重度筛选
        const category = v2.category || (kind === 'resource' ? 'resource_error' : 'exception');
        const severity = v2.severity || (v2.outcome === 'recovered' ? 'warn' : 'error');
        const dedupKey = v2.dedup_key || (category + ':' + kind + ':' + message.slice(0, 80)).slice(0, 128);
        const contextJson = JSON.stringify(v2.context);
        const edgeColo = v2.edge_colo || topColo;
        const country = v2.country || topCountry;
        const firstTs = v2.first_ts || now;
        const mode = normalizeClientErrorMode(body.mode);
        sql.exec(
          `INSERT INTO client_errors (
            ts, kind, message, source, line, col, stack, page, ua, device_json, visitor, app, mode,
            schema_v, category, severity, dedup_key, repeat_count, first_ts, operation_id, trace_id, session_id,
            stage, service, action, save_mode, channel, http_status, biz_code, upstream_http, target_host, final_host,
            edge_colo, country, outcome, context_json, app_build
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          now, kind, message,
          cleanClientErrorText(body.source, CLIENT_ERROR_SOURCE_MAX),
          clampClientErrorInt(body.line), clampClientErrorInt(body.col), stack,
          cleanClientErrorPage(body.page), cleanClientErrorText(body.ua, CLIENT_ERROR_UA_MAX),
          JSON.stringify(cleanClientErrorDevice(body.device)), visitor,
          cleanClientErrorText(body.app, CLIENT_ERROR_APP_MAX), mode,
          v2.schema_v, category, severity, dedupKey, v2.repeat_count, firstTs,
          v2.operation_id, v2.trace_id, v2.session_id, v2.stage, v2.service, v2.action,
          v2.save_mode, v2.channel, v2.http_status, String(v2.biz_code), v2.upstream_http,
          v2.target_host, v2.final_host, edgeColo, country, v2.outcome, contextJson, v2.app_build || cleanClientErrorText(body.app, CLIENT_ERROR_APP_MAX),
        );
        // 小时聚合 + 小时访客去重
        const bucket = Math.floor(now / HOUR_MS) * HOUR_MS;
        const isMobile = v2.context.isMobile === 1 ? 1 : 0;
        sql.exec(
          `INSERT INTO client_error_hourly (bucket, dedup_key, category, severity, stage, biz_code, http_status, target_host, mode, is_mobile, cnt, sample_message)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket, dedup_key, category, severity, stage, biz_code, http_status, target_host, mode, is_mobile)
           DO UPDATE SET cnt = cnt + excluded.cnt, sample_message = excluded.sample_message`,
          bucket, dedupKey, category, severity, v2.stage, String(v2.biz_code), v2.http_status, v2.target_host, mode, isMobile,
          Math.max(1, v2.repeat_count), message,
        );
        if (visitor) {
          sql.exec(
            `INSERT OR IGNORE INTO ceh_visitors (bucket, dedup_key, visitor) VALUES (?, ?, ?)`,
            bucket, dedupKey, visitor,
          );
        }
        accepted++;
      }
      if (accepted > 0) {
        sql.exec(
          `INSERT INTO client_error_meta (id, total) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET total = total + excluded.total`,
          accepted,
        );
      }
    });
    this.writesSinceCleanup += accepted;
    if (this.writesSinceCleanup >= CLEANUP_EVERY_WRITES) {
      this.writesSinceCleanup = 0;
      this.cleanupRetention();
      this.runAlertEvaluation();
    } else if (accepted > 0) {
      // 每次批量写入惰性评估告警（仅统计 SQL 聚合，开销很小）
      this.runAlertEvaluation();
    }
    return json({ ok: true, accepted, dropped });
  }

  private buildClientErrorFilter(url: URL, allowPagination: boolean): { where: string; params: unknown[]; limit: number; cursorId: number } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    const severity = cleanText(url.searchParams.get('severity'), 16);
    if (severity) { clauses.push('severity = ?'); params.push(severity); }
    const category = cleanText(url.searchParams.get('category'), 32);
    if (category) { clauses.push('category = ?'); params.push(category); }
    const stage = cleanText(url.searchParams.get('stage'), 40);
    if (stage) { clauses.push('stage = ?'); params.push(stage); }
    const q = cleanText(url.searchParams.get('q'), 80);
    if (q) {
      clauses.push('(message LIKE ? OR target_host LIKE ? OR biz_code LIKE ? OR operation_id LIKE ?)');
      const like = '%' + q + '%';
      params.push(like, like, like, like);
    }
    const since = Number(url.searchParams.get('since'));
    if (url.searchParams.get('since') && Number.isFinite(since) && since > 0) { clauses.push('ts >= ?'); params.push(Math.floor(since)); }
    const until = Number(url.searchParams.get('until'));
    if (url.searchParams.get('until') && Number.isFinite(until) && until > 0) { clauses.push('ts <= ?'); params.push(Math.floor(until)); }
    if (url.searchParams.get('hideNoise') === '1') {
      // 括号必须包住整个 hideNoise 条件：外层按 AND 拼接，缺括号会变成 A AND B OR C 从而绕过其它筛选（审计 L4）。
      clauses.push("((kind != 'promise') OR (message NOT LIKE ? AND message NOT LIKE ? AND message NOT LIKE ?))");
      params.push('%Transition was aborted because of invalid state%', '%ViewTransition opt-in disabled%', '%Skipping view transition%');
    }
    const cursorId = allowPagination ? Math.max(0, Math.floor(Number(url.searchParams.get('cursor')) || 0)) : 0;
    if (cursorId > 0) { clauses.push('id < ?'); params.push(cursorId); }
    const limit = url.searchParams.has('limit') || allowPagination
      ? (allowPagination ? Math.min(300, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 100) || 100)) : clampClientErrorLimit(url.searchParams.get('limit')))
      : 100;
    return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', params, limit, cursorId };
  }

  private mapClientErrorRow(row: Record<string, unknown>): Record<string, unknown> {
    const contextJson = row.context_json !== undefined ? String(row.context_json || '{}') : '{}';
    return {
      id: Number(row.id),
      ts: Number(row.ts),
      kind: String(row.kind ?? ''),
      message: String(row.message ?? ''),
      source: String(row.source ?? ''),
      line: Number(row.line ?? 0),
      col: Number(row.col ?? 0),
      stack: String(row.stack ?? ''),
      page: String(row.page ?? ''),
      ua: String(row.ua ?? ''),
      device: parseClientErrorDevice(row.device_json),
      visitor: String(row.visitor ?? ''),
      app: String(row.app ?? ''),
      mode: String(row.mode ?? ''),
      schema_v: Number(row.schema_v ?? 1),
      category: String(row.category ?? ''),
      severity: String(row.severity ?? ''),
      dedup_key: String(row.dedup_key ?? ''),
      repeat_count: Number(row.repeat_count ?? 1),
      first_ts: Number(row.first_ts ?? 0),
      operation_id: String(row.operation_id ?? ''),
      trace_id: String(row.trace_id ?? ''),
      session_id: String(row.session_id ?? ''),
      stage: String(row.stage ?? ''),
      service: String(row.service ?? ''),
      action: String(row.action ?? ''),
      save_mode: String(row.save_mode ?? ''),
      channel: String(row.channel ?? ''),
      http_status: Number(row.http_status ?? 0),
      biz_code: String(row.biz_code ?? ''),
      upstream_http: Number(row.upstream_http ?? 0),
      target_host: String(row.target_host ?? ''),
      final_host: String(row.final_host ?? ''),
      edge_colo: String(row.edge_colo ?? ''),
      country: String(row.country ?? ''),
      outcome: String(row.outcome ?? ''),
      context: parseJsonObject(contextJson),
      app_build: String(row.app_build ?? ''),
    };
  }

  private handleClientErrors(url: URL, isExport: boolean): Response {
    const sql = this.ctx.storage.sql;
    const hasQuery = Array.from(url.searchParams.keys()).length > 0;
    // 无 query 的 GET /client-errors 与旧导出保持原默认行为（limit=100 / 1000），兼容旧测试与前端。
    if (!hasQuery && !isExport) return this.readClientErrors(clampClientErrorLimit(null), '', [], false);
    const maxLimit = isExport ? 5000 : undefined;
    const filter = this.buildClientErrorFilter(url, !isExport);
    const limit = isExport
      ? (url.searchParams.has('limit') ? Math.min(5000, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 5000) || 5000)) : 5000)
      : filter.limit;
    void maxLimit;
    const groupMode = url.searchParams.get('group') === '1' && !isExport;
    return this.readClientErrors(limit, filter.where, filter.params, groupMode, isExport);
  }

  private readClientErrors(limit: number, where: string, params: unknown[], groupMode: boolean, isExport = false): Response {
    const sql = this.ctx.storage.sql;
    const retainedRow = sql.exec<{ retained: number }>(`SELECT COUNT(*) AS retained FROM client_errors`).one();
    const totalRow = sql.exec<{ total: number }>(`SELECT total FROM client_error_meta WHERE id = 1`).toArray()[0];
    const retained = Number(retainedRow?.retained ?? 0);
    const total = Math.max(Number(totalRow?.total ?? 0), retained);

    if (groupMode) {
      const groups = sql.exec<Record<string, SqlStorageValue>>(
        `SELECT CASE WHEN dedup_key != '' THEN dedup_key ELSE (category || '|' || severity || '|' || stage || '|' || biz_code || '|' || http_status || '|' || target_host) END AS group_key,
          MIN(dedup_key) AS sample_dedup, MIN(category) AS category, MIN(severity) AS severity, MIN(stage) AS stage,
          MIN(biz_code) AS biz_code, MIN(http_status) AS http_status, MIN(target_host) AS target_host,
          SUM(repeat_count) AS total_count, COUNT(*) AS event_rows, MIN(ts) AS first_ts, MAX(ts) AS last_ts,
          COUNT(DISTINCT CASE WHEN visitor != '' THEN visitor END) AS visitors, MAX(id) AS max_id
         FROM client_errors ${where} GROUP BY group_key ORDER BY last_ts DESC LIMIT ?`,
        ...params, limit,
      ).toArray().map((row) => ({
        groupKey: String(row.group_key || ''),
        dedup_key: String(row.sample_dedup || ''),
        category: String(row.category || ''),
        severity: String(row.severity || ''),
        stage: String(row.stage || ''),
        biz_code: String(row.biz_code || ''),
        http_status: Number(row.http_status || 0),
        target_host: String(row.target_host || ''),
        total_count: Number(row.total_count || 0),
        event_rows: Number(row.event_rows || 0),
        first_ts: Number(row.first_ts || 0),
        last_ts: Number(row.last_ts || 0),
        visitors: Number(row.visitors || 0),
      }));
      const groupsOut = groups.map((g) => Object.assign({}, g, { key: g.groupKey, dedupKey: g.dedup_key, totalCount: g.total_count, firstTs: g.first_ts, lastTs: g.last_ts, sampleMessage: g.dedup_key, bizCode: g.biz_code, httpStatus: g.http_status, targetHost: g.target_host }));
      return json({ generatedAt: Date.now(), limit, total, retained, groups: groupsOut, errors: [], nextCursor: '', hasMore: false });
    }

    const rows = sql.exec<Record<string, SqlStorageValue>>(
      `SELECT * FROM client_errors ${where} ORDER BY id DESC LIMIT ?`,
      ...params, limit + (isExport ? 0 : 1),
    ).toArray();
    const hasMore = !isExport && rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore && sliced.length ? String(Number(sliced[sliced.length - 1].id)) : '';
    return json({
      generatedAt: Date.now(),
      limit,
      total,
      retained,
      errors: sliced.map((row) => this.mapClientErrorRow(row)),
      nextCursor,
      hasMore,
    });
  }

  private handleDeleteClientErrors(): Response {
    const sql = this.ctx.storage.sql;
    let cleared = 0;
    this.ctx.storage.transactionSync(() => {
      const row = sql.exec<{ cleared: number }>(`SELECT COUNT(*) AS cleared FROM client_errors`).one();
      cleared = Number(row?.cleared ?? 0);
      sql.exec(`DELETE FROM client_errors`);
      sql.exec(`DELETE FROM client_error_meta WHERE id = 1`);
    });
    return json({ ok: true, cleared });
  }

  private generateFeedbackCode(): string {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let code = 'FB-';
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return code;
  }

  private handleFeedbackCreate(request: Request): Promise<Response> | Response {
    return (async () => {
      const body = await readObjectBody(request);
      if (!body) return badRequest('bad_json', '请求体不是合法的 JSON 对象');
      const rawReport: Record<string, unknown> = body.report && typeof body.report === 'object' && !Array.isArray(body.report) ? Object.assign({}, body.report as Record<string, unknown>) : Object.assign({}, body);
      const report: Record<string, unknown> = Object.assign({}, rawReport, { operation_id: rawReport.operation_id || cleanClientErrorId(rawReport.operationId), work_id: rawReport.work_id || cleanText(rawReport.workId, 80) });
      const rateKey = cleanText(body.rateKey, 80);
      const now = Date.now();
      const cutoff = now - FEEDBACK_RATE_WINDOW_MS;
      const sql = this.ctx.storage.sql;

      // 清理过期窗口后原子检查每小时 5 次限流
      sql.exec(`DELETE FROM feedback_rate_limits WHERE ts <= ?`, cutoff);
      if (rateKey) {
        const countRow = sql.exec<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM feedback_rate_limits WHERE rate_key = ? AND ts > ?`,
          rateKey, cutoff,
        ).one();
        if (Number(countRow?.cnt || 0) >= FEEDBACK_RATE_MAX) {
          return json({ ok: false, error: { code: 'rate_limited', message: '提交过于频繁，请稍后再试' } }, { status: 429 });
        }
      }

      const idStr = await this.insertFeedbackWithRetry(report, now);
      if (!idStr) return json({ ok: false, error: { code: 'feedback_error', message: '反馈保存失败' } }, { status: 503 });
      const saved = sql.exec<{ id: number; feedback_code: string }>(`SELECT id, feedback_code FROM feedback_reports WHERE id = ?`, Number(idStr)).one();
      if (rateKey) {
        sql.exec(`INSERT INTO feedback_rate_limits (rate_key, ts) VALUES (?, ?)`, rateKey, now);
      }
      return json({ ok: true, feedbackCode: String(saved?.feedback_code || ''), id: String(saved?.id || idStr) });
    })();
  }

  private async insertFeedbackWithRetry(report: Record<string, unknown>, ts: number): Promise<string> {
    const sql = this.ctx.storage.sql;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = this.generateFeedbackCode();
      try {
        sql.exec(
          `INSERT INTO feedback_reports (
            ts, feedback_code, status, category, note, app, ua, page, visitor, operation_id,
            trace_json, env_json, admin_note, public_reply, work_id
          ) VALUES (?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?)`,
          ts, code,
          cleanText(report.category, 20) || 'other',
          sanitizeTextSecrets(report.note, 1000),
          cleanText(report.app, 80),
          cleanText(report.ua, 300),
          cleanText(report.page, 300),
          cleanText(report.visitor, 80),
          cleanClientErrorId(report.operation_id),
          JSON.stringify(Array.isArray(report.trace) ? report.trace.slice(0, 30) : []),
          JSON.stringify(Object.assign({}, report.env && typeof report.env === 'object' && !Array.isArray(report.env) ? report.env as Record<string, unknown> : {}, report.mode ? { mode: cleanText(report.mode, 16) } : {}, report.session_id ? { sessionId: cleanText(report.session_id, 64) } : {})),
          cleanText(report.work_id, 80),
        );
        const row = sql.exec<{ id: number }>(`SELECT id FROM feedback_reports WHERE feedback_code = ?`, code).one();
        return String(row?.id || '');
      } catch {
        // feedback_code UNIQUE 冲突时重试生成
      }
    }
    return '';
  }

  private mapFeedbackRow(row: Record<string, unknown>, includeInternal: boolean): Record<string, unknown> {
    const base: Record<string, unknown> = {
      id: String(row.id ?? ''),
      ts: Number(row.ts || 0),
      feedbackCode: String(row.feedback_code || ''),
      status: String(row.status || 'new'),
      category: String(row.category || 'other'),
      publicReply: String(row.public_reply || ''),
      feedback_code: String(row.feedback_code || ''),
      public_reply: String(row.public_reply || ''),
    };
    if (!includeInternal) return base;
    return {
      ...base,
      note: String(row.note || ''),
      app: String(row.app || ''),
      ua: String(row.ua || ''),
      page: String(row.page || ''),
      visitor: String(row.visitor || ''),
      operation_id: String(row.operation_id || ''),
      operationId: String(row.operation_id || ''),
      trace_json: String(row.trace_json || '[]'),
      env_json: String(row.env_json || '{}'),
      admin_note: String(row.admin_note || ''),
      trace: parseJsonArray(row.trace_json),
      env: parseJsonObject(row.env_json),
      adminNote: String(row.admin_note || ''),
      workId: String(row.work_id || ''),
    };
  }

  private handleFeedbackList(url: URL, isExport: boolean): Response {
    const sql = this.ctx.storage.sql;
    const clauses: string[] = [];
    const params: unknown[] = [];
    const status = cleanText(url.searchParams.get('status'), 20);
    if (status && ['new', 'triaged', 'resolved', 'ignored'].includes(status)) { clauses.push('status = ?'); params.push(status); }
    const cursor = Math.max(0, Math.floor(Number(url.searchParams.get('cursor')) || 0));
    if (cursor > 0) { clauses.push('id < ?'); params.push(cursor); }
    const limit = isExport ? 1000 : Math.min(200, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 50) || 50));
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const rows = sql.exec<Record<string, SqlStorageValue>>(
      `SELECT * FROM feedback_reports ${where} ORDER BY id DESC LIMIT ?`,
      ...params, limit + (isExport ? 0 : 1),
    ).toArray();
    const hasMore = !isExport && rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const totalRow = sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM feedback_reports`).one();
    const newRow = sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM feedback_reports WHERE status = 'new'`).one();
    return json({
      generatedAt: Date.now(),
      items: sliced.map((row) => this.mapFeedbackRow(row, true)),
      nextCursor: hasMore && sliced.length ? String(sliced[sliced.length - 1].id) : '',
      hasMore,
      total: Number(totalRow?.cnt || 0),
      newCount: Number(newRow?.cnt || 0),
    });
  }

  private async handleFeedbackUpdate(request: Request): Promise<Response> {
    const body = await readObjectBody(request);
    if (!body) return badRequest('bad_json', '请求体不是合法的 JSON 对象');
    const id = Math.max(0, Math.floor(Number(body.id) || 0));
    if (!id) return badRequest('bad_id', '缺少有效的反馈 id');
    const sql = this.ctx.storage.sql;
    const existing = sql.exec(`SELECT id FROM feedback_reports WHERE id = ?`, id).toArray();
    if (!existing.length) return json({ ok: false, error: { code: 'not_found', message: '反馈不存在' } }, { status: 404 });
    const status = body.status !== undefined ? cleanText(body.status, 20) : '';
    if (body.status !== undefined && !['new', 'triaged', 'resolved', 'ignored'].includes(status)) {
      return badRequest('bad_status', 'status 只支持 new/triaged/resolved/ignored');
    }
    if (status) sql.exec(`UPDATE feedback_reports SET status = ? WHERE id = ?`, status, id);
    if (body.adminNote !== undefined) sql.exec(`UPDATE feedback_reports SET admin_note = ? WHERE id = ?`, cleanText(body.adminNote, 2000), id);
    if (body.publicReply !== undefined) sql.exec(`UPDATE feedback_reports SET public_reply = ? WHERE id = ?`, cleanText(body.publicReply, 2000), id);
    return json({ ok: true, id: String(id) });
  }

  private handleFeedbackPublic(url: URL): Response {
    const code = cleanText(url.searchParams.get('code'), 20).toUpperCase();
    if (!/^FB-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/.test(code)) return badRequest('bad_code', '反馈编号格式不正确');
    const row = this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT id, feedback_code, status, public_reply, ts FROM feedback_reports WHERE feedback_code = ?`, code,
    ).toArray()[0];
    if (!row) return json({ ok: false, error: { code: 'not_found', message: '未找到该反馈编号' } }, { status: 404 });
    return json({ ok: true, item: {
      feedbackCode: String(row.feedback_code || ''),
      status: String(row.status || 'new'),
      publicReply: String(row.public_reply || ''),
      ts: Number(row.ts || 0),
    } });
  }

  private handleOperation(url: URL): Response {
    const opId = cleanClientErrorId(url.searchParams.get('opId'));
    if (!opId) return badRequest('bad_op_id', '缺少有效的 operationId');
    const sql = this.ctx.storage.sql;
    const errors = sql.exec<Record<string, SqlStorageValue>>(
      `SELECT * FROM client_errors WHERE operation_id = ? ORDER BY ts ASC, id ASC LIMIT 200`, opId,
    ).toArray().map((row) => this.mapClientErrorRow(row));
    const recent = sql.exec<Record<string, SqlStorageValue>>(
      `SELECT id, ts, service, action, ok, ms, detail, op_id, outcome FROM recent WHERE op_id = ? ORDER BY ts ASC, id ASC LIMIT 200`, opId,
    ).toArray().map((row) => ({
      id: Number(row.id), ts: Number(row.ts), service: String(row.service || ''), action: String(row.action || ''),
      ok: Number(row.ok) === 1, ms: Number(row.ms), detail: String(row.detail || ''), opId: String(row.op_id || ''),
      outcome: deriveStatOutcome(row.outcome, Number(row.ok), row.detail),
    }));
    const feedback = sql.exec<Record<string, SqlStorageValue>>(
      `SELECT * FROM feedback_reports WHERE operation_id = ? ORDER BY ts ASC LIMIT 50`, opId,
    ).toArray().map((row) => this.mapFeedbackRow(row, true));
    const timeline = [
      ...recent.map((item) => ({ ts: item.ts, type: 'stat' as const, item })),
      ...errors.map((item) => ({ ts: Number(item.ts || 0), type: 'error' as const, item })),
      ...feedback.map((item) => ({ ts: Number(item.ts || 0), type: 'feedback' as const, item })),
    ].sort((a, b) => a.ts - b.ts);
    return json({ operationId: opId, errors, clientErrors: errors, recent, feedback, timeline });
  }

  private runAlertEvaluation(): AlertStateItem[] {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    const m10 = now - 10 * 60 * 1000;
    const m15 = now - 15 * 60 * 1000;
    const h1 = now - HOUR_MS;
    const badSigSum = sql.exec<{ s: number }>(
      `SELECT COALESCE(SUM(repeat_count), 0) AS s FROM client_errors WHERE ts >= ? AND biz_code = 'bad_signature'`, m10,
    ).one();
    const badSigV = sql.exec<{ c: number }>(
      `SELECT COUNT(DISTINCT CASE WHEN visitor != '' THEN visitor ELSE 'row:' || id END) AS c FROM client_errors WHERE ts >= ? AND biz_code = 'bad_signature'`, m10,
    ).one();
    const upstreamCnt = sql.exec<{ s: number }>(
      `SELECT COALESCE(SUM(cnt), 0) AS s FROM client_error_hourly WHERE bucket >= ? AND http_status IN (403, 567)`, Math.floor(m15 / HOUR_MS) * HOUR_MS,
    ).one();
    // upstream_reject 15 分钟精确计数用明细表 upstream_http 或 http_status 补充
    const upstreamDetail = sql.exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM client_errors WHERE ts >= ? AND (upstream_http IN (403, 567) OR http_status IN (403, 567))`, m15,
    ).one();
    const downloadRows = sql.exec<{ f: number; t: number }>(
      `SELECT
        COALESCE(SUM(CASE WHEN outcome = 'failed_unrecovered' THEN repeat_count ELSE 0 END), 0) AS f,
        COALESCE(SUM(repeat_count), 0) AS t
       FROM client_errors WHERE ts >= ? AND category = 'download_error' AND outcome != 'cancelled'`, h1,
    ).one();
    const crashV = sql.exec<{ c: number }>(
      `SELECT COUNT(DISTINCT CASE WHEN visitor != '' THEN visitor ELSE 'row:' || id END) AS c FROM client_errors WHERE ts >= ? AND (biz_code = 'suspected_interrupted' OR biz_code = 'suspected_crash')`, m15,
    ).one();

    const metrics: AlertMetricsInput = {
      badSigRepeatSum: Number(badSigSum?.s || 0),
      badSigVisitors: Number(badSigV?.c || 0),
      upstreamRejectCnt: Math.max(Number(upstreamCnt?.s || 0), Number(upstreamDetail?.c || 0)),
      downloadFailCnt: Number(downloadRows?.f || 0),
      downloadTotalCnt: Number(downloadRows?.t || 0),
      crashVisitors: Number(crashV?.c || 0),
    };
    const prev: Record<string, Partial<AlertStateItem>> = {};
    for (const row of sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM alert_state`).toArray()) {
      prev[String(row.rule_key)] = {
        status: String(row.status || 'resolved'),
        lastFiredAt: Number(row.last_fired_at || 0),
        resolvedAt: Number(row.resolved_at || 0),
        message: String(row.message || ''),
      };
    }
    const next = evaluateAlertRules(metrics, prev, now);
    this.ctx.storage.transactionSync(() => {
      for (const item of next) {
        sql.exec(
          `INSERT INTO alert_state (rule_key, status, value, last_fired_at, resolved_at, message, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(rule_key) DO UPDATE SET
             status = excluded.status, value = excluded.value, last_fired_at = excluded.last_fired_at,
             resolved_at = excluded.resolved_at, message = excluded.message, updated_at = excluded.updated_at`,
          item.ruleKey, item.status, item.value, item.lastFiredAt, item.resolvedAt, item.message, item.updatedAt,
        );
      }
    });
    return next;
  }

  private handleAlertsGet(): Response {
    const states = this.runAlertEvaluation();
    const newFeedback = this.ctx.storage.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM feedback_reports WHERE status = 'new'`).one();
    return json({
      activeAlerts: states.filter((s) => s.status === 'firing'),
      alerts: states,
      noise: this.readNoise(),
      feedbackNewCount: Number(newFeedback?.cnt || 0),
    });
  }

  private async handleAlertsEvaluate(request: Request): Promise<Response> {
    // 兼容空 body 或可选注入指标（仅内部管理员测试触发）
    try {
      const text = await request.text();
      if (text.trim()) {
        const body = JSON.parse(text) as Record<string, unknown>;
        if (body && body.metrics && typeof body.metrics === 'object') {
          // 只重置冷却，重新按真实数据评估
        }
      }
    } catch {
      // 忽略非 JSON body
    }
    const alerts = this.runAlertEvaluation();
    return json({ ok: true, alerts, activeAlerts: alerts.filter((s) => s.status === 'firing'), noise: this.readNoise() });
  }

  private handleSnapshot(url: URL): Response {
    const days = clampDays(url.searchParams.get('days'));
    const now = Date.now();
    const today = shanghaiDay(now);
    const start = shiftDay(today, -(days - 1));
    const sql = this.ctx.storage.sql;
    sql.exec(`DELETE FROM visitor_days WHERE day < ?`, shiftDay(today, -(VISITOR_KEEP_DAYS - 1)));

    const totalRow = sql
      .exec<{ requests: number; errors: number; downloads: number; bytes: number; client_rejected: number; cancelled: number }>(
        `SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(errors), 0) AS errors,
                COALESCE(SUM(downloads), 0) AS downloads, COALESCE(SUM(bytes), 0) AS bytes,
                COALESCE(SUM(client_rejected), 0) AS client_rejected, COALESCE(SUM(cancelled), 0) AS cancelled
           FROM daily WHERE day >= ? AND day <= ?`, start, today,
      ).one();
    const rows = sql
      .exec<DailyRowT>(`SELECT day, requests, errors, downloads, bytes, netease, bilibili, proxy, client_rejected, cancelled FROM daily WHERE day >= ? AND day <= ? ORDER BY day ASC`, start, today)
      .toArray();
    const byDay = new Map<string, DailyRowT>();
    for (const row of rows) byDay.set(String(row.day), row);
    const daily = [];
    for (let i = 0; i < days; i++) {
      const day = shiftDay(start, i);
      const row = byDay.get(day);
      daily.push({
        day, requests: Number(row?.requests ?? 0), errors: Number(row?.errors ?? 0), downloads: Number(row?.downloads ?? 0),
        bytes: Number(row?.bytes ?? 0), netease: Number(row?.netease ?? 0), bilibili: Number(row?.bilibili ?? 0), proxy: Number(row?.proxy ?? 0),
        clientRejected: Number(row?.client_rejected ?? 0), cancelled: Number(row?.cancelled ?? 0),
      });
    }
    const dauRow = sql.exec<{ visitors: number; visits: number; toolUsers: number }>(
      `SELECT COUNT(*) AS visitors, COALESCE(SUM(visits), 0) AS visits, COALESCE(SUM(CASE WHEN uses > 0 THEN 1 ELSE 0 END), 0) AS toolUsers FROM visitor_days WHERE day = ?`, today,
    ).one();
    const yesterdayRow = sql.exec<{ visitors: number }>(`SELECT COUNT(*) AS visitors FROM visitor_days WHERE day = ?`, shiftDay(today, -1)).one();
    const wauRow = sql.exec<{ visitors: number }>(`SELECT COUNT(DISTINCT visitor) AS visitors FROM visitor_days WHERE day >= ? AND day <= ?`, shiftDay(today, -(WAU_DAYS - 1)), today).one();
    const mauRow = sql.exec<{ visitors: number }>(`SELECT COUNT(DISTINCT visitor) AS visitors FROM visitor_days WHERE day >= ? AND day <= ?`, shiftDay(today, -(MAU_DAYS - 1)), today).one();
    const toolWauRow = sql.exec<{ visitors: number }>(`SELECT COUNT(DISTINCT visitor) AS visitors FROM visitor_days WHERE day >= ? AND day <= ? AND uses > 0`, shiftDay(today, -(WAU_DAYS - 1)), today).one();
    const visitorRows = sql.exec<{ day: string; visitors: number; visits: number; toolUsers: number }>(
      `SELECT day, COUNT(*) AS visitors, COALESCE(SUM(visits), 0) AS visits, COALESCE(SUM(CASE WHEN uses > 0 THEN 1 ELSE 0 END), 0) AS toolUsers FROM visitor_days WHERE day >= ? AND day <= ? GROUP BY day ORDER BY day ASC`, start, today,
    ).toArray();
    const visitorsByDay = new Map<string, { day: string; visitors: number; visits: number; toolUsers: number }>();
    for (const row of visitorRows) visitorsByDay.set(String(row.day), row);
    const visitorsDaily = [];
    for (let i = 0; i < days; i++) {
      const day = shiftDay(start, i);
      const row = visitorsByDay.get(day);
      visitorsDaily.push({ day, visitors: Number(row?.visitors ?? 0), visits: Number(row?.visits ?? 0), toolUsers: Number(row?.toolUsers ?? 0) });
    }
    const actions = sql.exec<{ service: string; action: string; count: number; errors: number; bytes: number; client_rejected: number; cancelled: number }>(
      `SELECT service, action, count, errors, bytes, client_rejected, cancelled FROM actions ORDER BY count DESC, service ASC, action ASC LIMIT ?`, ACTION_LIMIT,
    ).toArray().map((row) => ({ service: String(row.service), action: String(row.action), count: Number(row.count), errors: Number(row.errors), bytes: Number(row.bytes), clientRejected: Number(row.client_rejected ?? 0), cancelled: Number(row.cancelled ?? 0) }));
    const recent = sql.exec<{ ts: number; service: string; action: string; ok: number; ms: number; detail: string; outcome: string }>(
      `SELECT ts, service, action, ok, ms, detail, outcome FROM recent WHERE NOT (ok = 0 AND detail = 'service_disabled') ORDER BY ts DESC, id DESC LIMIT ?`, RECENT_LIMIT,
    ).toArray().map((row) => ({ ts: Number(row.ts), service: String(row.service), action: String(row.action), ok: Number(row.ok) === 1, ms: Number(row.ms), detail: String(row.detail ?? ''), outcome: deriveStatOutcome(row.outcome, Number(row.ok), row.detail) }));

    const states = this.runAlertEvaluation();
    const activeAlerts = states.filter((s) => s.status === 'firing');
    return json({
      days,
      generatedAt: now,
      today,
      totals: { requests: Number(totalRow?.requests ?? 0), errors: Number(totalRow?.errors ?? 0), downloads: Number(totalRow?.downloads ?? 0), bytes: Number(totalRow?.bytes ?? 0), clientRejected: Number(totalRow?.client_rejected ?? 0), cancelled: Number(totalRow?.cancelled ?? 0) },
      daily,
      visitors: { today, dau: Number(dauRow?.visitors ?? 0), dauYesterday: Number(yesterdayRow?.visitors ?? 0), wau: Number(wauRow?.visitors ?? 0), mau: Number(mauRow?.visitors ?? 0), visitsToday: Number(dauRow?.visits ?? 0), toolDau: Number(dauRow?.toolUsers ?? 0), toolWau: Number(toolWauRow?.visitors ?? 0), daily: visitorsDaily },
      actions,
      recent,
      activeAlerts,
      alerts: states,
      noise: this.readNoise(),
    });
  }

  private handleTasks(): Response {
    const rows = this.ctx.storage.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT id, ts, service, action, input, ok, ms, outcome, error_code, error_message, op_id FROM parse_tasks ORDER BY ts DESC, id DESC LIMIT ?`, TASK_LIMIT,
    ).toArray();
    const totalRow = this.ctx.storage.sql.exec<{ total: number }>(`SELECT COUNT(*) AS total FROM parse_tasks`).one();
    return json({
      generatedAt: Date.now(),
      limit: TASK_LIMIT,
      retained: Number(totalRow?.total ?? rows.length),
      tasks: rows.map((row) => ({
        id: Number(row.id), ts: Number(row.ts), service: String(row.service), action: String(row.action),
        input: String(row.input ?? ''), ok: Number(row.ok) === 1, ms: Number(row.ms), outcome: String(row.outcome ?? ''),
        errorCode: String(row.error_code ?? ''), errorMessage: String(row.error_message ?? ''), opId: String(row.op_id ?? ''),
      })),
    });
  }
}

type DailyRowT = { day: string; requests: number; errors: number; downloads: number; bytes: number; netease: number; bilibili: number; proxy: number; client_rejected: number; cancelled: number };

const rateWindowStore = new WeakMap<object, Map<string, number[]>>();
function getRateWindowMap(owner: object): Map<string, number[]> {
  let map = rateWindowStore.get(owner);
  if (!map) { map = new Map<string, number[]>(); rateWindowStore.set(owner, map); }
  return map;
}

async function readObjectBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
