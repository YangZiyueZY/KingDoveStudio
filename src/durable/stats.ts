import type { Env } from '../env';
import {
  CLIENT_ERROR_APP_MAX,
  CLIENT_ERROR_DEVICE_FIELDS,
  CLIENT_ERROR_KEEP,
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_SOURCE_MAX,
  CLIENT_ERROR_STACK_MAX,
  CLIENT_ERROR_UA_MAX,
  clampClientErrorInt,
  clampClientErrorLimit,
  cleanClientErrorDevice,
  cleanClientErrorPage,
  cleanClientErrorText,
  normalizeClientErrorKind,
  normalizeClientErrorMode,
} from '../lib/client-error';
import { json } from '../lib/http';

const TZ_OFFSET_MS = 8 * 3600 * 1000; // Asia/Shanghai（UTC+8，无夏令时）
const DAY_MS = 24 * 3600 * 1000;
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

type DailyRow = {
  day: string;
  requests: number;
  errors: number;
  downloads: number;
  bytes: number;
  netease: number;
  bilibili: number;
  proxy: number;
};

type TotalRow = {
  requests: number;
  errors: number;
  downloads: number;
  bytes: number;
};

type ActionRow = {
  service: string;
  action: string;
  count: number;
  errors: number;
  bytes: number;
};

type RecentRow = {
  ts: number;
  service: string;
  action: string;
  ok: number;
  ms: number;
  detail: string;
};

type TaskRow = {
  id: number;
  ts: number;
  service: string;
  action: string;
  input: string;
  ok: number;
  ms: number;
  outcome: string;
  error_code: string;
  error_message: string;
};

type VisitorAggRow = {
  visitors: number;
  visits: number;
  toolUsers: number;
};

type VisitorDayRow = {
  day: string;
  visitors: number;
  visits: number;
  toolUsers: number;
};

type ClientErrorRow = {
  id: number;
  ts: number;
  kind: string;
  message: string;
  source: string;
  line: number;
  col: number;
  stack: string;
  page: string;
  ua: string;
  device_json: string;
  visitor: string;
  app: string;
  mode: string;
};

const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS daily (
    day TEXT PRIMARY KEY,
    requests INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    downloads INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    netease INTEGER NOT NULL DEFAULT 0,
    bilibili INTEGER NOT NULL DEFAULT 0,
    proxy INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS actions (
    service TEXT NOT NULL,
    action TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (service, action)
  )`,
  `CREATE TABLE IF NOT EXISTS recent (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    service TEXT NOT NULL,
    action TEXT NOT NULL,
    ok INTEGER NOT NULL,
    ms INTEGER NOT NULL,
    detail TEXT NOT NULL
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
  // 匿名访客按「上海日 + 访客哈希」聚合；不保存原始访客 ID 与 IP。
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
  // 前端错误日志：最多保留最新 1000 条；device_json 为白名单设备字段的 JSON 字符串。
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
  // 累计上报计数（含已被淘汰的），清空错误日志时归零。
  `CREATE TABLE IF NOT EXISTS client_error_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    total INTEGER NOT NULL DEFAULT 0
  )`,
];

function cleanText(value: unknown, max: number): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function toCount(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.round(n), 1e15);
}

/** device_json 解析为 device 对象；解析失败或非对象给 {}（只保留白名单字段）。 */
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

