// 下载与业务链路可观测性模块：操作轨迹（operationId/traceId/sessionId）、阶段面包屑环形缓冲与疑似中断检测。
// ES2017 模块（兼容旧内核打包检查：不使用 ?. / ?? / 对象展开 / for await）。
// 隐私约束：轨迹与 context 只保留阶段名、状态码、业务码、目标域名和字节数；绝不保存完整 URL、query 或 Cookie。

const SESSION_KEY = 'bs_obs_session';
const RING_KEY = 'bs_obs_ring';
const ACTIVE_KEY = 'bs_obs_active';
const RING_MAX = 30;
const INTERRUPTED_MAX_AGE_MS = 24 * 3600 * 1000;

let initialized = false;
let memorySessionId = '';
let ring = [];
let ringTimer = null;
let activeRecord = null;

function nowMs() { return Date.now(); }
function randomHex(len) {
  try {
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      const arr = new Uint8Array(Math.ceil(len / 2));
      window.crypto.getRandomValues(arr);
      return Array.prototype.map.call(arr, (b) => ('0' + b.toString(16)).slice(-2)).join('').slice(0, len);
    }
  } catch (e) { /* 忽略 */ }
  let out = '';
  while (out.length < len) out += Math.random().toString(16).slice(2);
  return out.slice(0, len);
}
function makeId(prefix) {
  try {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID().replace(/-/g, '').slice(0, 32);
  } catch (e) { /* 忽略 */ }
  return (prefix || 'bs') + randomHex(24).slice(0, 24);
}
function ssGet(key) {
  try { return window.sessionStorage ? window.sessionStorage.getItem(key) : null; } catch (e) { return null; }
}
function ssSet(key, value) {
  try { if (window.sessionStorage) window.sessionStorage.setItem(key, value); } catch (e) { /* 隐私模式静默 */ }
}
function getSessionId() {
  if (!memorySessionId) {
    const saved = ssGet(SESSION_KEY);
    memorySessionId = saved && /^[A-Za-z0-9_-]{8,64}$/.test(saved) ? saved : makeId('s');
    ssSet(SESSION_KEY, memorySessionId);
  }
  return memorySessionId;
}

