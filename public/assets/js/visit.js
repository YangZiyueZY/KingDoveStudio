// 匿名访客埋点：为每台浏览器生成一个随机访客 ID，页面打开与功能使用时上报 /api/visit。
// 仅用于估算 DAU / WAU / MAU，不写 Cookie、不采集可识别信息；任何失败都静默忽略，不影响页面。
// 注意：本模块不得 import common.js（common.js 反向依赖本模块），避免循环依赖。

const VID_KEY = 'kd_vid';
const USE_KEY = 'kd_use_sent';
// 后端只接受 UUID 或 32 位 hex 访客 ID。
const VISITOR_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i;
const VISIT_PATH = '/api/visit';

let memoryId = '';
let memoryUseSent = false;
let openTracked = false;
const stores = { local: undefined, session: undefined };

// localStorage 不可用（隐私模式、被禁用、配额满）时退回 sessionStorage / 内存。
function storageOf(kind) {
  const key = kind === 'session' ? 'session' : 'local';
  if (stores[key] !== undefined) return stores[key];
  let store = null;
  try {
    const candidate = kind === 'session'
      ? (typeof sessionStorage !== 'undefined' ? sessionStorage : null)
      : (typeof localStorage !== 'undefined' ? localStorage : null);
    if (candidate) {
      const probe = 'kd_probe_' + key;
      candidate.setItem(probe, '1');
      candidate.removeItem(probe);
      store = candidate;
    }
  } catch (error) {
    store = null;
  }
  stores[key] = store;
  return store;
}

function isAutomated() {
  try {
    return !!(typeof navigator !== 'undefined' && navigator && navigator.webdriver === true);
  } catch (error) {
    return false;
  }
}

// crypto.randomUUID 优先；不可用或抛错时用 crypto.getRandomValues 生成 32 位 hex。
function newVisitorId() {
  let api = null;
  try {
    api = typeof crypto !== 'undefined' ? crypto : null;
  } catch (error) {
    api = null;
  }
  if (api && typeof api.randomUUID === 'function') {
    try {
      const uuid = String(api.randomUUID()).toLowerCase();
      if (VISITOR_RE.test(uuid)) return uuid;
    } catch (error) {
      /* 回退到 getRandomValues */
    }
  }
  if (api && typeof api.getRandomValues === 'function') {
    try {
      const bytes = new Uint8Array(16);
      api.getRandomValues(bytes);
      let hex = '';
      for (let i = 0; i < bytes.length; i += 1) {
        hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
      }
      if (VISITOR_RE.test(hex)) return hex;
    } catch (error) {
      /* 回退到 Math.random */
    }
  }
  let fallback = '';
  for (let i = 0; i < 32; i += 1) fallback += Math.floor(Math.random() * 16).toString(16);
  return fallback;
}

// 读取或生成访客 ID；永远不抛错。localStorage 不可用时依次退回 sessionStorage、内存。
export function getVisitorId() {
  try {
    if (memoryId) return memoryId;
    const local = storageOf('local');
    const session = storageOf('session');
    let id = '';
    if (local) {
      try {
        id = String(local.getItem(VID_KEY) || '');
      } catch (error) {
        id = '';
      }
    }
    if (!VISITOR_RE.test(id) && session) {
      try {
        const stored = String(session.getItem(VID_KEY) || '');
        if (VISITOR_RE.test(stored)) id = stored;
      } catch (error) {
        /* 忽略 */
      }
    }
    if (!VISITOR_RE.test(id)) id = newVisitorId();
    memoryId = id;
    try {
      if (local) local.setItem(VID_KEY, id);
      else if (session) session.setItem(VID_KEY, id);
    } catch (error) {
      /* 存储失败时本次页面会话仍用内存里的同一个 ID */
    }
    return id;
  } catch (error) {
    if (!memoryId) memoryId = newVisitorId();
    return memoryId;
  }
}

function sendVisit(event) {
  try {
    const id = getVisitorId();
    if (!id) return;
    const body = JSON.stringify({ id: id, event: event });
    let sent = false;
    if (typeof fetch === 'function') {
      try {
        const task = fetch(VISIT_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: body,
          credentials: 'same-origin',
          keepalive: true
        });
        if (task && typeof task.catch === 'function') task.catch(function () { /* 静默忽略 */ });
        sent = true;
      } catch (error) {
        sent = false;
      }
    }
    if (!sent && typeof navigator !== 'undefined' && navigator && typeof navigator.sendBeacon === 'function') {
      try {
        navigator.sendBeacon(VISIT_PATH, new Blob([body], { type: 'application/json' }));
      } catch (error) {
        /* 静默忽略 */
      }
    }
  } catch (error) {
    /* 埋点失败不影响页面 */
  }
}

// 同一浏览器标签会话内只允许一次 use 上报；返回 true 表示本次成功占用名额。
function claimUseSlot() {
  const session = storageOf('session');
  if (session) {
    try {
      if (session.getItem(USE_KEY) === '1') return false;
      session.setItem(USE_KEY, '1');
      return true;
    } catch (error) {
      /* 回退到内存标记 */
    }
  }
  if (memoryUseSent) return false;
  memoryUseSent = true;
  return true;
}

// 页面打开：每个页面加载上报一次。自动化环境（webdriver）跳过。
export function initVisitTracking() {
  try {
    if (openTracked) return;
    if (isAutomated()) return;
    openTracked = true;
    sendVisit('open');
  } catch (error) {
    /* 静默忽略 */
  }
}

// 功能使用：同一会话只上报一次 event:use；调用方无需 try/catch，本函数不抛错。
export function markUse() {
  try {
    if (isAutomated()) return;
    if (!claimUseSlot()) return;
    sendVisit('use');
  } catch (error) {
    /* 静默忽略 */
  }
}