/** 按 Asia/Shanghai（UTC+8）切日。 */
export function shanghaiDay(ts: number): string {
  return new Date(ts + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function dayStartUtc(day: string): number {
  const [year, month, date] = day.split('-').map((part) => Number.parseInt(part, 10));
  return Date.UTC(year || 1970, (month || 1) - 1, date || 1);
}

/** 在 YYYY-MM-DD 上加减天数（纯 UTC 日历运算，避免夏令时/时区影响）。 */
export function shiftDay(day: string, delta: number): string {
  return new Date(dayStartUtc(day) + delta * DAY_MS).toISOString().slice(0, 10);
}

export function clampDays(value: unknown): number {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return DEFAULT_DAYS;
  return Math.min(MAX_DAYS, Math.max(1, n));
}

export class Stats implements DurableObject {
  constructor(private ctx: DurableObjectState, private env: Env) {
    this.ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/inc') {
        if (request.method !== 'POST') return json({ ok: false, error: { code: 'method_not_allowed', message: '请求方法不允许' } }, { status: 405 });
        return await this.handleInc(request);
      }
      if (url.pathname === '/snapshot') {
        if (request.method !== 'GET') return json({ ok: false, error: { code: 'method_not_allowed', message: '请求方法不允许' } }, { status: 405 });
        return this.handleSnapshot(url);
      }
      if (url.pathname === '/tasks') {
        if (request.method !== 'GET') return json({ ok: false, error: { code: 'method_not_allowed', message: '请求方法不允许' } }, { status: 405 });
        return this.handleTasks();
      }
      if (url.pathname === '/visit') {
        if (request.method !== 'POST') return json({ ok: false, error: { code: 'method_not_allowed', message: '请求方法不允许' } }, { status: 405 });
        return await this.handleVisit(request);
      }
      if (url.pathname === '/client-error') {
        if (request.method !== 'POST') return json({ ok: false, error: { code: 'method_not_allowed', message: '请求方法不允许' } }, { status: 405 });
        return await this.handleClientError(request);
      }
      if (url.pathname === '/client-errors') {
        if (request.method === 'GET') return this.handleClientErrors(url);
        if (request.method === 'DELETE') return this.handleDeleteClientErrors();
        return json({ ok: false, error: { code: 'method_not_allowed', message: '请求方法不允许' } }, { status: 405 });
      }
      if (url.pathname === '/client-errors/export') {
        if (request.method !== 'GET') return json({ ok: false, error: { code: 'method_not_allowed', message: '请求方法不允许' } }, { status: 405 });
        return this.handleExportClientErrors();
      }
      return json({ ok: false, error: { code: 'not_found', message: '未知的统计接口' } }, { status: 404 });
    } catch (error) {
      return json(
        { ok: false, error: { code: 'stats_error', message: error instanceof Error ? error.message : '统计处理失败' } },
        { status: 500 },
      );
    }
  }

  private async handleInc(request: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad body');
      body = parsed as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: { code: 'bad_json', message: '请求体不是合法的 JSON 对象' } }, { status: 400 });
    }
    const service = cleanText(body.service, 40) || 'unknown';
    const action = cleanText(body.action, 60) || 'unknown';
    const okFlag = body.ok === false || body.ok === 0 || body.ok === 'false' ? 0 : 1;
    const ms = toCount(body.ms);
    const bytes = toCount(body.bytes);
    const detail = cleanText(body.detail, 200);
    const rawTask = body.task && typeof body.task === 'object' && !Array.isArray(body.task)
      ? body.task as Record<string, unknown>
      : null;
    const taskInput = rawTask ? cleanText(rawTask.input, 2000) : '';
    const taskOutcome = rawTask ? cleanText(rawTask.outcome, 300) : '';
    const taskErrorCode = rawTask ? cleanText(rawTask.errorCode, 80) : '';
    const taskErrorMessage = rawTask ? cleanText(rawTask.errorMessage, 300) : '';
    const ts = Date.now();
    const day = shanghaiDay(ts);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO daily (day, requests, errors, downloads, bytes, netease, bilibili, proxy)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET
           requests = requests + 1,
           errors = errors + excluded.errors,
           downloads = downloads + excluded.downloads,
           bytes = bytes + excluded.bytes,
           netease = netease + excluded.netease,
           bilibili = bilibili + excluded.bilibili,
           proxy = proxy + excluded.proxy`,
        day,
        okFlag ? 0 : 1,
        action === 'download' || action === 'redirect' ? 1 : 0,
        bytes,
        service === 'netease' ? 1 : 0,
        service === 'bilibili' ? 1 : 0,
        service === 'proxy' ? 1 : 0,
      );
      sql.exec(
        `INSERT INTO actions (service, action, count, errors, bytes)
         VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(service, action) DO UPDATE SET
           count = count + 1,
           errors = errors + excluded.errors,
           bytes = bytes + excluded.bytes`,
        service,
        action,
        okFlag ? 0 : 1,
        bytes,
      );
      sql.exec(
        `INSERT INTO recent (ts, service, action, ok, ms, detail) VALUES (?, ?, ?, ?, ?, ?)`,
        ts,
        service,
        action,
        okFlag,
        ms,
        detail,
      );
      sql.exec(
        `DELETE FROM recent WHERE id NOT IN (SELECT id FROM recent ORDER BY id DESC LIMIT ?)`,
        RECENT_KEEP,
      );
      if (rawTask) {
        sql.exec(
          `INSERT INTO parse_tasks (ts, service, action, input, ok, ms, outcome, error_code, error_message)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ts,
          service,
          action,
          taskInput,
          okFlag,
          ms,
          taskOutcome,
          taskErrorCode,
          taskErrorMessage,
        );
        sql.exec(
          `DELETE FROM parse_tasks WHERE id NOT IN (SELECT id FROM parse_tasks ORDER BY id DESC LIMIT ?)`,
          TASK_KEEP,
        );
      }
    });
    return json({ ok: true });
  }

  /**
   * 记录一次匿名访客事件：open（打开页面）或 use（成功调用业务接口）。
   * body { visitor: 16–64 位十六进制访客哈希, event: 'open' | 'use', ts?: number }。
   * 同一访客在同一天只保留一行，累加 visits / uses 并更新 last_ts。
   */
  private async handleVisit(request: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad body');
      body = parsed as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: { code: 'bad_json', message: '请求体不是合法的 JSON 对象' } }, { status: 400 });
    }
    const visitor = String(body.visitor ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{16,64}$/.test(visitor)) {
      return json({ ok: false, error: { code: 'bad_visitor', message: 'visitor 必须为 16–64 位十六进制字符串' } }, { status: 400 });
    }
    const event = body.event === 'open' ? 'open' : body.event === 'use' ? 'use' : '';
    if (!event) {
      return json({ ok: false, error: { code: 'bad_event', message: 'event 只支持 open 或 use' } }, { status: 400 });
    }
    const now = Date.now();
    let ts = now;
    if (body.ts !== undefined && body.ts !== null) {
      const raw = Number(body.ts);
      if (!Number.isFinite(raw) || raw <= 0) {
        return json({ ok: false, error: { code: 'bad_ts', message: 'ts 必须为毫秒时间戳' } }, { status: 400 });
      }
      // 不接受未来时间，避免伪造「未来某天」的活跃数据。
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
             visits = visits + 1,
             first_ts = MIN(first_ts, excluded.first_ts),
             last_ts = MAX(last_ts, excluded.last_ts)`,
          day,
          visitor,
          ts,
          ts,
        );
      } else {
        sql.exec(
          `INSERT INTO visitor_days (day, visitor, visits, uses, first_ts, last_ts)
           VALUES (?, ?, 0, 1, ?, ?)
           ON CONFLICT(day, visitor) DO UPDATE SET
             uses = uses + 1,
             first_ts = MIN(first_ts, excluded.first_ts),
             last_ts = MAX(last_ts, excluded.last_ts)`,
          day,
          visitor,
          ts,
          ts,
        );
      }
    });
    return json({ ok: true, day });
  }

  /**
   * 记录一条前端错误日志（内部接口；公开路由已清洗，这里再兜底校验/截断）。
   * body 同 POST /api/client-error；ts 取服务端时间；只保留最新 1000 条。
   */
  private async handleClientError(request: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad body');
      body = parsed as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: { code: 'bad_json', message: '请求体不是合法的 JSON 对象' } }, { status: 400 });
    }
    const message = cleanClientErrorText(body.message, CLIENT_ERROR_MESSAGE_MAX);
    if (!message) {
      return json({ ok: false, error: { code: 'bad_message', message: 'message 不能为空' } }, { status: 400 });
    }
    const kind = normalizeClientErrorKind(body.kind) || 'manual';
    const visitorRaw = cleanClientErrorText(body.visitor, 64).toLowerCase();
    const visitor = /^[0-9a-f]{16,64}$/.test(visitorRaw) ? visitorRaw : '';
    const deviceJson = JSON.stringify(cleanClientErrorDevice(body.device));
    const ts = Date.now();
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        `INSERT INTO client_errors (ts, kind, message, source, line, col, stack, page, ua, device_json, visitor, app, mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ts,
        kind,
        message,
        cleanClientErrorText(body.source, CLIENT_ERROR_SOURCE_MAX),
        clampClientErrorInt(body.line),
        clampClientErrorInt(body.col),
        cleanClientErrorText(body.stack, CLIENT_ERROR_STACK_MAX, true),
        cleanClientErrorPage(body.page),
        cleanClientErrorText(body.ua, CLIENT_ERROR_UA_MAX),
        deviceJson,
        visitor,
        cleanClientErrorText(body.app, CLIENT_ERROR_APP_MAX),
        normalizeClientErrorMode(body.mode),
      );
      sql.exec(
        `INSERT INTO client_error_meta (id, total) VALUES (1, 1)
         ON CONFLICT(id) DO UPDATE SET total = total + 1`,
      );
      sql.exec(
        `DELETE FROM client_errors WHERE id NOT IN (SELECT id FROM client_errors ORDER BY id DESC LIMIT ?)`,
        CLIENT_ERROR_KEEP,
      );
    });
    return json({ ok: true });
  }

  /**
   * 读取最近的前端错误日志：limit 默认 100、夹取 1..300；
   * total = 累计上报条数（含已淘汰；清空后归零），retained = 当前保留条数（≤1000）。
   */
  private handleClientErrors(url: URL): Response {
    const limit = clampClientErrorLimit(url.searchParams.get('limit'));
    return this.readClientErrors(limit);
  }

  /** 导出全部当前保留的前端错误日志（最多 CLIENT_ERROR_KEEP 条，默认 1000）。 */
  private handleExportClientErrors(): Response {
    return this.readClientErrors(CLIENT_ERROR_KEEP);
  }

  private readClientErrors(limit: number): Response {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<ClientErrorRow>(
        `SELECT id, ts, kind, message, source, line, col, stack, page, ua, device_json, visitor, app, mode
           FROM client_errors ORDER BY ts DESC, id DESC LIMIT ?`,
        limit,
      )
      .toArray();
    const retainedRow = sql.exec<{ retained: number }>(`SELECT COUNT(*) AS retained FROM client_errors`).one();
    // client_error_meta 在清空后会没有行（或从未上报过）：不能用 .one()（空结果会抛错），改为取首行或 0。
    const totalRow = sql.exec<{ total: number }>(`SELECT total FROM client_error_meta WHERE id = 1`).toArray()[0];
    const retained = Number(retainedRow?.retained ?? rows.length);
    const total = Math.max(Number(totalRow?.total ?? 0), retained);
    return json({
      generatedAt: Date.now(),
      limit,
      total,
      retained,
      errors: rows.map((row) => ({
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
      })),
    });
  }

  /** 清空前端错误日志并重置累计计数，返回清空条数。 */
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

  private handleSnapshot(url: URL): Response {
    const days = clampDays(url.searchParams.get('days'));
    const now = Date.now();
    const today = shanghaiDay(now);
    const start = shiftDay(today, -(days - 1));
    const sql = this.ctx.storage.sql;

    // 访客明细只保留最近 90 天（含今天）：在读取快照时顺手清理，避免每次 /visit 都全表删除。
    sql.exec(`DELETE FROM visitor_days WHERE day < ?`, shiftDay(today, -(VISITOR_KEEP_DAYS - 1)));

    // totals 与 daily 同口径：仅统计 [start, today] 区间（前端「近 N 天」看板直接展示）。
    const totalRow = sql
      .exec<TotalRow>(
        `SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(errors), 0) AS errors,
                COALESCE(SUM(downloads), 0) AS downloads, COALESCE(SUM(bytes), 0) AS bytes
           FROM daily WHERE day >= ? AND day <= ?`,
        start,
        today,
      )
      .one();

    const rows = sql
      .exec<DailyRow>(
        `SELECT day, requests, errors, downloads, bytes, netease, bilibili, proxy
           FROM daily WHERE day >= ? AND day <= ? ORDER BY day ASC`,
        start,
        today,
      )
      .toArray();
    const byDay = new Map<string, DailyRow>();
    for (const row of rows) byDay.set(String(row.day), row);
    const daily = [] as {
      day: string;
      requests: number;
      errors: number;
      downloads: number;
      bytes: number;
      netease: number;
      bilibili: number;
      proxy: number;
    }[];
    for (let i = 0; i < days; i++) {
      const day = shiftDay(start, i);
      const row = byDay.get(day);
      daily.push({
        day,
        requests: Number(row?.requests ?? 0),
        errors: Number(row?.errors ?? 0),
        downloads: Number(row?.downloads ?? 0),
        bytes: Number(row?.bytes ?? 0),
        netease: Number(row?.netease ?? 0),
        bilibili: Number(row?.bilibili ?? 0),
        proxy: Number(row?.proxy ?? 0),
      });
    }

    // 访客活跃（DAU/WAU/MAU）：按 visitor 去重；tool 用户 = 当天 uses > 0 的访客。
    const dauRow = sql
      .exec<VisitorAggRow>(
        `SELECT COUNT(*) AS visitors,
                COALESCE(SUM(visits), 0) AS visits,
                COALESCE(SUM(CASE WHEN uses > 0 THEN 1 ELSE 0 END), 0) AS toolUsers
           FROM visitor_days WHERE day = ?`,
        today,
      )
      .one();
    const yesterdayRow = sql
      .exec<{ visitors: number }>(`SELECT COUNT(*) AS visitors FROM visitor_days WHERE day = ?`, shiftDay(today, -1))
      .one();
    const wauRow = sql
      .exec<{ visitors: number }>(
        `SELECT COUNT(DISTINCT visitor) AS visitors FROM visitor_days WHERE day >= ? AND day <= ?`,
        shiftDay(today, -(WAU_DAYS - 1)),
        today,
      )
      .one();
    const mauRow = sql
      .exec<{ visitors: number }>(
        `SELECT COUNT(DISTINCT visitor) AS visitors FROM visitor_days WHERE day >= ? AND day <= ?`,
        shiftDay(today, -(MAU_DAYS - 1)),
        today,
      )
      .one();
    const toolWauRow = sql
      .exec<{ visitors: number }>(
        `SELECT COUNT(DISTINCT visitor) AS visitors FROM visitor_days
          WHERE day >= ? AND day <= ? AND uses > 0`,
        shiftDay(today, -(WAU_DAYS - 1)),
        today,
      )
      .one();
    const visitorRows = sql
      .exec<VisitorDayRow>(
        `SELECT day, COUNT(*) AS visitors,
                COALESCE(SUM(visits), 0) AS visits,
                COALESCE(SUM(CASE WHEN uses > 0 THEN 1 ELSE 0 END), 0) AS toolUsers
           FROM visitor_days WHERE day >= ? AND day <= ?
           GROUP BY day ORDER BY day ASC`,
        start,
        today,
      )
      .toArray();
    const visitorsByDay = new Map<string, VisitorDayRow>();
    for (const row of visitorRows) visitorsByDay.set(String(row.day), row);
    const visitorsDaily = [] as { day: string; visitors: number; visits: number; toolUsers: number }[];
    for (let i = 0; i < days; i++) {
      const day = shiftDay(start, i);
      const row = visitorsByDay.get(day);
      visitorsDaily.push({
        day,
        visitors: Number(row?.visitors ?? 0),
        visits: Number(row?.visits ?? 0),
        toolUsers: Number(row?.toolUsers ?? 0),
      });
    }

    const actions = sql
      .exec<ActionRow>(
        `SELECT service, action, count, errors, bytes FROM actions
          ORDER BY count DESC, service ASC, action ASC LIMIT ?`,
        ACTION_LIMIT,
      )
      .toArray()
      .map((row) => ({
        service: String(row.service),
        action: String(row.action),
        count: Number(row.count),
        errors: Number(row.errors),
        bytes: Number(row.bytes),
      }));

    const recent = sql
      .exec<RecentRow>(
        `SELECT ts, service, action, ok, ms, detail FROM recent
          WHERE NOT (ok = 0 AND detail = 'service_disabled')
          ORDER BY ts DESC, id DESC LIMIT ?`,
        RECENT_LIMIT,
      )
      .toArray()
      .map((row) => ({
        ts: Number(row.ts),
        service: String(row.service),
        action: String(row.action),
        ok: Number(row.ok) === 1,
        ms: Number(row.ms),
        detail: String(row.detail ?? ''),
      }));

    return json({
      days,
      generatedAt: now,
      today,
      totals: {
        requests: Number(totalRow?.requests ?? 0),
        errors: Number(totalRow?.errors ?? 0),
        downloads: Number(totalRow?.downloads ?? 0),
        bytes: Number(totalRow?.bytes ?? 0),
      },
      daily,
      visitors: {
        today,
        dau: Number(dauRow?.visitors ?? 0),
        dauYesterday: Number(yesterdayRow?.visitors ?? 0),
        wau: Number(wauRow?.visitors ?? 0),
        mau: Number(mauRow?.visitors ?? 0),
        visitsToday: Number(dauRow?.visits ?? 0),
        toolDau: Number(dauRow?.toolUsers ?? 0),
        toolWau: Number(toolWauRow?.visitors ?? 0),
        daily: visitorsDaily,
      },
      actions,
      recent,
    });
  }

  private handleTasks(): Response {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<TaskRow>(
        `SELECT id, ts, service, action, input, ok, ms, outcome, error_code, error_message
           FROM parse_tasks ORDER BY ts DESC, id DESC LIMIT ?`,
        TASK_LIMIT,
      )
      .toArray();
    const totalRow = sql.exec<{ total: number }>(`SELECT COUNT(*) AS total FROM parse_tasks`).one();
    return json({
      generatedAt: Date.now(),
      limit: TASK_LIMIT,
      retained: Number(totalRow?.total ?? rows.length),
      tasks: rows.map((row) => ({
        id: Number(row.id),
        ts: Number(row.ts),
        service: String(row.service),
        action: String(row.action),
        input: String(row.input ?? ''),
        ok: Number(row.ok) === 1,
        ms: Number(row.ms),
        outcome: String(row.outcome ?? ''),
        errorCode: String(row.error_code ?? ''),
        errorMessage: String(row.error_message ?? ''),
      })),
    });
  }
}