// 把文本中所有 http(s) URL 的 ?query 和 #hash 去掉，并抹掉常见签名/Cookie 键值。
export function redactUrlString(urlOrText) {
  let text = urlOrText === null || urlOrText === undefined ? '' : String(urlOrText);
  text = text.replace(/https?:\/\/[^\s"'<>\\)]+/gi, (url) => url.split('?')[0].split('#')[0]);
  text = text.replace(/\b(sig|signature|token|access_token|auth|authorization|session|sessdata|music_u|cookie|key|w_rid)\s*=\s*[^\s;&,]+/gi, '$1=[redacted]');
  return text;
}
function cleanStr(value, max) {
  return redactUrlString(value == null ? '' : value).slice(0, max || 200);
}
function field(obj, camel, snake, fallback) {
  if (!obj) return fallback;
  if (obj[camel] !== undefined && obj[camel] !== null) return obj[camel];
  if (obj[snake] !== undefined && obj[snake] !== null) return obj[snake];
  return fallback;
}
// 从 URL 或对象里安全提取 hostname 与签名剩余有效期（绝不保留完整 URL）。
function extractUrlFacts(input) {
  const out = {};
  if (!input) return out;
  let raw = '';
  if (typeof input === 'string') raw = input;
  else if (input && typeof input === 'object') raw = String(input.proxyUrl || input.url || input.href || input.directUrl || '');
  if (raw && /^(?:https?:)?\/\//i.test(raw)) {
    try {
      const u = new URL(raw, window.location ? window.location.href : 'https://localhost/');
      out.targetHost = u.hostname.toLowerCase();
      const expRaw = u.searchParams.get('exp') || u.searchParams.get('expires') || u.searchParams.get('expire') || '';
      const expNum = Number(expRaw);
      if (expNum > 1000000000) {
        const expMs = expNum < 1e12 ? expNum * 1000 : expNum;
        out.expRemainingSec = Math.round((expMs - nowMs()) / 1000);
      }
    } catch (e) { /* 忽略非法 URL */ }
  }
  if (input && typeof input === 'object') {
    if (!out.targetHost && (input.targetHost || input.target_host)) out.targetHost = cleanStr(input.targetHost || input.target_host, 120);
    if (input.expRemainingSec !== undefined && input.expRemainingSec !== null) out.expRemainingSec = Number(input.expRemainingSec);
  }
  return out;
}
function pickNum(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

function scheduleRingSave() {
  if (ringTimer) clearTimeout(ringTimer);
  ringTimer = setTimeout(() => {
    ringTimer = null;
    try { ssSet(RING_KEY, JSON.stringify(ring.slice(-RING_MAX))); } catch (e) { /* 忽略 */ }
  }, 400);
}
function pushBreadcrumb(entry) {
  const item = {
    stage: cleanStr(entry.stage || 'unknown', 40),
    outcome: cleanStr(entry.outcome || 'info', 32),
    ms: pickNum(entry.ms),
    httpStatus: pickNum(entry.httpStatus !== undefined ? entry.httpStatus : entry.http_status),
    bizCode: entry.bizCode !== undefined && entry.bizCode !== null ? cleanStr(entry.bizCode, 40) : (entry.biz_code !== undefined ? cleanStr(entry.biz_code, 40) : undefined),
    targetHost: entry.targetHost ? cleanStr(entry.targetHost, 120) : undefined,
    ts: entry.ts || nowMs(),
    channel: entry.channel ? cleanStr(entry.channel, 24) : undefined,
  };
  if (entry.operationId) item.operationId = cleanStr(entry.operationId, 64);
  if (entry.message) item.message = cleanStr(entry.message, 180);
  ring.push(item);
  if (ring.length > RING_MAX) ring = ring.slice(ring.length - RING_MAX);
  scheduleRingSave();
  return item;
}
export function getBreadcrumbs() { return ring.slice(); }

export function getActiveOperationId() {
  try {
    if (activeRecord && activeRecord.operationId && /^[a-zA-Z0-9_-]{1,64}$/.test(String(activeRecord.operationId))) return String(activeRecord.operationId);
  } catch (e) { /* 忽略 */ }
  return '';
}

function persistActive(extra) {
  if (!activeRecord) return;
  Object.assign(activeRecord, extra || {});
  try { ssSet(ACTIVE_KEY, JSON.stringify(activeRecord)); } catch (e) { /* 忽略 */ }
}
function clearActive() {
  activeRecord = null;
  try { if (window.sessionStorage) window.sessionStorage.removeItem(ACTIVE_KEY); } catch (e) { /* 忽略 */ }
}
function reportActiveIfInterrupted(prev) {
  if (!prev || typeof prev !== 'object') return;
  const outcome = String(prev.outcome || 'running');
  if (outcome === 'succeeded' || outcome === 'failed' || outcome === 'done' || outcome === 'cancelled' || prev.closed === true) return;
  const lastTs = Number(prev.ts) || 0;
  const now = nowMs();
  if (!lastTs || now - lastTs > INTERRUPTED_MAX_AGE_MS || lastTs > now + 60000) return;
  const lastPagehideTs = Number(prev.lastPagehideTs) || 0;
  // 若最后一次心跳后发生过正常 pagehide（用户主动关页/切后台离开），不报疑似崩溃中断。
  if (lastPagehideTs && lastPagehideTs >= lastTs - 1000) return;
  const stage = cleanStr(prev.stage || 'unknown', 40);
  const ctx = { previousSessionId: prev.sessionId || '', lastActiveTs: lastTs, secondsSince: Math.round((now - lastTs) / 1000) };
  if (prev.receivedBytes !== undefined) ctx.receivedBytes = Number(prev.receivedBytes) || 0;
  if (prev.expectedBytes !== undefined) ctx.expectedBytes = Number(prev.expectedBytes) || 0;
  if (prev.service) ctx.service = cleanStr(prev.service, 30);
  try {
    if (window.BSReport && typeof window.BSReport.sendEvent === 'function') {
      window.BSReport.sendEvent({
        category: 'download_error',
        severity: 'warn',
        outcome: 'failed_unrecovered',
        stage: stage,
        biz_code: 'suspected_interrupted',
        message: '上次下载任务在 ' + stage + ' 阶段中断（疑似页面崩溃/后台被杀或关闭）',
        dedup_key: 'interrupted-' + String(prev.sessionId || lastTs).slice(0, 20) + '-' + stage,
        operation_id: prev.operationId || undefined,
        trace_id: prev.traceId || undefined,
        session_id: getSessionId(),
        context: ctx,
      });
    }
  } catch (e) { /* 忽略 */ }
}

export function trackOperationStart(info) {
  const opts = info || {};
  activeRecord = {
    outcome: 'running',
    stage: cleanStr(opts.stage || 'start', 40),
    ts: nowMs(),
    startedTs: nowMs(),
    sessionId: getSessionId(),
    operationId: opts.operationId || opts.operation_id || '',
    traceId: opts.traceId || opts.trace_id || '',
    service: opts.service ? cleanStr(opts.service, 30) : '',
  };
  persistActive({});
  return activeRecord;
}
export function trackOperationHeartbeat(info) {
  const opts = info || {};
  if (!activeRecord) trackOperationStart(opts);
  const patch = { outcome: 'running', ts: nowMs() };
  if (opts.stage) patch.stage = cleanStr(opts.stage, 40);
  if (opts.receivedBytes !== undefined) patch.receivedBytes = Number(opts.receivedBytes) || 0;
  if (opts.expectedBytes !== undefined) patch.expectedBytes = Number(opts.expectedBytes) || 0;
  if (opts.operationId && !activeRecord.operationId) patch.operationId = opts.operationId;
  persistActive(patch);
  return activeRecord;
}
export function trackOperationDone(info) {
  const opts = info || {};
  if (opts.keepActive) {
    persistActive({ outcome: opts.outcome || 'failed', ts: nowMs(), closed: true });
  } else {
    clearActive();
  }
}

export function initObserver(options) {
  if (initialized) return { sessionId: getSessionId(), ring: getBreadcrumbs() };
  initialized = true;
  const opts = options || {};
  getSessionId();
  try {
    const savedRing = JSON.parse(ssGet(RING_KEY) || '[]');
    if (Array.isArray(savedRing)) ring = savedRing.slice(-RING_MAX);
  } catch (e) { ring = []; }
  let prevActive = null;
  try { prevActive = JSON.parse(ssGet(ACTIVE_KEY) || 'null'); } catch (e) { prevActive = null; }
  clearActive();
  reportActiveIfInterrupted(prevActive);
  try {
    window.addEventListener('pagehide', () => {
      if (activeRecord) persistActive({ lastPagehideTs: nowMs() });
    });
    window.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && activeRecord) persistActive({ ts: nowMs() });
    });
  } catch (e) { /* 忽略 */ }
  try {
    if (window.BSReport && typeof window.BSReport._registerTracker === 'function') {
      window.BSReport._registerTracker((payload) => {
        pushBreadcrumb({
          stage: payload.stage || 'error',
          outcome: 'reported',
          httpStatus: payload.http_status,
          bizCode: payload.biz_code,
          targetHost: payload.target_host,
          message: payload.message,
        });
      });
    }
  } catch (e) { /* 忽略 */ }
  if (opts.pageEnv && typeof opts.pageEnv === 'object') {
    // 预留页面环境标记位，供需要时透传
  }
  return { sessionId: getSessionId(), ring: getBreadcrumbs() };
}

export function createOperation(options) {
  if (!initialized) initObserver({});
  const opts = options || {};
  const service = cleanStr(opts.service || 'download', 30);
  const action = cleanStr(opts.action || 'download', 40);
  const workId = opts.workId !== undefined && opts.workId !== null ? cleanStr(opts.workId, 80) : '';
  const id = opts.operationId || opts.operation_id || makeId('op');
  const traceId = opts.traceId || opts.trace_id || makeId('tr');
  const sessionId = getSessionId();
  const startedAt = nowMs();
  let currentStage = cleanStr(opts.stage || 'created', 40);
  let finished = false;
  const reportedKeys = {};

  function buildBase(extra) {
    const e = extra && typeof extra === 'object' ? extra : {};
    const urlFacts = extractUrlFacts(e);
    const targetHost = urlFacts.targetHost || cleanStr(e.targetHost || e.target_host || '', 120);
    const httpStatus = pickNum(field(e, 'httpStatus', 'http_status', undefined));
    const upstreamHttp = pickNum(field(e, 'upstreamHttp', 'upstream_http', undefined));
    const bizRaw = field(e, 'bizCode', 'biz_code', undefined);
    const context = Object.assign({}, e.context && typeof e.context === 'object' ? e.context : {});
    // 只复制安全标量字段，剔除 URL/签名/cookie 字段
    const safeKeys = ['receivedBytes', 'expectedBytes', 'speedBps', 'concurrency', 'attempt', 'retried', 'fallbackUsed', 'saveMode', 'channel', 'bizCode', 'httpStatus', 'upstreamHttp', 'format', 'quality'];
    for (const k of safeKeys) {
      if (e[k] !== undefined && e[k] !== null) context[k] = typeof e[k] === 'number' ? e[k] : cleanStr(e[k], 60);
    }
    if (urlFacts.expRemainingSec !== undefined) context.expRemainingSec = urlFacts.expRemainingSec;
    return { e, targetHost, httpStatus, upstreamHttp, bizRaw, context };
  }
  function recordBreadcrumb(stage, outcome, extra) {
    const base = buildBase(extra);
    currentStage = cleanStr(stage || currentStage, 40);
    const item = pushBreadcrumb({
      stage: currentStage,
      outcome: outcome || 'info',
      ms: extra && extra.ms !== undefined ? extra.ms : nowMs() - startedAt,
      httpStatus: base.httpStatus,
      bizCode: base.bizRaw,
      targetHost: base.targetHost,
      channel: base.e.channel,
      message: base.e.message,
      operationId: id,
    });
    return item;
  }
  function markActive(stage, extra) {
    const base = buildBase(extra);
    if (!activeRecord || activeRecord.operationId !== id) {
      activeRecord = null;
      trackOperationStart({ stage: stage, operationId: id, traceId: traceId, service: service });
    }
    trackOperationHeartbeat({
      stage: stage,
      operationId: id,
      traceId: traceId,
      service: service,
      receivedBytes: base.e.receivedBytes,
      expectedBytes: base.e.expectedBytes,
    });
  }
  function emitFailure(severity, error, info, outcomeDefault) {
    const e = info && typeof info === 'object' ? info : {};
    const errMsg = typeof info === 'string' ? info : (error && error.message ? error.message : (error ? String(error) : (e.message || ''))) || '操作失败';
    const message = cleanStr(errMsg, 400);
    const base = buildBase(e);
    const stage = cleanStr(e.stage || currentStage || 'unknown', 40);
    const bizCode = base.bizRaw !== undefined ? base.bizRaw : field(error, 'code', 'biz_code', undefined);
    const httpStatus = base.httpStatus !== undefined ? base.httpStatus : (error && error.status ? Number(error.status) : undefined);
    const fpKey = [severity, stage, message, bizCode || '', httpStatus || '', base.targetHost || ''].join('|');
    const now = nowMs();
    if (reportedKeys[fpKey] && now - reportedKeys[fpKey] < 60000) {
      reportedKeys[fpKey] = now;
      recordBreadcrumb(stage, outcomeDefault || (severity === 'warn' ? 'warn' : 'failed'), Object.assign({}, e, { message: message }));
      return false;
    }
    reportedKeys[fpKey] = now;
    recordBreadcrumb(stage, outcomeDefault || (severity === 'warn' ? 'warn' : 'failed'), Object.assign({}, e, { message: message }));
    const context = base.context;
    if (e.expRemainingSec !== undefined) context.expRemainingSec = Number(e.expRemainingSec);
    const payload = {
      kind: e.kind || 'manual',
      category: e.category || (service === 'api' ? 'api_error' : 'download_error'),
      severity: severity,
      outcome: e.outcome || outcomeDefault || (severity === 'warn' ? 'triggered_unverified' : 'failed_unrecovered'),
      message: message,
      stack: error && error.stack ? cleanStr(error.stack, 1200) : '',
      stage: stage,
      service: cleanStr(e.service || service, 30),
      action: cleanStr(e.action || action, 40),
      saveMode: e.saveMode || e.save_mode,
      channel: e.channel,
      httpStatus: httpStatus,
      bizCode: bizCode,
      upstreamHttp: base.upstreamHttp,
      targetHost: base.targetHost || undefined,
      finalHost: e.finalHost ? cleanStr(e.finalHost, 120) : undefined,
      operationId: id,
      traceId: traceId,
      sessionId: sessionId,
      dedup_key: 'op-' + (window.BSReport && typeof window.BSReport.hash === 'function' ? window.BSReport.hash(service + stage + message) : Math.abs(hashLocal(service + stage + message)).toString(16)),
      context: context,
    };
    try {
      if (window.BSReport && typeof window.BSReport.sendEvent === 'function') window.BSReport.sendEvent(payload);
    } catch (err) { /* 上报失败不影响业务 */ }
    return payload;
  }
  const tracker = {
    id: id,
    traceId: traceId,
    sessionId: sessionId,
    get service() { return service; },
    get action() { return action; },
    get workId() { return workId; },
    get currentStage() { return currentStage; },
    span(stage, extra) {
      const spanStage = cleanStr(stage || 'span', 40);
      const spanStart = nowMs();
      recordBreadcrumb(spanStage, 'running', extra);
      if (extra && extra.active !== false) markActive(spanStage, extra);
      return {
        stage: spanStage,
        end(result) {
          const info = result && typeof result === 'object' ? result : {};
          recordBreadcrumb(spanStage, info.outcome || 'ok', Object.assign({}, extra || {}, info, { ms: nowMs() - spanStart }));
        },
        fail(err, failInfo) { return tracker.fail(err, Object.assign({}, extra || {}, failInfo || {}, { stage: spanStage, ms: nowMs() - spanStart })); },
      };
    },
    stage(stage, extra) {
      currentStage = cleanStr(stage || 'unknown', 40);
      recordBreadcrumb(currentStage, (extra && extra.outcome) || 'running', extra);
      markActive(currentStage, extra || {});
      return tracker;
    },
    breadcrumb(stage, outcome, extra) {
      if (stage) currentStage = cleanStr(stage, 40);
      return recordBreadcrumb(currentStage, outcome || 'info', extra);
    },
    succeed(info) {
      const infoObj = info && typeof info === 'object' ? info : {};
      finished = true;
      recordBreadcrumb(infoObj.stage || currentStage, 'succeeded', infoObj);
      trackOperationDone({});
      if (infoObj.report) {
        emitFailure('info', null, Object.assign({}, infoObj, { category: infoObj.category || 'telemetry' }), 'recovered');
      }
      return true;
    },
    fail(error, info) {
      if (finished && !(info && info.allowAfterDone)) return false;
      finished = true;
      const infoObj = info && typeof info === 'object' ? info : {};
      trackOperationDone({ keepActive: true, outcome: 'failed' });
      return emitFailure('error', error, infoObj, infoObj.outcome || 'failed_unrecovered');
    },
    warn(info, maybeInfo) {
      const isErr = info instanceof Error;
      const infoObj = maybeInfo || (info && typeof info === 'object' && !isErr ? info : {});
      return emitFailure('warn', isErr ? info : null, Object.assign({}, infoObj, { message: infoObj.message || (typeof info === 'string' ? info : (isErr ? info.message : '操作告警')) }), 'triggered_unverified');
    },
    getTrace() { return getBreadcrumbs(); },
  };
  return tracker;
}
function hashLocal(text) {
  let h = 2166136261;
  const s = String(text);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h | 0;
}
// 供同步用户手势路径（原生下载 a.click 前）同步获取 createOperation，避免动态 import 丢失手势。
try {
  if (typeof window !== 'undefined' && typeof window.__BS_CREATE_OPERATION__ !== 'function') {
    window.__BS_CREATE_OPERATION__ = createOperation;
  }
} catch (e) { /* 忽略 */ }
