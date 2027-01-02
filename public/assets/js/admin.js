// KingDove Studio 管理后台：登录与会话恢复、概览统计、账号管理、服务设置。
// 只用原生 ES module 与 endfield 套件（fx.js），不依赖任何外部库。
import { wireTheme, wireReadouts, wireDialogs, toast, closeDialog, flashDone } from '/assets/endfield/fx.js';
import { enhanceSelects } from './theme-select.js';

// 主脚本已开始执行：通知 boot.js 的启动探测，避免误报“页面主脚本未启动”。
try {
  window.__BS_BOOTED__ = true;
} catch (error) {
  /* 忽略 */
}

const NETEASE_LEVEL_LABEL = {
  standard: '标准音质 128k',
  exhigh: '极高音质 320k',
  lossless: '无损音质 FLAC',
  hires: 'Hi-Res 音质',
  jyeffect: '高清环绕声',
  sky: '沉浸环绕声',
  jymaster: '超清母带',
  dolby: '杜比全景声'
};
const BILI_QN_LABEL = {
  127: '8K 超高清',
  126: '杜比视界',
  125: 'HDR 真彩',
  120: '4K 超清',
  116: '1080P 60帧',
  112: '1080P 高码率',
  80: '1080P 高清',
  74: '720P 60帧',
  64: '720P 高清',
  32: '480P 清晰',
  16: '360P 流畅'
};
const SERVICE_LABEL = { netease: '网易云', bilibili: 'B 站', proxy: '代理' };
const ACCOUNT_LABEL = { netease: '网易云', bilibili: 'B 站' };
const ACCOUNT_SP = { netease: '网易云', bilibili: ' B 站' };
const ACTION_LABEL = { redirect: '直连跳转（已发出）' };
const DIALOG_IDS = ['qrDialog', 'renameDialog', 'confirmDialog', 'opTraceDialog'];
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function $(selector, root) {
  return (root || document).querySelector(selector);
}
function $$(selector, root) {
  return Array.prototype.slice.call((root || document).querySelectorAll(selector));
}
function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) { return ESC_MAP[ch]; });
}
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}
function actionLabel(action) {
  return ACTION_LABEL[action] || action || '—';
}
function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}
function toMs(ts) {
  let n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n < 1000000000000) n = n * 1000;
  return n;
}
function fmtTs(ts) {
  const ms = toMs(ts);
  if (!ms) return '—';
  const d = new Date(ms + 8 * 3600 * 1000);
  return d.getUTCFullYear() + '.' + pad2(d.getUTCMonth() + 1) + '.' + pad2(d.getUTCDate()) + ' ' +
    pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
}
function fmtDateTime(ts) {
  const text = fmtTs(ts);
  return text === '—' ? text : text.slice(0, 16);
}
function fmtDay(day) {
  return String(day == null ? '' : day).replace(/-/g, '.');
}
function fmtShortDay(day) {
  const parts = String(day == null ? '' : day).split('-');
  return parts.length === 3 ? parts[1] + '.' + parts[2] : String(day == null ? '' : day);
}
function fmtNum(value) {
  return num(value).toLocaleString('en-US');
}
function formatBytes(value) {
  let v = Math.max(0, num(value));
  if (v < 1024) return Math.round(v) + ' B';
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do {
    v = v / 1024;
    i += 1;
  } while (v >= 1024 && i < units.length - 1);
  const digits = v >= 100 ? 0 : (v >= 10 ? 1 : 2);
  return v.toFixed(digits) + ' ' + units[i];
}
function fmtMs(value) {
  const v = num(value);
  if (v < 0) return '—';
  if (v < 1000) return Math.round(v) + ' ms';
  return (v / 1000).toFixed(2) + ' s';
}
function rate(requests, errors) {
  const req = num(requests);
  const err = num(errors);
  if (req <= 0) return '—';
  return (Math.max(0, req - err) / req * 100).toFixed(1) + '%';
}

// 有效请求成功率：分母剔除主动取消与客户端拒绝（4xx），只衡量真实业务请求的成功率。
function effectiveSuccessRate(requests, errors, clientRejected, cancelled) {
  const req = num(requests);
  const excluded = num(clientRejected) + num(cancelled);
  const effective = req - excluded;
  if (effective <= 0) return '—';
  const err = num(errors);
  return (Math.max(0, effective - err) / effective * 100).toFixed(1) + '%';
}
function compactNum(value) {
  const v = num(value);
  function trim(n) {
    return String(Math.round(n * 10) / 10);
  }
  if (v >= 1000000000) return trim(v / 1000000000) + 'B';
  if (v >= 1000000) return trim(v / 1000000) + 'M';
  if (v >= 1000) return trim(v / 1000) + 'k';
  return trim(v);
}

function showNotice(el, text, flag) {
  if (!el) return;
  el.dataset.flag = flag || '注意';
  el.textContent = text;
  el.hidden = false;
}
function hideNotice(el) {
  if (!el) return;
  el.hidden = true;
  el.textContent = '';
}

class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const state = {
  authenticated: false,
  configured: true,
  view: 'overview',
  stats: null,
  statsDays: 14,
  statsLoading: false,
  statsError: '',
  accounts: null,
  accountsLoading: false,
  accountsError: '',
  settings: null,
  settingsLoading: false,
  settingsError: '',
  clientErrors: null,
  clientErrorsLoading: false,
  clientErrorsError: '',
  clientErrorsNotice: '',
  errKind: 'all',
  errQuery: '',
  errSeverity: 'all',
  errCategory: 'all',
  errGroup: false,
  errHideNoise: true,
  errNextCursor: null,
  errHasMore: false,
  errGroups: null,
  alerts: null,
  alertsLoading: false,
  alertsNoise: null,
  feedbackItems: [],
  feedbackLoading: false,
  feedbackError: '',
  feedbackNotice: '',
  feedbackStatus: '',
  feedbackNextCursor: null,
  feedbackHasMore: false,
  busy: new Set(),
  trendActive: -1,
  trendGeom: null,
  trendRO: null,
  visitorActive: -1,
  visitorGeom: null,
  visitorRO: null
};
let authGen = 0;
let seqStats = 0;
let seqAccounts = 0;
let seqSettings = 0;
let seqClientErrors = 0;
let pendingRename = null;
let pendingDelete = null;
let qr = null;

/* ---------- 请求与登录状态 ---------- */

async function api(path, options) {
  const opts = options || {};
  const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
  if (opts.body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    throw new ApiError('无法连接服务，请检查网络或 Worker 是否正在运行。', 0, 'network_error');
  }
  let payload = null;
  try {
    payload = await res.json();
  } catch (err) {
    payload = null;
  }
  if (!res.ok || !payload || payload.ok !== true) {
    const info = payload && payload.error ? payload.error : null;
    const code = info && info.code ? info.code : 'http_' + res.status;
    const message = info && info.message ? info.message : '请求失败（HTTP ' + res.status + '）';
    const error = new ApiError(message, res.status, code);
    if (opts.handleAuth !== false && res.status === 401 && code === 'unauthorized') {
      onUnauthorized();
    }
    throw error;
  }
  return payload.data;
}

function resetData() {
  state.stats = null;
  state.accounts = null;
  state.settings = null;
  state.clientErrors = null;
  state.statsError = '';
  state.accountsError = '';
  state.settingsError = '';
  state.clientErrorsError = '';
  state.clientErrorsNotice = '';
  state.statsLoading = false;
  state.accountsLoading = false;
  state.settingsLoading = false;
  state.clientErrorsLoading = false;
  state.errKind = 'all';
  state.errQuery = '';
  state.errSeverity = 'all';
  state.errCategory = 'all';
  state.errGroup = false;
  state.errHideNoise = true;
  state.errNextCursor = null;
  state.errHasMore = false;
  state.errGroups = null;
  state.alerts = null;
  state.alertsLoading = false;
  state.alertsNoise = null;
  state.feedbackItems = [];
  state.feedbackLoading = false;
  state.feedbackError = '';
  state.feedbackNotice = '';
  state.feedbackStatus = '';
  state.feedbackNextCursor = null;
  state.feedbackHasMore = false;
  state.feedbackExpanded = {};
  updateAlertBadge(0);
  updateFeedbackBadge(0);
  state.statsDays = 14;
  state.trendActive = -1;
  state.trendGeom = null;
  state.visitorActive = -1;
  state.visitorGeom = null;
  state.busy = new Set();
  if (state.trendRO) {
    state.trendRO.disconnect();
    state.trendRO = null;
  }
  if (state.visitorRO) {
    state.visitorRO.disconnect();
    state.visitorRO = null;
  }
  seqStats += 1;
  seqAccounts += 1;
  seqSettings += 1;
  seqClientErrors += 1;
}

function closeAllDialogs() {
  DIALOG_IDS.forEach(function (id) {
    const dialog = document.getElementById(id);
    if (dialog && dialog.open) {
      try {
        dialog.close();
      } catch (err) {
        /* 已经关闭 */
      }
    }
  });
  pendingRename = null;
  pendingDelete = null;
}

function clearAccountForms() {
  ['netease', 'bilibili'].forEach(function (service) {
    const form = document.getElementById('form-' + service);
    if (!form) return;
    const cookieEl = form.querySelector('[name="cookie"]');
    const nameEl = form.querySelector('[name="name"]');
    const submit = form.querySelector('button[type="submit"]');
    if (cookieEl) cookieEl.value = '';
    if (nameEl) nameEl.value = '';
    if (submit) submit.removeAttribute('aria-busy');
    hideNotice(form.querySelector('.ef-notice'));
  });
}

function setNav(view) {
  $$('[data-nav]').forEach(function (link) {
    if (view && link.dataset.nav === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

function viewFromHash() {
  const raw = String(location.hash || '').replace('#', '');
  if (raw === 'accounts' || raw === 'settings' || raw === 'overview' || raw === 'diagnostics' || raw === 'announcement' || raw === 'feedback') return raw;
  return 'overview';
}

function onUnauthorized() {
  if (!state.authenticated) return;
  authGen += 1;
  state.authenticated = false;
  resetData();
  stopQr();
  closeAllDialogs();
  clearAccountForms();
  showLogin('登录已过期，请重新登录。');
}

function showLogin(message) {
  const boot = $('#bootScreen');
  if (boot) boot.hidden = true;
  $('#consoleView').hidden = true;
  $('#loginView').hidden = false;
  $('#cmdNav').hidden = true;
  $('#tabbar').hidden = true;
  document.body.classList.remove('ef-has-tabbar');
  $$('[data-logout]').forEach(function (btn) {
    btn.hidden = true;
    btn.removeAttribute('aria-busy');
  });
  closeAllDialogs();
  stopQr();
  clearAccountForms();
  hideNotice($('#errError'));
  hideNotice($('#errNotice'));
  const notice = $('#loginNotice');
  if (state.configured === false) {
    showNotice(notice, '尚未配置管理员密码：请在 Worker 的环境变量或密钥中设置 ADMIN_PASSWORD，然后重新加载此页。', '配置');
  } else if (message) {
    showNotice(notice, message, '提示');
  } else {
    hideNotice(notice);
  }
  const password = $('#loginPassword');
  if (password) {
    password.value = '';
    setTimeout(function () {
      try {
        password.focus();
      } catch (err) {
        /* 忽略 */
      }
    }, 40);
  }
  setNav('');
}

function enterConsole() {
  $('#bootScreen').hidden = true;
  $('#loginView').hidden = true;
  $('#consoleView').hidden = false;
  $('#cmdNav').hidden = false;
  $('#tabbar').hidden = false;
  document.body.classList.add('ef-has-tabbar');
  $$('[data-logout]').forEach(function (btn) {
    btn.hidden = false;
  });
  hideNotice($('#loginNotice'));
  hideNotice($('#errError'));
  hideNotice($('#errNotice'));
  hideNotice($('#ovError'));
  hideNotice($('#accNotice'));
  hideAccLoadError();
  hideNotice($('#settingsError'));
  hideSettingsLoadError();
  hideNotice($('#annError'));
  hideAnnouncementLoadError();
  clearAccountForms();
  const initialView = viewFromHash();
  if (location.hash !== '#' + initialView) {
    try {
      history.replaceState(null, '', location.pathname + location.search + '#' + initialView);
    } catch (err) {
      /* 忽略 */
    }
  }
  applyView(initialView);
  // 后台轮询入口徽标：不阻塞首屏
  loadAlerts({ silent: true });
  loadFeedbackBadge();
}

async function logout() {
  if (state.busy.has('logout')) return;
  state.busy.add('logout');
  $$('[data-logout]').forEach(function (btn) { btn.setAttribute('aria-busy', 'true'); });
  try {
    await api('/api/admin/logout', { method: 'POST', handleAuth: false });
  } catch (err) {
    /* 网络失败或会话已失效都回到登录页 */
  }
  state.busy.delete('logout');
  authGen += 1;
  state.authenticated = false;
  resetData();
  stopQr();
  closeAllDialogs();
  clearAccountForms();
  try {
    history.replaceState(null, '', location.pathname + location.search + '#overview');
  } catch (err) {
    /* 忽略 */
  }
  showLogin('');
  toast('已退出登录');
}

function applyView(view) {
  if (!state.authenticated) return;
  const target = (view === 'accounts' || view === 'settings' || view === 'diagnostics' || view === 'announcement' || view === 'feedback') ? view : 'overview';
  state.view = target;
  $$('.view').forEach(function (section) {
    section.hidden = section.dataset.view !== target;
  });
  setNav(target);
  try {
    window.scrollTo(0, 0);
  } catch (err) {
    /* 忽略 */
  }
  if (target === 'overview') {
    loadStats();
    loadAccounts();
    loadSettings();
  } else if (target === 'accounts') {
    loadAccounts();
  } else if (target === 'diagnostics') {
    loadClientErrors();
    loadAlerts();
  } else if (target === 'feedback') {
    loadFeedback();
  } else {
    loadSettings();
  }
}

/* ---------- 登录表单 ---------- */

async function onLoginSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const input = $('#loginPassword');
  const button = $('#loginSubmit');
  const notice = $('#loginNotice');
  const password = input ? input.value : '';
  if (!password) {
    showNotice(notice, '请输入管理员密码。', '提示');
    if (input) input.focus();
    return;
  }
  if (button.getAttribute('aria-busy') === 'true') return;
  button.setAttribute('aria-busy', 'true');
  hideNotice(notice);
  try {
    await api('/api/admin/login', { method: 'POST', body: { password: password }, handleAuth: false });
    state.configured = true;
    state.authenticated = true;
    authGen += 1;
    resetData();
    if (input) input.value = '';
    hideNotice(notice);
    enterConsole();
  } catch (err) {
    if (err && err.status === 503) {
      state.configured = false;
      showNotice(notice, (err && err.message) || '服务端尚未配置管理员密码。', '配置');
    } else if (err && (err.status === 429 || err.code === 'too_many_attempts')) {
      showNotice(notice, (err && err.message) || '登录失败次数过多，请稍后再试。', '锁定');
    } else {
      showNotice(notice, (err && err.message) || '登录失败，请重试。', '出错');
    }
    if (input) {
      input.focus();
      input.select();
    }
  } finally {
    button.removeAttribute('aria-busy');
  }
}

/* ---------- 概览 ---------- */

function loadingPanel(label) {
  return '<div class="ef-panel load-panel"><div class="ef-progress is-unknown" role="progressbar" aria-label="' + esc(label) + '">' +
    '<span class="ef-eyebrow slash">Loading</span><span class="ef-field">' + esc(label) + '</span><i></i></div></div>';
}

function sumDaily(daily) {
  const sums = { requests: 0, errors: 0, downloads: 0, bytes: 0, netease: 0, bilibili: 0, proxy: 0, clientRejected: 0, cancelled: 0 };
  (Array.isArray(daily) ? daily : []).forEach(function (d) {
    if (!d) return;
    sums.requests += num(d.requests);
    sums.errors += num(d.errors);
    sums.clientRejected += num(d.clientRejected);
    sums.cancelled += num(d.cancelled);
    sums.downloads += num(d.downloads);
    sums.bytes += num(d.bytes);
    sums.netease += num(d.netease);
    sums.bilibili += num(d.bilibili);
    sums.proxy += num(d.proxy);
  });
  return sums;
}

function figureHtml(label, value, alert) {
  return '<div' + (alert ? ' class="is-alert"' : '') + '><b data-fx-load>' + esc(value) + '</b><span>' + esc(label) + '</span></div>';
}

// 访客统计缺失（旧后端 / 接口异常）时全部按 0 处理，不让概览报错。
function normalizeVisitors(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  return {
    today: String(v.today == null ? '' : v.today),
    dau: num(v.dau),
    dauYesterday: num(v.dauYesterday),
    wau: num(v.wau),
    mau: num(v.mau),
    visitsToday: num(v.visitsToday),
    toolDau: num(v.toolDau),
    toolWau: num(v.toolWau),
    daily: Array.isArray(v.daily) ? v.daily.filter(function (d) { return d && typeof d === 'object'; }) : []
  };
}

function serviceSplitHtml(d) {
  const row = d || {};
  return '网易云 ' + fmtNum(row.netease) + ' │ B 站 ' + fmtNum(row.bilibili) + ' │ 代理 ' + fmtNum(row.proxy);
}

function updateOverviewToolbar() {
  const updated = $('#ovUpdated');
  if (updated) {
    if (state.stats && state.stats.generatedAt) updated.textContent = '数据更新于 ' + fmtTs(state.stats.generatedAt);
    else if (state.statsLoading) updated.textContent = '正在读取…';
    else updated.textContent = '尚未读取';
  }
  const refresh = $('#ovRefresh');
  if (refresh) {
    if (state.statsLoading) refresh.setAttribute('aria-busy', 'true');
    else refresh.removeAttribute('aria-busy');
  }
  $$('input[name="stats-days"]').forEach(function (radio) {
    radio.checked = Number(radio.value) === state.statsDays;
  });
}

async function loadStats() {
  if (!state.authenticated) return;
  const gen = authGen;
  const seq = ++seqStats;
  state.statsLoading = true;
  state.statsError = '';
  updateOverviewToolbar();
  if (!state.stats) renderOverview();
  try {
    const data = await api('/api/admin/stats?days=' + encodeURIComponent(String(state.statsDays)));
    if (seq !== seqStats || gen !== authGen) return;
    state.stats = data && typeof data === 'object' ? data : { days: state.statsDays, daily: [], totals: {}, actions: [], recent: [] };
  } catch (err) {
    if (seq !== seqStats || gen !== authGen) return;
    state.statsError = (err && err.message) || '读取统计失败。';
  } finally {
    if (seq === seqStats && gen === authGen) {
      state.statsLoading = false;
      updateOverviewToolbar();
      if (state.view === 'overview') renderOverview();
    }
  }
}

function renderActions(actions) {
  if (!Array.isArray(actions) || actions.length === 0) {
    return '<p class="ef-empty ov-empty">还没有记录到动作。工作台的搜索、解析与下载会按服务和动作汇总在这里。</p>';
  }
  const rows = actions.map(function (a) {
    const errs = num(a && a.errors);
    const rej = num(a && a.clientRejected);
    const can = num(a && a.cancelled);
    return '<tr>' +
      '<td class="nowrap">' + esc(SERVICE_LABEL[a && a.service] || (a && a.service) || '—') + '</td>' +
      '<td><code>' + esc(actionLabel(a && a.action)) + '</code></td>' +
      '<td class="num">' + fmtNum(a && a.count) + '</td>' +
      '<td class="num">' + (errs > 0 ? '<span class="num-flag">' + fmtNum(errs) + '</span>' : '0') + '</td>' +
      '<td class="num hide-sm">' + fmtNum(rej) + '</td>' +
      '<td class="num hide-sm">' + fmtNum(can) + '</td>' +
      '<td class="num hide-sm">' + esc(formatBytes(a && a.bytes)) + '</td>' +
      '</tr>';
  }).join('');
  return '<div class="ef-table-wrap"><table class="ef-table">' +
    '<caption class="sr-only">按服务和动作汇总的请求、服务失败、客户端拒绝、主动取消与代理流量</caption>' +
    '<thead><tr><th>服务</th><th>动作</th><th class="num">次数</th><th class="num">失败</th><th class="num hide-sm">拒绝</th><th class="num hide-sm">取消</th><th class="num hide-sm">代理流量</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table></div>';
}

function recentOutcome(item) {
  const v = item && item.outcome;
  if (v === 'success' || v === 'error' || v === 'client' || v === 'cancelled') return v;
  if (!item || item.ok !== false) return 'success';
  const d = String(item.detail || '').toLowerCase();
  if (d.indexOf('stream_cancel') === 0) return 'cancelled';
  const codeHead = d.split(/[:： ·]/)[0] || '';
  if (codeHead === 'method_not_allowed' || codeHead === 'bad_request' || codeHead === 'bad_json' || codeHead === 'bad_body') return 'client';
  return 'error';
}

function recentStateBadge(item) {
  const o = recentOutcome(item);
  if (o === 'success') return '<span class="ef-state">成功</span>';
  if (o === 'cancelled') return '<span class="ef-state is-draft" title="客户端主动取消传输，不计入服务失败">已取消</span>';
  if (o === 'client') return '<span class="ef-state is-muted" title="客户端请求方法或参数有误（4xx），不计入服务失败">客户端拒绝</span>';
  return '<span class="ef-state is-alert">失败</span>';
}

function renderRecent(recent) {
  if (!Array.isArray(recent) || recent.length === 0) {
    return '<p class="ef-empty ov-empty">还没有活动记录。工作台发出请求后，最近 50 条会出现在这里。</p>';
  }
  const rows = recent.map(function (r) {
    const item = r || {};
    const detail = item.detail ? String(item.detail) : '—';
    return '<tr>' +
      '<td class="nowrap">' + esc(fmtTs(item.ts)) + '</td>' +
      '<td class="nowrap hide-sm">' + esc(SERVICE_LABEL[item.service] || item.service || '—') + '</td>' +
      '<td><code>' + esc(actionLabel(item.action)) + '</code></td>' +
      '<td class="nowrap">' + recentStateBadge(item) + '</td>' +
      '<td class="num nowrap hide-sm">' + esc(fmtMs(item.ms)) + '</td>' +
      '<td class="detail-cell">' + esc(detail) + '</td>' +
      '</tr>';
  }).join('');
  const mobileItems = recent.map(function (r) {
    const item = r || {};
    const detail = item.detail ? String(item.detail) : '—';
    return '<li>' +
      '<div class="recent-line"><time class="ef-field">' + esc(fmtTs(item.ts)) + '</time>' +
        recentStateBadge(item) +
      '</div>' +
      '<div class="recent-line"><b class="recent-act"><code>' + esc(actionLabel(item.action)) + '</code></b>' +
        '<span class="ef-field">' + esc(SERVICE_LABEL[item.service] || item.service || '—') + ' │ ' + esc(fmtMs(item.ms)) + '</span>' +
      '</div>' +
      '<p class="recent-detail">' + esc(detail) + '</p>' +
      '</li>';
  }).join('');
  return '<div class="ef-table-wrap recent-table-wrap"><table class="ef-table">' +
    '<caption class="sr-only">最近的活动，按时间倒序</caption>' +
    '<thead><tr><th>时间</th><th class="hide-sm">服务</th><th>动作</th><th>结果</th><th class="num hide-sm">耗时</th><th>详情</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table></div>' +
    '<ul class="recent-mobile" aria-label="最近活动">' + mobileItems + '</ul>';
}

function dailyTableHtml(daily) {
  if (!Array.isArray(daily) || daily.length === 0) return '<p class="ef-empty">暂无每日数据。</p>';
  const rows = daily.map(function (d) {
    const item = d || {};
    return '<tr>' +
      '<td class="nowrap">' + esc(fmtDay(item.day)) + '</td>' +
      '<td class="num">' + fmtNum(item.requests) + '</td>' +
      '<td class="num">' + fmtNum(item.errors) + '</td>' +
      '<td class="num hide-sm">' + fmtNum(item.clientRejected) + '</td>' +
      '<td class="num hide-sm">' + fmtNum(item.cancelled) + '</td>' +
      '<td class="num">' + fmtNum(item.downloads) + '</td>' +
      '<td class="num">' + esc(formatBytes(item.bytes)) + '</td>' +
      '</tr>';
  }).join('');
  return '<table class="ef-table">' +
    '<caption class="sr-only">每日请求、服务失败、拒绝、取消、下载与代理流量</caption>' +
    '<thead><tr><th>日期</th><th class="num">请求</th><th class="num">失败</th><th class="num hide-sm">拒绝</th><th class="num hide-sm">取消</th><th class="num">下载</th><th class="num">代理流量</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>';
}

function visitorTableHtml(daily) {
  if (!Array.isArray(daily) || daily.length === 0) return '<p class="ef-empty">暂无每日访客数据。</p>';
  const rows = daily.map(function (d) {
    const item = d || {};
    return '<tr>' +
      '<td class="nowrap">' + esc(fmtDay(item.day)) + '</td>' +
      '<td class="num">' + fmtNum(item.visitors) + '</td>' +
      '<td class="num">' + fmtNum(item.visits) + '</td>' +
      '<td class="num">' + fmtNum(item.toolUsers) + '</td>' +
      '</tr>';
  }).join('');
  return '<table class="ef-table">' +
    '<caption class="sr-only">每日访客、访问次数与使用用户</caption>' +
    '<thead><tr><th>日期</th><th class="num">访客</th><th class="num">访问次数</th><th class="num">使用用户</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>';
}

function updateServiceStatus() {
  const host = $('#svcStatus');
  if (!host) return;
  if (state.settingsError || state.accountsError) {
    const message = state.settingsError || state.accountsError;
    host.innerHTML = '<p class="ef-empty svc-empty">服务状态暂时读取不到：' + esc(message) + ' 点击上方的「刷新数据」重试。</p>';
    return;
  }
  if (!state.settings || !state.accounts) {
    host.innerHTML = '<div class="load-block"><div class="ef-progress is-unknown" role="progressbar" aria-label="正在读取服务状态">' +
      '<span class="ef-eyebrow slash">Loading</span><span class="ef-field">读取中</span><i></i></div></div>';
    return;
  }
  function row(service, name, levelLabel) {
    const conf = state.settings[service] || {};
    const enabled = conf.enabled !== false;
    const accounts = Array.isArray(state.accounts[service]) ? state.accounts[service] : [];
    const def = accounts.filter(function (a) { return a && a.isDefault; })[0] || null;
    return '<li>' +
      '<div class="svc-head">' + esc(name) + ' ' +
        (enabled ? '<span class="ef-state">已启用</span>' : '<span class="ef-state is-draft">已停用</span>') +
      '</div>' +
      '<div class="svc-meta ef-field">' +
        '<span>默认' + (service === 'netease' ? '音质' : '清晰度') + ' ' + esc(levelLabel) + '</span>' +
        '<span class="sep" aria-hidden="true">│</span>' +
        '<span>' + accounts.length + ' 个账号</span>' +
        '<span class="sep" aria-hidden="true">│</span>' +
        '<span>' + (def ? '默认 ' + esc(def.name || '未命名账号') : (accounts.length ? '默认未设置' : '尚未添加账号')) + '</span>' +
      '</div>' +
      '</li>';
  }
  const neLevel = NETEASE_LEVEL_LABEL[state.settings.netease && state.settings.netease.defaultLevel] ||
    ((state.settings.netease && state.settings.netease.defaultLevel) || '—');
  const blQn = state.settings.bilibili && state.settings.bilibili.defaultQn;
  const blLabel = BILI_QN_LABEL[blQn] || (blQn != null ? 'qn ' + blQn : '—');
  host.innerHTML = '<ul class="svc-list">' +
    row('netease', '网易云音乐', neLevel) +
    row('bilibili', '哔哩哔哩', blLabel) +
    '</ul>' +
    '<p class="svc-actions"><a class="ef-btn small" href="#accounts">管理账号</a><a class="ef-btn small" href="#settings">调整设置</a></p>';
}

function renderOverview() {
  if (!state.authenticated) return;
  const errorEl = $('#ovError');
  if (state.statsError) showNotice(errorEl, state.statsError, '出错');
  else hideNotice(errorEl);
  updateOverviewToolbar();
  const content = $('#ovContent');
  if (!content) return;
  if (!state.stats) {
    if (state.visitorRO) {
      state.visitorRO.disconnect();
      state.visitorRO = null;
    }
    state.visitorGeom = null;
    content.innerHTML = state.statsLoading
      ? loadingPanel('正在读取统计数据')
      : '<div class="ef-panel load-panel"><p class="ef-empty ov-empty">还没有读到统计数据。点击右上角的「刷新数据」重试。</p></div>';
    updateServiceStatus();
    return;
  }
  const snap = state.stats;
  const daily = Array.isArray(snap.daily) ? snap.daily : [];
  const today = daily.filter(function (d) { return d && d.day === snap.today; })[0] ||
    { requests: 0, errors: 0, downloads: 0, bytes: 0, netease: 0, bilibili: 0, proxy: 0, clientRejected: 0, cancelled: 0 };
  const sums = sumDaily(daily);
  const totals = snap.totals && typeof snap.totals === 'object' ? snap.totals : {};
  const rReq = totals.requests != null ? num(totals.requests) : sums.requests;
  const rErr = totals.errors != null ? num(totals.errors) : sums.errors;
  const rRej = totals.clientRejected != null ? num(totals.clientRejected) : sums.clientRejected;
  const rCan = totals.cancelled != null ? num(totals.cancelled) : sums.cancelled;
  const rDl = totals.downloads != null ? num(totals.downloads) : sums.downloads;
  const rBytes = totals.bytes != null ? num(totals.bytes) : sums.bytes;
  const days = num(snap.days) || state.statsDays;
  const tReq = num(today.requests);
  const tErr = num(today.errors);
  const tRej = num(today.clientRejected);
  const tCan = num(today.cancelled);
  const tDl = num(today.downloads);
  const tBytes = num(today.bytes);

  const todayFigs = figureHtml('今日请求', fmtNum(tReq), false) +
    figureHtml('今日服务失败', fmtNum(tErr), tErr > 0) +
    figureHtml('今日下载', fmtNum(tDl), false) +
    figureHtml('今日代理流量', formatBytes(tBytes), false);
  const rangeFigs = figureHtml('区间请求', fmtNum(rReq), false) +
    figureHtml('区间服务失败', fmtNum(rErr), rErr > 0) +
    figureHtml('区间下载', fmtNum(rDl), false) +
    figureHtml('区间代理流量', formatBytes(rBytes), false);

  const actions = Array.isArray(snap.actions) ? snap.actions : [];
  const recent = Array.isArray(snap.recent) ? snap.recent : [];

  const visitors = normalizeVisitors(snap.visitors);
  const visitorFigs = figureHtml('今日活跃', fmtNum(visitors.dau), false) +
    figureHtml('近 7 日活跃', fmtNum(visitors.wau), false) +
    figureHtml('近 30 日活跃', fmtNum(visitors.mau), false) +
    figureHtml('今日访问次数', fmtNum(visitors.visitsToday), false);
  const visitorHtml = '<section class="ef-panel ov-panel ov-span" aria-labelledby="ovVisitorsTitle">' +
    '<h2 id="ovVisitorsTitle"><span class="ef-pair"><span class="ef-eyebrow slash">Visitors</span><span>用户活跃</span></span><small>匿名访客 / 按浏览器去重</small></h2>' +
    '<div class="ef-figs cols-4">' + visitorFigs + '</div>' +
    '<ul class="ef-ledger ov-ledger">' +
      '<li><span>昨日活跃</span><span class="ef-field">' + fmtNum(visitors.dauYesterday) + '</span></li>' +
      '<li><span>今日使用用户</span><span class="ef-field">' + fmtNum(visitors.toolDau) + '</span></li>' +
      '<li><span>近 7 日使用用户</span><span class="ef-field">' + fmtNum(visitors.toolWau) + '</span></li>' +
    '</ul>' +
    '<div class="visitor-trend">' +
      '<h3 class="visitor-trend-title"><span class="ef-pair"><span class="ef-eyebrow slash">Trend</span><span>近 ' + days + ' 天访客趋势</span></span><small>当前区间 / 每日</small></h3>' +
      '<p class="trend-readout ef-field" id="visitorReadout" aria-live="polite"></p>' +
      '<div class="trend-chart" id="visitorChart"></div>' +
      '<div class="trend-legend ef-field" id="visitorLegend">' +
        '<span class="lg lg-bar">访客数（柱）</span>' +
        '<span class="lg lg-line" id="visitorLegendLine">访问次数（线 · 右轴）</span>' +
      '</div>' +
      '<details class="trend-table">' +
        '<summary>查看每日访客数据</summary>' +
        '<div class="ef-table-wrap">' + visitorTableHtml(visitors.daily) + '</div>' +
      '</details>' +
    '</div>' +
    '<p class="visitor-note">口径：同一浏览器计 1 位访客；清除站点数据或换浏览器算新访客；未包含管理员与爬虫。使用用户指当日或近 7 日触发过网易云 / B 站解析、搜索、取链请求的访客。</p>' +
  '</section>';

  const html = '<div class="ov-grid">' +
    '<section class="ef-panel ov-panel" aria-labelledby="ovTodayTitle">' +
      '<h2 id="ovTodayTitle"><span class="ef-pair"><span class="ef-eyebrow slash">Today</span><span>今日</span></span><small>' + esc(fmtDay(snap.today)) + '</small></h2>' +
      '<div class="ef-figs cols-4">' + todayFigs + '</div>' +
      '<ul class="ef-ledger ov-ledger">' +
        '<li><span>有效成功率</span><span class="ef-field">' + esc(effectiveSuccessRate(tReq, tErr, tRej, tCan)) + '</span></li>' +
        '<li><span>客户端拒绝 / 主动取消</span><span class="ef-field">' + fmtNum(tRej) + ' / ' + fmtNum(tCan) + '</span></li>' +
        '<li><span>服务分布</span><span class="ef-field">' + serviceSplitHtml(today) + '</span></li>' +
      '</ul>' +
    '</section>' +
    '<section class="ef-panel ov-panel" aria-labelledby="ovRangeTitle">' +
      '<h2 id="ovRangeTitle"><span class="ef-pair"><span class="ef-eyebrow slash">Range</span><span>近 ' + days + ' 天</span></span><small>区间合计</small></h2>' +
      '<div class="ef-figs cols-4">' + rangeFigs + '</div>' +
      '<ul class="ef-ledger ov-ledger">' +
        '<li><span>日均请求</span><span class="ef-field">' + fmtNum(Math.round(rReq / Math.max(1, days))) + '</span></li>' +
        '<li><span>有效成功率</span><span class="ef-field">' + esc(effectiveSuccessRate(rReq, rErr, rRej, rCan)) + '</span></li>' +
        '<li><span>客户端拒绝 / 主动取消</span><span class="ef-field">' + fmtNum(rRej) + ' / ' + fmtNum(rCan) + '</span></li>' +
        '<li><span>服务分布</span><span class="ef-field">' + serviceSplitHtml(sums) + '</span></li>' +
      '</ul>' +
    '</section>' +
    visitorHtml +
    '<section class="ef-panel ov-panel ov-span" aria-labelledby="ovTrendTitle">' +
      '<h2 id="ovTrendTitle"><span class="ef-pair"><span class="ef-eyebrow slash">Trend</span><span>近 ' + days + ' 天趋势</span></span><small>请求数 · 失败数</small></h2>' +
      '<p class="trend-readout ef-field" id="trendReadout" aria-live="polite"></p>' +
      '<div class="trend-chart" id="trendChart"></div>' +
      '<div class="trend-legend ef-field" id="trendLegend">' +
        '<span class="lg lg-bar">请求数（柱）</span>' +
        '<span class="lg lg-line" id="trendLegendLine">失败数（线 · 右轴）</span>' +
        '<span class="lg lg-flag">有失败</span>' +
      '</div>' +
      '<details class="trend-table">' +
        '<summary>查看每日数据</summary>' +
        '<div class="ef-table-wrap">' + dailyTableHtml(daily) + '</div>' +
      '</details>' +
    '</section>' +
    '<section class="ef-panel ov-panel" aria-labelledby="ovSvcTitle">' +
      '<h2 id="ovSvcTitle"><span class="ef-pair"><span class="ef-eyebrow slash">Services</span><span>服务状态</span></span></h2>' +
      '<div id="svcStatus"></div>' +
    '</section>' +
    '<section class="ef-panel ov-panel" aria-labelledby="ovActTitle">' +
      '<h2 id="ovActTitle"><span class="ef-pair"><span class="ef-eyebrow slash">Actions</span><span>动作分布</span></span><small>' + actions.length + ' 项</small></h2>' +
      renderActions(actions) +
    '</section>' +
    '<section class="ef-panel ov-panel ov-span" aria-labelledby="ovRecentTitle">' +
      '<h2 id="ovRecentTitle"><span class="ef-pair"><span class="ef-eyebrow slash">Recent</span><span>最近活动</span></span><small>最近 ' + recent.length + ' 条</small></h2>' +
      renderRecent(recent) +
    '</section>' +
    '</div>';
  content.innerHTML = html;
  wireReadouts(content);
  updateServiceStatus();
  buildTrendChart();
  buildVisitorChart();
}

/* ---------- 报错监测（前端错误日志） ---------- */

const ERR_KIND_LABEL = {
  js: '脚本错误',
  promise: 'Promise 拒绝',
  resource: '资源加载失败',
  module: '模块加载失败',
  startup: '启动失败',
  manual: '手动上报'
};
const ERR_MODE_LABEL = { module: '模块加载', modern: '现代模块', legacy: '旧版兼容' };

function errKindLabel(kind) {
  const key = String(kind == null ? '' : kind).trim().toLowerCase();
  return ERR_KIND_LABEL[key] || '';
}

function errModeText(mode) {
  const raw = String(mode == null ? '' : mode).trim();
  if (!raw) return '';
  const label = ERR_MODE_LABEL[raw.toLowerCase()];
  return label ? label + '（' + raw + '）' : raw;
}

function errFeaturesText(features) {
  if (features === null || features === undefined || features === '') return '';
  if (typeof features === 'string') return features.trim();
  if (Array.isArray(features)) return features.join('; ');
  if (typeof features === 'object') {
    const parts = [];
    Object.keys(features).forEach(function (key) {
      const value = features[key];
      if (value === null || value === undefined || value === '') return;
      parts.push(key + '=' + String(value));
    });
    return parts.join('; ');
  }
  return String(features);
}

function errMemoryText(memory) {
  const text = String(memory == null ? '' : memory).trim();
  if (!text) return '';
  const n = Number(text);
  if (Number.isFinite(n) && n > 0) return text + ' GB';
  return text;
}

function errDeviceFacts(device) {
  const d = device && typeof device === 'object' ? device : {};
  const facts = [];
  function add(label, value) {
    const text = String(value == null ? '' : value).trim();
    if (text) facts.push({ label: label, value: text });
  }
  add('屏幕', d.screen);
  add('视口', d.viewport);
  add('DPR', d.dpr);
  add('平台', d.platform);
  add('内存', errMemoryText(d.memory));
  add('核心', d.cores);
  let network = '';
  const online = d.online;
  if (online === 0 || online === false || online === '0' || online === 'false' || online === 'offline') network = '离线';
  else if (online === 1 || online === true || online === '1' || online === 'true' || online === 'online') network = '在线';
  else if (online !== null && online !== undefined && online !== '') network = String(online);
  add('网络', network);
  add('语言', d.language);
  add('features', errFeaturesText(d.features));
  return facts;
}

function errSourceText(item) {
  const source = String(item.source == null ? '' : item.source).trim();
  const line = num(item.line);
  const col = num(item.col);
  if (!source) {
    if (line > 0) return '第 ' + line + ' 行' + (col > 0 ? '，第 ' + col + ' 列' : '');
    return '';
  }
  if (line <= 0) return source;
  return source + ':' + line + (col > 0 ? ':' + col : '');
}

function errShortVisitor(visitor) {
  const text = String(visitor == null ? '' : visitor).trim();
  if (!text) return '';
  return text.length > 10 ? text.slice(0, 10) + '…' : text;
}

function errRowHtml(label, valueHtml) {
  return '<div class="err-row"><span class="ef-field">' + label + '</span><span class="err-val">' + valueHtml + '</span></div>';
}


function fieldVal(obj, a, b) {
  if (!obj) return undefined;
  if (obj[a] !== undefined && obj[a] !== null) return obj[a];
  if (b && obj[b] !== undefined && obj[b] !== null) return obj[b];
  return undefined;
}

const CATEGORY_LABEL = {
  exception: '代码异常',
  api_error: '接口错误',
  download_error: '下载错误',
  resource_error: '资源加载',
  capability_error: '能力缺失',
  telemetry: '埋点自检'
};
const SEVERITY_LABEL = { fatal: '致命', error: '错误', warn: '警告', info: '信息' };

// 本地窄匹配已知 ViewTransition 噪声：让旧数据也立即清净。
function isNoiseError(item) {
  if (!item || typeof item !== 'object') return false;
  const msg = String(item.message || '');
  if (!/Transition was aborted because of invalid state|ViewTransition opt-in disabled|Skipping view transition/i.test(msg)) return false;
  const stack = String(item.stack || '');
  return !stack || stack.indexOf('/assets/') < 0;
}

function parseContext(item) {
  if (item && item.context && typeof item.context === 'object') return item.context;
  const raw = item && item.context_json ? item.context_json : '';
  if (!raw) return {};
  try { return JSON.parse(String(raw)) || {}; } catch (err) { return {}; }
}

function updateAlertBadge(count) {
  const badge = $('#navAlertBadge');
  if (badge) {
    badge.hidden = !(count > 0);
    if (count > 0) badge.setAttribute('data-count', String(count));
  }
}
function updateFeedbackBadge(count) {
  const badge = $('#navFeedbackBadge');
  if (badge) {
    const n = num(count);
    badge.hidden = n <= 0;
    badge.textContent = n > 99 ? '99+' : String(n);
  }
}

async function loadAlerts(options) {
  const opts = options || {};
  if (!state.authenticated) return;
  state.alertsLoading = true;
  if (!opts.silent) renderAlerts();
  try {
    const data = await api('/api/admin/alerts');
    const list = data && Array.isArray(data.alerts) ? data.alerts : [];
    state.alerts = list;
    state.alertsNoise = (data && data.noise) || null;
    const activeCount = list.filter(function (a) {
      const st = String(a.status || '').toLowerCase();
      return st === 'firing' || st === 'active' || a.firing === true;
    }).length;
    updateAlertBadge(activeCount);
  } catch (err) {
    if (!opts.silent && !(err && err.code === 'unauthorized')) {
      state.alerts = [];
      state.alertsNotice = (err && err.message) || '告警读取失败';
    }
  } finally {
    state.alertsLoading = false;
    if (state.view === 'diagnostics' && !opts.silent) renderAlerts();
    else if (state.view === 'diagnostics') renderAlerts();
  }
}

async function onEvaluateAlerts() {
  if (state.busy.has('alertsEval')) return;
  state.busy.add('alertsEval');
  const btn = $('#alertsEvalBtn');
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
  try {
    await api('/api/admin/alerts/evaluate', { method: 'POST', body: {} });
    await loadAlerts({ silent: false });
    toast('已重新评估告警规则');
  } catch (err) {
    toast('告警评估失败：' + ((err && err.message) || '未知错误'), 3000);
  } finally {
    state.busy.delete('alertsEval');
    if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); }
  }
}

function renderAlerts() {
  const host = $('#alertsList');
  const noiseEl = $('#alertsNoiseText');
  if (noiseEl) {
    const noise = state.alertsNoise || {};
    const vtFiltered = fieldVal(noise, 'viewTransitionFiltered', 'view_transition_filtered');
    noiseEl.textContent = vtFiltered !== undefined && vtFiltered !== null ? ('已过滤 ViewTransition 噪声 ' + num(vtFiltered) + ' 条') : '';
  }
  if (!host) return;
  const list = Array.isArray(state.alerts) ? state.alerts : [];
  const active = list.filter(function (a) {
    const st = String(a.status || '').toLowerCase();
    return st === 'firing' || st === 'active' || a.firing === true;
  });
  updateAlertBadge(active.length);
  if (!list.length && state.alertsLoading) {
    host.innerHTML = '<p class="ef-field">正在读取告警规则状态…</p>';
    return;
  }
  if (!active.length) {
    host.innerHTML = '<p class="alerts-ok">✔ 暂无活动告警</p>' +
      (list.length ? '<details class="ef-field"><summary style="cursor:pointer">查看历史告警规则状态（' + list.length + '）</summary><ul class="alerts-all">' + list.slice(0, 8).map(function (a) {
        const key = fieldVal(a, 'ruleKey', 'rule_key') || a.rule || '';
        const lastFire = fieldVal(a, 'lastFiredAt', 'last_fired_at');
        const stLabel = a.status === 'resolved' ? '已恢复' : (a.status || 'ok');
        return '<li><code>' + esc(key) + '</code> · ' + esc(stLabel) + (a.value !== undefined ? ' · 当前值 ' + esc(a.value) : '') + (lastFire ? ' · 上次触发 ' + esc(fmtTs(lastFire)) : '') + '</li>';
      }).join('') + '</ul></details>' : '');
    return;
  }
  host.innerHTML = active.map(function (a) {
    const key = fieldVal(a, 'ruleKey', 'rule_key') || 'rule';
    const lastFire = fieldVal(a, 'lastFiredAt', 'last_fired_at');
    return '<div class="alert-card">' +
      '<div><b>' + esc(key) + '</b><span class="err-kind-code"> ' + esc(a.status || 'firing') + '</span></div>' +
      '<p>' + esc(a.message || '触发未恢复告警规则') + '</p>' +
      '<p class="ef-field">' + (a.value !== undefined ? '当前值 ' + esc(a.value) + ' · ' : '') + (lastFire ? '最近触发 ' + esc(fmtTs(lastFire)) : '') + '</p>' +
    '</div>';
  }).join('');
}

function groupErrorsLocal(list) {
  const map = new Map();
  list.forEach(function (item) {
    const key = item.dedup_key || [item.category || item.kind || '', item.stage || '', item.biz_code || '', item.http_status || '', item.target_host || '', String(item.message || '').slice(0, 120)].join('|');
    let g = map.get(key);
    if (!g) {
      g = {
        key: key,
        dedupKey: key,
        category: item.category || '',
        kind: item.kind || '',
        severity: item.severity || (item.kind === 'manual' ? 'error' : 'warn'),
        stage: item.stage || '',
        bizCode: item.biz_code,
        httpStatus: item.http_status,
        targetHost: item.target_host || '',
        sampleMessage: String(item.message || ''),
        totalCount: 0,
        count: 0,
        visitors: 0,
        firstTs: toMs(item.ts),
        lastTs: toMs(item.ts),
        _visitors: new Set(),
        sample: item
      };
      map.set(key, g);
    }
    const rc = Math.max(1, num(item.repeat_count) || 1);
    g.totalCount += rc;
    g.count = g.totalCount;
    if (item.visitor) g._visitors.add(item.visitor);
    g.visitors = g._visitors.size || 1;
    const ts = toMs(item.ts);
    if (ts && ts < g.firstTs) g.firstTs = ts;
    if (ts > g.lastTs) g.lastTs = ts;
  });
  return Array.from(map.values()).sort(function (a, b) { return b.lastTs - a.lastTs; });
}

function normalizedServerGroups(groups) {
  if (!Array.isArray(groups)) return null;
  return groups.map(function (g) {
    const count = num(g.totalCount || g.count || 1);
    const lastTs = toMs(g.lastTs);
    return {
      key: fieldVal(g, 'dedupKey', 'key') || String(g.message || ''),
      dedupKey: fieldVal(g, 'dedupKey', 'key'),
      category: g.category || '',
      kind: g.kind || 'manual',
      severity: g.severity || 'error',
      stage: g.stage || '',
      bizCode: fieldVal(g, 'bizCode', 'biz_code'),
      httpStatus: fieldVal(g, 'httpStatus', 'http_status'),
      targetHost: fieldVal(g, 'targetHost', 'target_host'),
      sampleMessage: g.sampleMessage || g.message || '',
      totalCount: count,
      count: count,
      visitors: num(g.visitors),
      firstTs: toMs(g.firstTs),
      lastTs: lastTs,
      sample: g.sample || g
    };
  });
}

function renderClientErrorItem(item) {
  const it = item && typeof item === 'object' ? item : {};
  const kindRaw = String(it.kind == null ? '' : it.kind).trim();
  const kindLabel = errKindLabel(kindRaw) || kindRaw || '未知类型';
  const kindCode = kindRaw && kindLabel !== kindRaw ? '<code class="err-kind-code">' + esc(kindRaw) + '</code>' : '';
  const message = String(it.message == null ? '' : it.message).trim() || '（无错误信息）';
  const sourceText = errSourceText(it);
  const page = String(it.page == null ? '' : it.page).trim();
  const ua = String(it.ua == null ? '' : it.ua).trim();
  const repeatCount = num(it.repeat_count) > 1 ? num(it.repeat_count) : 0;
  let meta = '';
  const sev = String(it.severity || '').toLowerCase();
  const cat = String(it.category || '');
  if (sev || cat) {
    meta += errRowHtml('级别 / 大类', (sev ? '<span class="err-sev err-sev-' + esc(sev) + '">' + esc(SEVERITY_LABEL[sev] || sev) + '</span> ' : '') + (cat ? esc(CATEGORY_LABEL[cat] || cat) : ''));
  }
  const detailPairs = [
    ['阶段 stage', it.stage],
    ['保存 / 通道', [it.save_mode, it.channel].filter(Boolean).join(' / ')],
    ['HTTP 状态', it.http_status],
    ['上游 HTTP', it.upstream_http],
    ['业务码 biz', it.biz_code],
    ['目标域名', it.target_host],
    ['最终域名', it.final_host],
    ['机房 / 地区', [it.edge_colo, it.country].filter(Boolean).join(' / ')],
    ['结果 outcome', it.outcome],
    ['链路 service/action', [it.service, it.action].filter(Boolean).join(' / ')]
  ];
  const pairsHtml = [];
  detailPairs.forEach(function (pair) {
    if (pair[1] !== undefined && pair[1] !== null && pair[1] !== '') {
      pairsHtml.push('<span class="err-kv"><span class="ef-field">' + esc(pair[0]) + '</span> <code>' + esc(pair[1]) + '</code></span>');
    }
  });
  if (pairsHtml.length) meta += errRowHtml('链路摘要', '<span class="err-kvs">' + pairsHtml.join('') + '</span>');
  const ctx = parseContext(it);
  if (Object.keys(ctx).length) {
    meta += errRowHtml('诊断上下文', '<code>' + esc(JSON.stringify(ctx).slice(0, 500)) + '</code>');
  }
  if (sourceText) meta += errRowHtml('来源', '<code>' + esc(sourceText) + '</code>');
  if (page) meta += errRowHtml('页面', esc(page));
  const facts = errDeviceFacts(it.device);
  if (facts.length) {
    let factHtml = '';
    facts.forEach(function (fact, index) {
      if (index) factHtml += '<span class="err-fact-sep" aria-hidden="true">/</span>';
      factHtml += '<span class="err-fact"><span class="ef-field">' + esc(fact.label) + '</span> ' + esc(fact.value) + '</span>';
    });
    meta += errRowHtml('设备', '<span class="err-facts">' + factHtml + '</span>');
  }
  if (ua) meta += errRowHtml('UA', '<span class="err-ua">' + esc(ua) + '</span>');
  const visitor = String(it.visitor == null ? '' : it.visitor).trim();
  const shortVisitor = errShortVisitor(visitor);
  const app = String(it.app == null ? '' : it.app).trim();
  const modeText = errModeText(it.mode);
  let ids = '';
  ids += '<span class="err-id-item"><span class="ef-field">访客</span> ' +
    (shortVisitor ? '<code title="' + esc(visitor) + '">' + esc(shortVisitor) + '</code>' : '<span class="ef-field">—</span>') + '</span>';
  ids += '<span class="err-id-item"><span class="ef-field">版本</span> ' + (app ? esc(app) : '<span class="ef-field">—</span>') + '</span>';
  ids += '<span class="err-id-item"><span class="ef-field">模式</span> ' + (modeText ? esc(modeText) : '<span class="ef-field">—</span>') + '</span>';
  const opId = fieldVal(it, 'operation_id', 'operationId') || '';
  let opHtml = '';
  if (opId) {
    opHtml = '<div class="err-op">' +
      '<code title="' + esc(opId) + '">op: ' + esc(String(opId).slice(0, 18)) + '</code> ' +
      '<button class="ef-btn small" type="button" data-op-id="' + esc(opId) + '">查看链路</button>' +
    '</div>';
  }
  let stack = '';
  const stackText = String(it.stack == null ? '' : it.stack).trim();
  if (stackText) {
    stack = '<details class="err-stack">' +
      '<summary>调用堆栈 <small>Stack</small></summary>' +
      '<pre class="err-stack-pre">' + esc(stackText) + '</pre>' +
    '</details>';
  }
  return '<li class="err-item">' +
    '<div class="err-top">' +
      '<span class="err-kind">' + esc(kindLabel) + '</span>' + kindCode +
      (repeatCount ? '<span class="err-repeat">×' + repeatCount + '</span>' : '') +
      '<time class="err-time">' + esc(fmtTs(it.ts || it.last_ts)) + '</time>' +
    '</div>' +
    '<p class="err-msg">' + esc(message) + '</p>' +
    (meta ? '<div class="err-meta">' + meta + '</div>' : '') +
    '<div class="err-id">' + ids + '</div>' +
    opHtml +
    stack +
  '</li>';
}

function renderGroupItem(g) {
  const sev = String(g.severity || 'error');
  const catLabel = CATEGORY_LABEL[g.category] || g.category || (errKindLabel(g.kind) || '事件');
  return '<li class="err-item">' +
    '<div class="err-top">' +
      '<span class="err-sev err-sev-' + esc(sev) + '">' + esc(SEVERITY_LABEL[sev] || sev) + '</span>' +
      '<span class="err-kind">' + esc(catLabel) + '</span>' +
      (g.stage ? '<code class="err-kind-code">' + esc(g.stage) + '</code>' : '') +
      '<span class="err-repeat">×' + esc(g.totalCount) + '</span>' +
    '</div>' +
    '<p class="err-msg">' + esc(g.sampleMessage || '（无摘要）') + '</p>' +
    '<p class="ef-field">首次：' + esc(fmtTs(g.firstTs)) + ' · 最近：' + esc(fmtTs(g.lastTs)) +
      (g.visitors ? ' · 涉及访客 ' + g.visitors : '') +
      (g.bizCode !== undefined && g.bizCode !== '' ? ' · biz ' + esc(g.bizCode) : '') +
      (g.httpStatus ? ' · HTTP ' + esc(g.httpStatus) : '') +
      (g.targetHost ? ' · ' + esc(g.targetHost) : '') +
    '</p>' +
  '</li>';
}

function filteredClientErrors() {
  const list = state.clientErrors && Array.isArray(state.clientErrors.errors) ? state.clientErrors.errors : [];
  const kind = state.errKind || 'all';
  const severity = state.errSeverity || 'all';
  const category = state.errCategory || 'all';
  const query = String(state.errQuery || '').trim().toLowerCase();
  return list.filter(function (item) {
    if (!item || typeof item !== 'object') return false;
    if (state.errHideNoise && isNoiseError(item)) return false;
    if (kind !== 'all' && String(item.kind == null ? '' : item.kind).trim().toLowerCase() !== kind) return false;
    if (severity !== 'all' && String(item.severity || '').trim().toLowerCase() !== severity) return false;
    if (category !== 'all') {
      const itemCat = String(item.category || '');
      if (itemCat !== category) return false;
    }
    if (query) {
      const haystack = [item.message, item.source, item.page, item.ua, item.stage, item.biz_code, item.target_host, item.operation_id].join('\n').toLowerCase();
      if (haystack.indexOf(query) < 0) return false;
    }
    return true;
  }).sort(function (x, y) {
    return toMs(y && y.ts) - toMs(x && x.ts);
  });
}

function updateErrorsToolbar() {
  const data = state.clientErrors;
  const updated = $('#errUpdated');
  if (updated) {
    if (data && data.generatedAt) updated.textContent = '数据更新于 ' + fmtTs(data.generatedAt);
    else if (state.clientErrorsLoading) updated.textContent = '正在读取…';
    else updated.textContent = '尚未读取';
  }
  const count = $('#errCount');
  if (count) {
    if (data) {
      const total = data.errors.length;
      const shown = filteredClientErrors().length;
      let text = shown === total ? ('显示 ' + total + ' 条') : ('显示 ' + shown + ' / 已加载 ' + total + ' 条');
      text += ' · 当前保留 ' + data.retained + ' 条';
      if (data.total > 0) text += ' · 累计 ' + data.total + ' 条';
      if (state.errHideNoise) text += '（已开启隐藏已知噪声）';
      count.textContent = text;
    } else if (state.clientErrorsLoading) {
      count.textContent = '正在读取错误日志…';
    } else {
      count.textContent = '';
    }
  }
  $$('input[name="err-kind"]').forEach(function (radio) {
    radio.checked = radio.value === (state.errKind || 'all');
  });
  const queryInput = $('#errQuery');
  if (queryInput && document.activeElement !== queryInput) queryInput.value = state.errQuery || '';
  const sevSelect = $('#errSeverity');
  if (sevSelect && document.activeElement !== sevSelect) sevSelect.value = state.errSeverity || 'all';
  const catSelect = $('#errCategory');
  if (catSelect && document.activeElement !== catSelect) catSelect.value = state.errCategory || 'all';
  const groupBox = $('#errGroupToggle');
  if (groupBox) groupBox.checked = !!state.errGroup;
  const noiseBox = $('#errHideNoise');
  if (noiseBox) noiseBox.checked = state.errHideNoise !== false;

  const clearing = state.busy.has('clearErrors');
  const exporting = state.busy.has('exportErrors');
  const refresh = $('#errRefresh');
  if (refresh) {
    refresh.disabled = state.clientErrorsLoading || clearing || exporting;
    if (state.clientErrorsLoading) refresh.setAttribute('aria-busy', 'true');
    else refresh.removeAttribute('aria-busy');
  }
  const exportButton = $('#errExport');
  if (exportButton) {
    exportButton.disabled = state.clientErrorsLoading || clearing || exporting;
    if (exporting) exportButton.setAttribute('aria-busy', 'true');
    else exportButton.removeAttribute('aria-busy');
  }
  const clear = $('#errClear');
  if (clear) {
    clear.disabled = state.clientErrorsLoading || clearing || exporting;
    if (clearing) clear.setAttribute('aria-busy', 'true');
    else clear.removeAttribute('aria-busy');
  }
  const moreWrap = $('#errMoreWrap');
  if (moreWrap) moreWrap.hidden = !(data && state.errHasMore && state.errNextCursor);
  const moreBtn = $('#errMoreBtn');
  if (moreBtn) {
    moreBtn.disabled = state.clientErrorsLoading;
    if (state.clientErrorsLoading) moreBtn.setAttribute('aria-busy', 'true');
    else moreBtn.removeAttribute('aria-busy');
  }
}

function renderClientErrors() {
  const errorEl = $('#errError');
  if (state.clientErrorsError) showNotice(errorEl, state.clientErrorsError, '出错');
  else hideNotice(errorEl);
  const noticeEl = $('#errNotice');
  if (state.clientErrorsNotice) showNotice(noticeEl, state.clientErrorsNotice, '提示');
  else hideNotice(noticeEl);
  renderAlerts();
  updateErrorsToolbar();
  const host = $('#errContent');
  if (!host) return;
  if (!state.clientErrors) {
    host.innerHTML = state.clientErrorsLoading
      ? loadingPanel('正在读取错误日志…')
      : '<div class="ef-panel"><p class="ef-empty">还没有读取错误日志，点「刷新」重试。</p></div>';
    return;
  }
  const filtered = filteredClientErrors();
  if (!state.clientErrors.errors.length) {
    host.innerHTML = '<div class="ef-panel"><p class="ef-empty">暂无前端错误记录。工作台或管理后台出现脚本异常、下载链路失败或手动上报时会显示在这里。</p></div>';
    return;
  }
  if (state.errGroup) {
    const serverGroups = state.errGroups ? normalizedServerGroups(state.errGroups) : null;
    const groups = serverGroups || groupErrorsLocal(filtered);
    let gHtml = '<p class="ef-field err-note">已按错误指纹聚合为 ' + groups.length + ' 组（×N 为重复发生次数）</p>';
    gHtml += '<ul class="err-list" aria-label="分组错误摘要">';
    groups.forEach(function (g) { gHtml += renderGroupItem(g); });
    gHtml += '</ul>';
    host.innerHTML = gHtml;
    return;
  }
  if (!filtered.length) {
    host.innerHTML = '<div class="ef-panel"><p class="ef-empty">没有符合当前筛选条件的记录（可能已被「隐藏已知噪声」或大类筛选过滤）。</p></div>';
    return;
  }
  let html = '<ul class="err-list" aria-label="前端错误日志列表">';
  filtered.forEach(function (item) { html += renderClientErrorItem(item); });
  html += '</ul>';
  host.innerHTML = html;
}

function buildErrorsQuery(append) {
  const params = new URLSearchParams();
  params.set('limit', '100');
  if (append && state.errNextCursor) params.set('cursor', state.errNextCursor);
  if (state.errSeverity && state.errSeverity !== 'all') params.set('severity', state.errSeverity);
  if (state.errCategory && state.errCategory !== 'all') params.set('category', state.errCategory);
  const q = String(state.errQuery || '').trim();
  if (q) params.set('q', q);
  if (state.errHideNoise !== false) params.set('hideNoise', '1');
  if (state.errGroup) params.set('group', '1');
  return params.toString();
}

async function loadClientErrors(options) {
  if (!state.authenticated) return;
  const opts = options || {};
  const append = !!opts.append;
  const gen = authGen;
  const seq = ++seqClientErrors;
  state.clientErrorsLoading = true;
  state.clientErrorsError = '';
  if (!opts.keepNotice) state.clientErrorsNotice = '';
  updateErrorsToolbar();
  if (!state.clientErrors || !append) renderClientErrors();
  try {
    const data = await api('/api/admin/client-errors?' + buildErrorsQuery(append));
    if (seq !== seqClientErrors || gen !== authGen) return;
    const incoming = data && Array.isArray(data.errors) ? data.errors : [];
    const prevErrors = append && state.clientErrors && Array.isArray(state.clientErrors.errors) ? state.clientErrors.errors : [];
    state.clientErrors = data && typeof data === 'object'
      ? {
          generatedAt: num(data.generatedAt) || Date.now(),
          limit: num(data.limit) || 100,
          total: num(data.total),
          retained: num(data.retained),
          errors: append ? prevErrors.concat(incoming) : incoming
        }
      : { generatedAt: Date.now(), limit: 100, total: 0, retained: 0, errors: [] };
    state.errNextCursor = data && data.nextCursor ? String(data.nextCursor) : null;
    state.errHasMore = !!(data && (data.hasMore || data.nextCursor));
    state.errGroups = data && Array.isArray(data.groups) ? data.groups : null;
    state.clientErrorsError = '';
  } catch (err) {
    if (seq !== seqClientErrors || gen !== authGen) return;
    state.clientErrorsError = (err && err.message) || '读取错误日志失败。';
  } finally {
    if (seq === seqClientErrors && gen === authGen) {
      state.clientErrorsLoading = false;
      updateErrorsToolbar();
      if (state.view === 'diagnostics') renderClientErrors();
    }
  }
}

async function showOperationTrace(opId) {
  const dialog = $('#opTraceDialog');
  const body = $('#opTraceBody');
  if (!dialog || !body) return;
  body.innerHTML = '<p class="ef-field">正在读取链路 <code>' + esc(opId) + '</code> …</p>';
  showDialogSafe(dialog);
  try {
    const data = await api('/api/admin/operations/' + encodeURIComponent(opId));
    const clientErrors = data && Array.isArray(data.clientErrors) ? data.clientErrors : [];
    const feedback = data && Array.isArray(data.feedback) ? data.feedback : [];
    const recent = data && Array.isArray(data.recent) ? data.recent : [];
    const events = [];
    clientErrors.forEach(function (e) { events.push({ ts: e.ts, type: '前端事件', text: e.message || '', extra: (e.stage ? '阶段 ' + e.stage + ' · ' : '') + (e.biz_code !== undefined ? 'code ' + e.biz_code : '') }); });
    recent.forEach(function (r) {
      const o = recentOutcome(r);
      const label = o === 'success' ? ' 成功' : (o === 'cancelled' ? ' 已取消' : (o === 'client' ? ' 客户端拒绝' : ' 失败'));
      events.push({ ts: r.ts, type: '服务端请求', text: (r.service || '') + '/' + (r.action || '') + label, extra: (r.ms ? r.ms + ' ms' : '') });
    });
    events.sort(function (a, b) { return toMs(a.ts) - toMs(b.ts); });
    let html = '<p class="ef-field">operation_id：<code>' + esc(opId) + '</code></p>';
    if (events.length) {
      html += '<ul class="op-timeline">' + events.slice(0, 80).map(function (e) {
        return '<li><time>' + esc(fmtTs(e.ts)) + '</time> <span class="err-kind">' + esc(e.type) + '</span> ' + esc(e.text) + (e.extra ? ' <small class="ef-field">' + esc(e.extra) + '</small>' : '') + '</li>';
      }).join('') + '</ul>';
    } else {
      html += '<p class="ef-empty">该 operation_id 下暂未检索到关联的前端错误或服务端请求记录。</p>';
    }
    if (feedback.length) {
      html += '<p class="ef-field">关联反馈 ' + feedback.length + ' 条</p>';
      feedback.forEach(function (f) {
        html += '<p><b>' + esc(f.feedback_code || '') + '</b> · ' + esc(f.status || '') + ' · ' + esc(f.note || '') + '</p>';
      });
    }
    body.innerHTML = html;
  } catch (err) {
    body.innerHTML = '<p class="ef-notice" data-flag="出错">读取链路失败：' + esc((err && err.message) || '未知错误') + '</p>';
  }
}
function showDialogSafe(dialog) {
  if (!dialog) return;
  if (!dialog.open) {
    if (typeof dialog.showModal === 'function') {
      try { dialog.showModal(); return; } catch (err) {}
    }
    dialog.setAttribute('open', '');
  }
}


async function onClearClientErrors() {
  if (state.busy.has('clearErrors') || state.clientErrorsLoading) return;
  if (!window.confirm('确定清空全部前端错误日志？清空后无法恢复。')) return;
  const button = $('#errClear');
  state.busy.add('clearErrors');
  state.clientErrorsError = '';
  state.clientErrorsNotice = '';
  updateErrorsToolbar();
  renderClientErrors();
  try {
    const data = await api('/api/admin/client-errors', { method: 'DELETE' });
    if (!data || data.cleared !== true) throw new ApiError('服务端未确认清空，请稍后重试。', 0, 'clear_not_confirmed');
    const count = num(data.count);
    const prev = state.clientErrors || { generatedAt: 0, limit: 100, total: 0, retained: 0, errors: [] };
    const hasStats = data.retained !== undefined && data.total !== undefined;
    state.clientErrors = {
      generatedAt: data.generatedAt !== undefined ? (num(data.generatedAt) || Date.now()) : Date.now(),
      limit: num(data.limit) || prev.limit || 100,
      total: hasStats ? num(data.total) : prev.total,
      retained: hasStats ? num(data.retained) : 0,
      errors: []
    };
    state.clientErrorsNotice = '已清空前端错误日志' + (count > 0 ? '（删除 ' + count + ' 条）' : '');
    toast('已清空前端错误日志');
    flashDone(button, '已清空');
    // DELETE 没带回 retained/total 时重新读取一次，确认服务端计数与列表一致。
    if (!hasStats && state.authenticated) loadClientErrors({ keepNotice: true });
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      state.clientErrorsError = (err && err.message) || '清空错误日志失败，请重试。';
    }
  } finally {
    state.busy.delete('clearErrors');
    updateErrorsToolbar();
    if (state.view === 'diagnostics') renderClientErrors();
  }
}



/* ---------- 用户反馈管理 ---------- */

const FB_STATUS_LABEL = { new: '未处理', triaged: '跟进中', resolved: '已解决', ignored: '已忽略' };

function parseMaybeJson(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch (err) { return null; }
}

function renderTraceTable(trace) {
  const list = Array.isArray(trace) ? trace.slice(-40) : [];
  if (!list.length) return '<p class="ef-field">无 trace 轨迹记录</p>';
  let rows = '';
  list.forEach(function (b) {
    const item = b && typeof b === 'object' ? b : { stage: String(b) };
    rows += '<tr>' +
      '<td>' + esc(fmtTs(item.ts)) + '</td>' +
      '<td>' + esc(item.stage || '-') + '</td>' +
      '<td>' + esc(item.outcome || '-') + '</td>' +
      '<td>' + esc(item.httpStatus || item.http_status || '-') + '</td>' +
      '<td>' + esc(item.bizCode || item.biz_code || '-') + '</td>' +
      '<td>' + esc(item.targetHost || item.target_host || '-') + '</td>' +
      '<td>' + esc(item.ms !== undefined ? item.ms + 'ms' : '') + '</td>' +
    '</tr>';
  });
  return '<div class="fb-table-wrap"><table class="fb-trace-table"><thead><tr><th>时间</th><th>阶段</th><th>结果</th><th>HTTP</th><th>业务码</th><th>域名</th><th>耗时</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
}

function renderFeedbackItem(f) {
  const id = String(f.id || '');
  const code = f.feedback_code || f.feedbackCode || id;
  const status = String(f.status || 'new');
  const expanded = !!(state.feedbackExpanded && state.feedbackExpanded[id]);
  const trace = parseMaybeJson(f.trace) || parseMaybeJson(f.trace_json) || [];
  const env = parseMaybeJson(f.env) || parseMaybeJson(f.env_json) || {};
  const envBrief = [];
  const caps = env.capabilities && typeof env.capabilities === 'object' ? env.capabilities : env;
  if (caps.showSaveFilePicker !== undefined) envBrief.push('支持文件选择器=' + (caps.showSaveFilePicker ? '是' : '否'));
  if (caps.blobUrl !== undefined) envBrief.push('Blob 下载=' + (caps.blobUrl ? '支持' : '不支持'));
  if (caps.mobile !== undefined) envBrief.push('移动设备=' + (caps.mobile ? '是' : '否'));
  if (env.viewport) envBrief.push('视口 ' + env.viewport);
  if (env.capabilitiesText || (typeof env.capabilities === 'string' && env.capabilities)) envBrief.push(String(env.capabilitiesText || env.capabilities));
  const envText = envBrief.length ? envBrief.join(' · ') : (Object.keys(env).length ? JSON.stringify(env).slice(0, 300) : '无额外环境信息');
  const catLabel = f.category ? (CATEGORY_LABEL[f.category] || (f.category === 'other' ? '其他' : f.category)) : '';
  const statusOptions = ['new', 'triaged', 'resolved', 'ignored'].map(function (s) {
    return '<option value="' + s + '"' + (s === status ? ' selected' : '') + '>' + FB_STATUS_LABEL[s] + '</option>';
  }).join('');
  return '<article class="ef-panel fb-card" data-fb-id="' + esc(id) + '">' +
    '<div class="fb-card-top">' +
      '<b class="fb-code">' + esc(code || '(无编号)') + '</b>' +
      '<span class="fb-status fb-status-' + esc(status) + '">' + esc(FB_STATUS_LABEL[status] || status) + '</span>' +
      (catLabel ? '<span class="err-kind-code">' + esc(catLabel) + '</span>' : '') +
      '<time class="err-time fb-time">' + esc(fmtTs(f.ts)) + '</time>' +
    '</div>' +
    '<div class="fb-note-block"><div class="fb-block-label">用户反馈内容</div><p class="fb-note">' + esc(f.note || '（用户未填写备注）') + '</p></div>' +
    '<div class="fb-card-foot">' +
      '<div class="fb-foot-meta">' +
        (f.work_id ? '<span>作品：' + esc(f.work_id) + '</span>' : '') +
        (f.app ? '<span>版本 ' + esc(f.app) + '</span>' : '') +
        (f.page ? '<span>页面 ' + esc(f.page) + '</span>' : '') +
      '</div>' +
      '<div class="fb-foot-actions">' +
        '<button class="ef-btn small" type="button" data-fb-copy="' + esc(code) + '">复制编号</button>' +
        (f.operation_id ? '<button class="ef-btn small" type="button" data-op-id="' + esc(f.operation_id) + '">关联链路</button>' : '') +
        '<button class="ef-btn small" type="button" data-fb-toggle="' + esc(id) + '" aria-expanded="' + (expanded ? 'true' : 'false') + '">' + (expanded ? '收起详情' : '展开详情与处理') + '</button>' +
      '</div>' +
    '</div>' +
    (expanded
      ? '<div class="fb-detail">' +
          '<div class="fb-meta-grid">' +
            '<div class="fb-meta-item fb-meta-wide"><span class="fb-meta-label">浏览器 UA</span><code class="fb-meta-ua">' + esc(f.ua || '-') + '</code></div>' +
            '<div class="fb-meta-item"><span class="fb-meta-label">运行环境摘要</span><span class="fb-meta-val">' + esc(envText) + '</span></div>' +
            '<div class="fb-meta-item"><span class="fb-meta-label">关联操作 ID</span><span class="fb-meta-val">' + (f.operation_id ? '<code>' + esc(f.operation_id) + '</code>' : '—') + '</span></div>' +
          '</div>' +
          '<section class="fb-section"><h4 class="fb-section-title">Trace 时间线</h4>' + renderTraceTable(trace) + '</section>' +
          '<section class="fb-editor" aria-label="处理与回复">' +
            '<div class="fb-editor-head"><h4 class="fb-section-title">处理与回复</h4><span class="fb-editor-hint">保存后用户可凭编号查询公开回复</span></div>' +
            '<div class="fb-editor-status-row">' +
              '<label class="fb-label" for="fb-status-' + esc(id) + '">处理状态</label>' +
              '<select id="fb-status-' + esc(id) + '" class="fb-control fb-select" data-fb-status="' + esc(id) + '">' + statusOptions + '</select>' +
            '</div>' +
            '<div class="fb-field">' +
              '<label class="fb-label" for="fb-note-' + esc(id) + '">内部备注 <small>仅管理员可见</small></label>' +
              '<textarea id="fb-note-' + esc(id) + '" class="fb-control fb-textarea" rows="3" data-fb-admin-note="' + esc(id) + '" maxlength="2000" placeholder="例如：已定位是某 CDN 防盗链问题，建议换用 Akamai 备用节点">' + esc(f.admin_note || f.adminNote || '') + '</textarea>' +
            '</div>' +
            '<div class="fb-field">' +
              '<label class="fb-label" for="fb-reply-' + esc(id) + '">公开回复 <small>用户凭反馈编号可查询</small></label>' +
              '<textarea id="fb-reply-' + esc(id) + '" class="fb-control fb-textarea fb-textarea-lg" rows="4" data-fb-public-reply="' + esc(id) + '" maxlength="2000" placeholder="例如：已确认代理出口 IP 被上游临时限制，建议重新解析后重试">' + esc(f.public_reply || f.publicReply || '') + '</textarea>' +
            '</div>' +
            '<div class="fb-editor-actions">' +
              '<button class="ef-btn go" type="button" data-fb-save="' + esc(id) + '">保存处理状态与备注</button>' +
              '<span class="fb-save-hint" id="fb-save-hint-' + esc(id) + '">' + (state.busy.has('fbSave_' + id) ? '正在保存…' : '') + '</span>' +
            '</div>' +
          '</section>' +
        '</div>'
      : '') +
  '</article>';
}
function renderFeedback() {
  if (state.feedbackError) showNotice($('#fbError'), state.feedbackError, '出错');
  else hideNotice($('#fbError'));
  if (state.feedbackNotice) showNotice($('#fbNotice'), state.feedbackNotice, '提示');
  else hideNotice($('#fbNotice'));
  const updated = $('#fbUpdated');
  if (updated) updated.textContent = state.feedbackLoading ? '正在读取…' : ('共加载 ' + state.feedbackItems.length + ' 条');
  $$('input[name="fb-status"]').forEach(function (radio) {
    radio.checked = radio.value === (state.feedbackStatus || '');
  });
  const refresh = $('#fbRefreshBtn');
  if (refresh) { refresh.disabled = state.feedbackLoading; }
  const host = $('#fbList');
  if (host) {
    if (!state.feedbackItems.length && !state.feedbackLoading) {
      host.innerHTML = '<section class="ef-panel"><p class="ef-empty">暂无符合条件的用户反馈。</p></section>';
    } else {
      host.innerHTML = state.feedbackItems.map(renderFeedbackItem).join('');
    }
  }
  const moreWrap = $('#fbMoreWrap');
  if (moreWrap) moreWrap.hidden = !(state.feedbackHasMore && state.feedbackNextCursor);
  const moreBtn = $('#fbMoreBtn');
  if (moreBtn) moreBtn.disabled = state.feedbackLoading;
  if (state.view === 'feedback' && host) {
    try { enhanceSelects(host); } catch (err) {}
  }
}

async function loadFeedback(options) {
  if (!state.authenticated) return;
  const opts = options || {};
  const append = !!opts.append;
  state.feedbackLoading = true;
  state.feedbackError = '';
  if (!append && !opts.silent) state.feedbackItems = [];
  if (!opts.silent) renderFeedback();
  try {
    const params = new URLSearchParams();
    params.set('limit', '30');
    if (state.feedbackStatus) params.set('status', state.feedbackStatus);
    if (append && state.feedbackNextCursor) params.set('cursor', state.feedbackNextCursor);
    const data = await api('/api/admin/feedback?' + params.toString());
    const items = data && Array.isArray(data.items) ? data.items : [];
    state.feedbackItems = append ? state.feedbackItems.concat(items) : items;
    state.feedbackNextCursor = data && data.nextCursor ? String(data.nextCursor) : null;
    state.feedbackHasMore = !!(data && (data.hasMore || data.nextCursor));
    updateFeedbackBadge(state.feedbackItems.filter(function (f) { return String(f.status) === 'new'; }).length);
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) state.feedbackError = (err && err.message) || '读取用户反馈失败。';
  } finally {
    state.feedbackLoading = false;
    renderFeedback();
  }
}

async function loadFeedbackBadge() {
  if (!state.authenticated) return;
  try {
    const data = await api('/api/admin/feedback?status=new&limit=50');
    const items = data && Array.isArray(data.items) ? data.items : [];
    updateFeedbackBadge(items.length);
  } catch (err) { /* 旧后端无反馈接口时静默忽略 */ }
}

async function saveFeedback(id, btn) {
  if (!id || state.busy.has('fbSave_' + id)) return;
  const statusSel = document.querySelector('[data-fb-status="' + id + '"]');
  const noteIn = document.querySelector('[data-fb-admin-note="' + id + '"]');
  const replyTa = document.querySelector('[data-fb-public-reply="' + id + '"]');
  state.busy.add('fbSave_' + id);
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
  const hintEl = document.getElementById('fb-save-hint-' + id);
  if (hintEl) hintEl.textContent = '正在保存…';
  try {
    await api('/api/admin/feedback', {
      method: 'POST',
      body: {
        id: id,
        status: statusSel ? statusSel.value : undefined,
        adminNote: noteIn ? noteIn.value : undefined,
        publicReply: replyTa ? replyTa.value : undefined
      }
    });
    // 静默后台刷新，保留当前卡片展开与滚动位置（不闪白）。
    await loadFeedback({ append: false, silent: true });
    loadFeedbackBadge();
    const card = document.querySelector('[data-fb-id="' + id + '"]');
    if (card) {
      const liveBtn = card.querySelector('[data-fb-save]');
      if (liveBtn) { flashDone(liveBtn, '已保存'); liveBtn.textContent = '✔ 已保存'; setTimeout(function () { if (document.body.contains(liveBtn)) liveBtn.textContent = '保存处理状态与备注'; }, 1800); }
    }
  } catch (err) {
    if (hintEl) hintEl.textContent = '保存失败：' + ((err && err.message) || '未知错误');
    else showNotice($('#fbError'), '保存失败：' + ((err && err.message) || '未知错误'), '出错');
  } finally {
    state.busy.delete('fbSave_' + id);
    if (btn && document.body.contains(btn)) { btn.disabled = false; btn.removeAttribute('aria-busy'); }
  }
}

async function exportFeedback() {
  if (state.busy.has('fbExport')) return;
  state.busy.add('fbExport');
  try {
    const data = await api('/api/admin/feedback/export');
    triggerJsonDownload('user-feedback-' + errExportStamp() + '.json', data);
    state.feedbackNotice = '反馈导出文件已开始下载。';
    renderFeedback();
  } catch (err) {
    state.feedbackError = '导出失败：' + ((err && err.message) || '未知错误');
    renderFeedback();
  } finally {
    state.busy.delete('fbExport');
  }
}

function onFeedbackListClick(event) {
  const target = event.target;
  if (!target || typeof target.closest !== 'function') return;
  const copyFbBtn = target.closest('[data-fb-copy]');
  if (copyFbBtn) {
    const codeText = copyFbBtn.getAttribute('data-fb-copy') || '';
    const doneMsg = function () { flashDone(copyFbBtn, '已复制'); };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(codeText).then(doneMsg, doneMsg);
      else doneMsg();
    } catch (e) { doneMsg(); }
    return;
  }
  const toggleBtn = target.closest('[data-fb-toggle]');
  if (toggleBtn) {
    const id = toggleBtn.getAttribute('data-fb-toggle');
    if (!state.feedbackExpanded) state.feedbackExpanded = {};
    state.feedbackExpanded[id] = !state.feedbackExpanded[id];
    renderFeedback();
    return;
  }
  const saveBtn = target.closest('[data-fb-save]');
  if (saveBtn) {
    saveFeedback(saveBtn.getAttribute('data-fb-save'), saveBtn);
  }
}

/* ---------- 趋势图（自绘 SVG） ---------- */
function errExportStamp() {
  const d = new Date();
  const pad = function (n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes());
}

function triggerJsonDownload(filename, payload) {
  const text = JSON.stringify(payload, null, 2);
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(function () { try { URL.revokeObjectURL(url); } catch (error) { /* 忽略 */ } }, 2000);
}

/** 一键导出全部当前保留的错误日志（后端 /export 最多返回 1000 条），生成 JSON 文件下载。 */
async function onExportClientErrors() {
  if (!state.authenticated || state.busy.has('exportErrors') || state.clientErrorsLoading) return;
  state.busy.add('exportErrors');
  state.clientErrorsError = '';
  state.clientErrorsNotice = '';
  updateErrorsToolbar();
  try {
    const data = await api('/api/admin/client-errors/export');
    const errors = data && Array.isArray(data.errors) ? data.errors : [];
    const payload = {
      exportedAt: new Date().toISOString(),
      site: location.origin,
      generatedAt: data && typeof data.generatedAt === 'number' ? data.generatedAt : Date.now(),
      total: data && typeof data.total === 'number' ? data.total : errors.length,
      retained: data && typeof data.retained === 'number' ? data.retained : errors.length,
      count: errors.length,
      errors: errors
    };
    triggerJsonDownload('client-errors-' + errExportStamp() + '.json', payload);
    state.clientErrorsNotice = '已导出 ' + errors.length + ' 条错误日志（JSON 文件已开始下载）';
    toast('已导出 ' + errors.length + ' 条错误日志');
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      state.clientErrorsError = (err && err.message) || '导出错误日志失败，请重试。';
    }
  } finally {
    state.busy.delete('exportErrors');
    updateErrorsToolbar();
    if (state.view === 'diagnostics') renderClientErrors();
  }
}

/* ---------- 趋势图（自绘 SVG） ---------- */

function niceAxis(maxValue) {
  const max = num(maxValue);
  if (max <= 0) return { max: 1, step: 1, ticks: [0, 1] };
  const raw = max / 3;
  const pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
  const candidates = [1, 2, 2.5, 5, 10];
  let step = 10 * pow;
  for (let i = 0; i < candidates.length; i += 1) {
    if (raw <= candidates[i] * pow) {
      step = candidates[i] * pow;
      break;
    }
  }
  step = Math.max(1, Math.ceil(step));
  const top = step * 3;
  return { max: top, step: step, ticks: [0, step, step * 2, top] };
}

function setTrendActive(index) {
  const host = $('#trendChart');
  const geom = state.trendGeom;
  if (!host || !geom) return;
  const idx = Math.max(0, Math.min(geom.n - 1, index));
  state.trendActive = idx;
  $$('.trend-col', host).forEach(function (el) {
    el.classList.toggle('is-active', Number(el.dataset.i) === idx);
  });
  $$('.trend-bar', host).forEach(function (el) {
    el.classList.toggle('is-active', Number(el.dataset.i) === idx);
  });
  $$('.trend-err-dot', host).forEach(function (el) {
    el.classList.toggle('is-active', Number(el.dataset.i) === idx);
  });
  const d = geom.daily[idx] || {};
  const readout = $('#trendReadout');
  if (readout) {
    readout.textContent = fmtDay(d.day) + ' │ 请求 ' + fmtNum(d.requests) + ' │ 服务失败 ' + fmtNum(d.errors) +
      ' │ 拒绝/取消 ' + fmtNum(d.clientRejected) + '/' + fmtNum(d.cancelled) +
      ' │ 下载 ' + fmtNum(d.downloads) + ' │ 代理流量 ' + formatBytes(d.bytes);
  }
}

function bindTrendEvents(svgEl, width, margin, band, n) {
  function indexAt(clientX) {
    const rect = svgEl.getBoundingClientRect();
    if (!rect.width) return null;
    const x = (clientX - rect.left) * (width / rect.width);
    const i = Math.floor((x - margin.l) / band);
    return Math.max(0, Math.min(n - 1, i));
  }
  svgEl.addEventListener('pointermove', function (event) {
    const i = indexAt(event.clientX);
    if (i !== null) setTrendActive(i);
  });
  svgEl.addEventListener('pointerdown', function (event) {
    const i = indexAt(event.clientX);
    if (i !== null) setTrendActive(i);
  });
  svgEl.addEventListener('pointerleave', function () {
    if (state.trendGeom) setTrendActive(state.trendGeom.last);
  });
  svgEl.addEventListener('blur', function () {
    if (state.trendGeom) setTrendActive(state.trendGeom.last);
  });
  svgEl.addEventListener('keydown', function (event) {
    let i = state.trendActive;
    if (event.key === 'ArrowLeft') i -= 1;
    else if (event.key === 'ArrowRight') i += 1;
    else if (event.key === 'Home') i = 0;
    else if (event.key === 'End') i = n - 1;
    else return;
    event.preventDefault();
    setTrendActive(i);
  });
}

function buildTrendChart() {
  const host = $('#trendChart');
  if (!host || !host.isConnected || !state.stats) return;
  if (state.trendRO) {
    state.trendRO.disconnect();
    state.trendRO = null;
  }
  const daily = Array.isArray(state.stats.daily) ? state.stats.daily : [];
  const n = daily.length;
  const measured = Math.round(host.clientWidth || 0);
  const width = Math.max(280, measured || 640);
  const narrow = width < 560;
  const height = narrow ? 200 : 236;
  const margin = { l: narrow ? 32 : 44, r: narrow ? 27 : 40, t: 18, b: 28 };
  const plotW = Math.max(20, width - margin.l - margin.r);
  const plotH = Math.max(40, height - margin.t - margin.b);
  const readout = $('#trendReadout');
  const legendLine = $('#trendLegendLine');
  if (!n) {
    host.innerHTML = '<p class="ef-empty">暂无每日数据。</p>';
    if (readout) readout.textContent = '暂无数据';
    if (legendLine) legendLine.textContent = '失败数（无）';
    state.trendGeom = null;
    return;
  }
  const maxReq = daily.reduce(function (mx, d) { return Math.max(mx, num(d && d.requests)); }, 0);
  const maxErr = daily.reduce(function (mx, d) { return Math.max(mx, num(d && d.errors)); }, 0);

  if (maxReq === 0 && maxErr === 0) {
    host.innerHTML = '<svg class="trend-svg" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="近 ' + n + ' 天没有请求记录">' +
      '<line class="trend-base" x1="' + margin.l + '" x2="' + (margin.l + plotW) + '" y1="' + (margin.t + plotH) + '" y2="' + (margin.t + plotH) + '"/>' +
      '<text class="trend-none" x="' + (margin.l + plotW / 2) + '" y="' + (margin.t + plotH / 2 + 4) + '" text-anchor="middle">这段时间还没有请求记录。</text>' +
      '</svg>';
    if (readout) readout.textContent = '暂无数据';
    if (legendLine) legendLine.textContent = '失败数（无）';
    state.trendGeom = null;
    return;
  }

  const reqAxis = niceAxis(maxReq);
  const errAxis = maxErr > 0 ? niceAxis(maxErr) : null;
  const band = plotW / n;
  function yOf(value, axis) {
    return margin.t + plotH - (axis.max > 0 ? Math.max(0, Math.min(1, value / axis.max)) : 0) * plotH;
  }
  function cxOf(i) {
    return margin.l + i * band + band / 2;
  }

  let grid = '';
  let tickLabels = '';
  for (let k = 0; k < reqAxis.ticks.length; k += 1) {
    const value = reqAxis.ticks[k];
    const yy = yOf(value, reqAxis);
    if (k > 0) {
      grid += '<line class="trend-grid" x1="' + margin.l + '" x2="' + (margin.l + plotW) + '" y1="' + yy.toFixed(1) + '" y2="' + yy.toFixed(1) + '"/>';
    }
    tickLabels += '<text class="trend-tick" x="' + (margin.l - 6) + '" y="' + (yy + 3.5).toFixed(1) + '" text-anchor="end">' + compactNum(value) + '</text>';
    if (errAxis) {
      tickLabels += '<text class="trend-tick" x="' + (margin.l + plotW + 6) + '" y="' + (yy + 3.5).toFixed(1) + '" text-anchor="start">' + compactNum(errAxis.ticks[k]) + '</text>';
    }
  }

  const barW = Math.max(3, Math.min(narrow ? 14 : 24, band * 0.5));
  let cols = '';
  let bars = '';
  let dots = '';
  let flags = '';
  const points = [];
  for (let i = 0; i < n; i += 1) {
    const d = daily[i] || {};
    const req = num(d.requests);
    const err = num(d.errors);
    const cxp = cxOf(i);
    cols += '<rect class="trend-col" data-i="' + i + '" x="' + (margin.l + i * band).toFixed(2) + '" y="' + margin.t + '" width="' + band.toFixed(2) + '" height="' + plotH + '"/>';
    if (req > 0) {
      const bh = Math.max(2, (req / reqAxis.max) * plotH);
      bars += '<rect class="trend-bar" data-i="' + i + '" x="' + (cxp - barW / 2).toFixed(2) + '" y="' + (margin.t + plotH - bh).toFixed(2) + '" width="' + barW.toFixed(2) + '" height="' + bh.toFixed(2) + '"/>';
    }
    if (errAxis) {
      const ey = yOf(err, errAxis);
      points.push(cxp.toFixed(2) + ',' + ey.toFixed(2));
      dots += '<circle class="trend-err-dot" data-i="' + i + '" cx="' + cxp.toFixed(2) + '" cy="' + ey.toFixed(2) + '" r="2"/>';
      if (err > 0) {
        flags += '<rect class="trend-flag" data-i="' + i + '" x="' + (cxp - 3.5).toFixed(2) + '" y="' + (ey - 3.5).toFixed(2) + '" width="7" height="7"/>';
      }
    }
  }

  let xLabels = '';
  const maxLabels = Math.max(2, Math.floor(plotW / (narrow ? 46 : 62)));
  const stepDays = Math.max(1, Math.ceil(n / maxLabels));
  const labelSet = {};
  for (let i = 0; i < n; i += stepDays) labelSet[i] = true;
  labelSet[n - 1] = true;
  Object.keys(labelSet).forEach(function (key) {
    const i = Number(key);
    if (i !== n - 1 && (n - 1 - i) < stepDays * 0.6) delete labelSet[i];
  });
  Object.keys(labelSet).forEach(function (key) {
    const i = Number(key);
    xLabels += '<text class="trend-tick" x="' + cxOf(i).toFixed(1) + '" y="' + (height - 8) + '" text-anchor="middle">' + esc(fmtShortDay(daily[i] && daily[i].day)) + '</text>';
  });

  const errLayer = errAxis
    ? '<polyline class="trend-err-line" points="' + points.join(' ') + '"/>' + dots + flags
    : '';

  host.innerHTML = '<svg class="trend-svg" viewBox="0 0 ' + width + ' ' + height + '" tabindex="0" role="img" aria-label="近 ' + n + ' 天请求与失败趋势，可用左右方向键逐日查看">' +
    grid + cols + bars + errLayer +
    '<line class="trend-base" x1="' + margin.l + '" x2="' + (margin.l + plotW) + '" y1="' + (margin.t + plotH) + '" y2="' + (margin.t + plotH) + '"/>' +
    tickLabels + xLabels +
    '</svg>';

  state.trendGeom = { n: n, margin: margin, band: band, daily: daily, last: n - 1, width: width };
  if (legendLine) legendLine.textContent = maxErr > 0 ? '失败数（线 · 右轴）' : '失败数（无）';
  let active = state.trendActive;
  if (!(active >= 0 && active < n)) active = n - 1;
  setTrendActive(active);

  const svgEl = host.querySelector('svg');
  if (svgEl) bindTrendEvents(svgEl, width, margin, band, n);

  if (typeof ResizeObserver !== 'undefined') {
    let observedWidth = measured || width;
    state.trendRO = new ResizeObserver(function (entries) {
      const w = Math.round(entries[0].contentRect.width);
      if (w > 0 && Math.abs(w - observedWidth) > 2) {
        observedWidth = w;
        buildTrendChart();
      }
    });
    state.trendRO.observe(host);
  }
}

/* ---------- 访客趋势图（自绘 SVG，复用请求趋势的样式） ---------- */

function setVisitorActive(index) {
  const host = $('#visitorChart');
  const geom = state.visitorGeom;
  if (!host || !geom) return;
  const idx = Math.max(0, Math.min(geom.n - 1, index));
  state.visitorActive = idx;
  $$('.trend-col', host).forEach(function (el) {
    el.classList.toggle('is-active', Number(el.dataset.i) === idx);
  });
  $$('.trend-bar', host).forEach(function (el) {
    el.classList.toggle('is-active', Number(el.dataset.i) === idx);
  });
  $$('.visitor-dot', host).forEach(function (el) {
    el.classList.toggle('is-active', Number(el.dataset.i) === idx);
  });
  const d = geom.daily[idx] || {};
  const readout = $('#visitorReadout');
  if (readout) {
    readout.textContent = fmtDay(d.day) + ' │ 访客 ' + fmtNum(d.visitors) +
      ' │ 访问 ' + fmtNum(d.visits) + ' │ 使用用户 ' + fmtNum(d.toolUsers);
  }
}

function bindVisitorEvents(svgEl, width, margin, band, n) {
  function indexAt(clientX) {
    const rect = svgEl.getBoundingClientRect();
    if (!rect.width) return null;
    const x = (clientX - rect.left) * (width / rect.width);
    const i = Math.floor((x - margin.l) / band);
    return Math.max(0, Math.min(n - 1, i));
  }
  svgEl.addEventListener('pointermove', function (event) {
    const i = indexAt(event.clientX);
    if (i !== null) setVisitorActive(i);
  });
  svgEl.addEventListener('pointerdown', function (event) {
    const i = indexAt(event.clientX);
    if (i !== null) setVisitorActive(i);
  });
  svgEl.addEventListener('pointerleave', function () {
    if (state.visitorGeom) setVisitorActive(state.visitorGeom.last);
  });
  svgEl.addEventListener('blur', function () {
    if (state.visitorGeom) setVisitorActive(state.visitorGeom.last);
  });
  svgEl.addEventListener('keydown', function (event) {
    let i = state.visitorActive;
    if (event.key === 'ArrowLeft') i -= 1;
    else if (event.key === 'ArrowRight') i += 1;
    else if (event.key === 'Home') i = 0;
    else if (event.key === 'End') i = n - 1;
    else return;
    event.preventDefault();
    setVisitorActive(i);
  });
}

function buildVisitorChart() {
  const host = $('#visitorChart');
  if (!host || !host.isConnected || !state.stats) return;
  if (state.visitorRO) {
    state.visitorRO.disconnect();
    state.visitorRO = null;
  }
  const daily = normalizeVisitors(state.stats.visitors).daily;
  const n = daily.length;
  const measured = Math.round(host.clientWidth || 0);
  const width = Math.max(280, measured || 640);
  const narrow = width < 560;
  const height = narrow ? 200 : 236;
  const margin = { l: narrow ? 32 : 44, r: narrow ? 27 : 40, t: 18, b: 28 };
  const plotW = Math.max(20, width - margin.l - margin.r);
  const plotH = Math.max(40, height - margin.t - margin.b);
  const readout = $('#visitorReadout');
  const legendLine = $('#visitorLegendLine');
  if (!n) {
    host.innerHTML = '<p class="ef-empty">暂无每日访客数据。</p>';
    if (readout) readout.textContent = '暂无访客数据';
    if (legendLine) legendLine.textContent = '访问次数（无）';
    state.visitorGeom = null;
    return;
  }
  const maxVisitors = daily.reduce(function (mx, d) { return Math.max(mx, num(d && d.visitors)); }, 0);
  const maxVisits = daily.reduce(function (mx, d) { return Math.max(mx, num(d && d.visits)); }, 0);

  if (maxVisitors === 0 && maxVisits === 0) {
    host.innerHTML = '<svg class="trend-svg" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="近 ' + n + ' 天没有访客记录">' +
      '<line class="trend-base" x1="' + margin.l + '" x2="' + (margin.l + plotW) + '" y1="' + (margin.t + plotH) + '" y2="' + (margin.t + plotH) + '"/>' +
      '<text class="trend-none" x="' + (margin.l + plotW / 2) + '" y="' + (margin.t + plotH / 2 + 4) + '" text-anchor="middle">这段时间还没有访客记录。</text>' +
      '</svg>';
    if (readout) readout.textContent = '暂无访客数据';
    if (legendLine) legendLine.textContent = '访问次数（无）';
    state.visitorGeom = null;
    return;
  }

  const visitorAxis = niceAxis(maxVisitors);
  const visitAxis = maxVisits > 0 ? niceAxis(maxVisits) : null;
  const band = plotW / n;
  function yOf(value, axis) {
    return margin.t + plotH - (axis.max > 0 ? Math.max(0, Math.min(1, value / axis.max)) : 0) * plotH;
  }
  function cxOf(i) {
    return margin.l + i * band + band / 2;
  }

  let grid = '';
  let tickLabels = '';
  for (let k = 0; k < visitorAxis.ticks.length; k += 1) {
    const value = visitorAxis.ticks[k];
    const yy = yOf(value, visitorAxis);
    if (k > 0) {
      grid += '<line class="trend-grid" x1="' + margin.l + '" x2="' + (margin.l + plotW) + '" y1="' + yy.toFixed(1) + '" y2="' + yy.toFixed(1) + '"/>';
    }
    tickLabels += '<text class="trend-tick" x="' + (margin.l - 6) + '" y="' + (yy + 3.5).toFixed(1) + '" text-anchor="end">' + compactNum(value) + '</text>';
    if (visitAxis) {
      tickLabels += '<text class="trend-tick" x="' + (margin.l + plotW + 6) + '" y="' + (yy + 3.5).toFixed(1) + '" text-anchor="start">' + compactNum(visitAxis.ticks[k]) + '</text>';
    }
  }

  const barW = Math.max(3, Math.min(narrow ? 14 : 24, band * 0.5));
  let cols = '';
  let bars = '';
  let dots = '';
  const points = [];
  for (let i = 0; i < n; i += 1) {
    const d = daily[i] || {};
    const visitors = num(d.visitors);
    const visits = num(d.visits);
    const cxp = cxOf(i);
    cols += '<rect class="trend-col" data-i="' + i + '" x="' + (margin.l + i * band).toFixed(2) + '" y="' + margin.t + '" width="' + band.toFixed(2) + '" height="' + plotH + '"/>';
    if (visitors > 0) {
      const bh = Math.max(2, (visitors / visitorAxis.max) * plotH);
      bars += '<rect class="trend-bar" data-i="' + i + '" x="' + (cxp - barW / 2).toFixed(2) + '" y="' + (margin.t + plotH - bh).toFixed(2) + '" width="' + barW.toFixed(2) + '" height="' + bh.toFixed(2) + '"/>';
    }
    if (visitAxis) {
      const vy = yOf(visits, visitAxis);
      points.push(cxp.toFixed(2) + ',' + vy.toFixed(2));
      dots += '<circle class="visitor-dot" data-i="' + i + '" cx="' + cxp.toFixed(2) + '" cy="' + vy.toFixed(2) + '" r="2"/>';
    }
  }

  let xLabels = '';
  const maxLabels = Math.max(2, Math.floor(plotW / (narrow ? 46 : 62)));
  const stepDays = Math.max(1, Math.ceil(n / maxLabels));
  const labelSet = {};
  for (let i = 0; i < n; i += stepDays) labelSet[i] = true;
  labelSet[n - 1] = true;
  Object.keys(labelSet).forEach(function (key) {
    const i = Number(key);
    if (i !== n - 1 && (n - 1 - i) < stepDays * 0.6) delete labelSet[i];
  });
  Object.keys(labelSet).forEach(function (key) {
    const i = Number(key);
    xLabels += '<text class="trend-tick" x="' + cxOf(i).toFixed(1) + '" y="' + (height - 8) + '" text-anchor="middle">' + esc(fmtShortDay(daily[i] && daily[i].day)) + '</text>';
  });

  const visitLayer = visitAxis
    ? '<polyline class="visitor-line" points="' + points.join(' ') + '"/>' + dots
    : '';

  host.innerHTML = '<svg class="trend-svg" viewBox="0 0 ' + width + ' ' + height + '" tabindex="0" role="img" aria-label="近 ' + n + ' 天访客与访问次数趋势，可用左右方向键逐日查看">' +
    grid + cols + bars + visitLayer +
    '<line class="trend-base" x1="' + margin.l + '" x2="' + (margin.l + plotW) + '" y1="' + (margin.t + plotH) + '" y2="' + (margin.t + plotH) + '"/>' +
    tickLabels + xLabels +
    '</svg>';

  state.visitorGeom = { n: n, margin: margin, band: band, daily: daily, last: n - 1, width: width };
  if (legendLine) legendLine.textContent = visitAxis ? '访问次数（线 · 右轴）' : '访问次数（无）';
  let active = state.visitorActive;
  if (!(active >= 0 && active < n)) active = n - 1;
  setVisitorActive(active);

  const svgEl = host.querySelector('svg');
  if (svgEl) bindVisitorEvents(svgEl, width, margin, band, n);

  if (typeof ResizeObserver !== 'undefined') {
    let observedWidth = measured || width;
    state.visitorRO = new ResizeObserver(function (entries) {
      const w = Math.round(entries[0].contentRect.width);
      if (w > 0 && Math.abs(w - observedWidth) > 2) {
        observedWidth = w;
        buildVisitorChart();
      }
    });
    state.visitorRO.observe(host);
  }
}

/* ---------- 账号 ---------- */

function hideAccLoadError() {
  const wrap = $('#accLoadErrorWrap');
  if (wrap) wrap.hidden = true;
}
function showAccLoadError(message) {
  const wrap = $('#accLoadErrorWrap');
  const text = $('#accLoadError');
  if (text) text.textContent = message;
  if (wrap) wrap.hidden = false;
}
function showAccNotice(message, flag) {
  showNotice($('#accNotice'), message, flag || '注意');
}
function hideAccNotice() {
  hideNotice($('#accNotice'));
}

function updateNavCount() {
  const badge = $('#navAccCount');
  if (!badge) return;
  if (!state.accounts) {
    badge.hidden = true;
    return;
  }
  const total = (state.accounts.netease || []).length + (state.accounts.bilibili || []).length;
  badge.textContent = String(total);
  badge.hidden = total === 0;
}

function findAccount(service, id) {
  if (!state.accounts || !Array.isArray(state.accounts[service])) return null;
  return state.accounts[service].filter(function (a) { return String(a && a.id) === String(id); })[0] || null;
}

function loadingRows(label) {
  return '<div class="load-block"><div class="ef-progress is-unknown" role="progressbar" aria-label="' + esc(label) + '">' +
    '<span class="ef-eyebrow slash">Loading</span><span class="ef-field">' + esc(label) + '</span><i></i></div></div>';
}

function accountRowHtml(service, account) {
  const a = account || {};
  const isNetease = service === 'netease';
  const states = [];
  if (a.isDefault) states.push('<span class="ef-state" title="默认账号">默认</span>');
  states.push(a.enabled ? '<span class="ef-state">已启用</span>' : '<span class="ef-state is-draft">已停用</span>');
  if (a.verifyOk === true) {
    states.push('<span class="ef-state" title="' + esc(a.verifyMessage || '验证通过') + '">验证通过</span>');
  } else if (a.verifyOk === false) {
    states.push('<span class="ef-state is-alert" title="' + esc(a.verifyMessage || '验证失败') + '">验证失败</span>');
  } else {
    states.push('<span class="ef-state is-draft">未验证</span>');
  }

  const meta = [];
  if (isNetease) {
    if (a.uid !== undefined && a.uid !== null && a.uid !== '') meta.push('<span>UID ' + esc(a.uid) + '</span>');
  } else if (a.mid !== undefined && a.mid !== null && a.mid !== '') {
    meta.push('<span>MID ' + esc(a.mid) + '</span>');
  }
  if (a.vipLabel) meta.push('<span>' + esc(a.vipLabel) + '</span>');
  if (a.level !== undefined && a.level !== null && a.level !== '') meta.push('<span>Lv.' + esc(a.level) + '</span>');
  if (a.cookiePreview) meta.push('<span><code class="acc-cookie">' + esc(a.cookiePreview) + '</code></span>');
  if (a.lastVerifiedAt) meta.push('<span>上次验证 ' + esc(fmtDateTime(a.lastVerifiedAt)) + '</span>');
  else meta.push('<span>尚未验证</span>');
  if (a.lastUsedAt) meta.push('<span>最近使用 ' + esc(fmtDateTime(a.lastUsedAt)) + '</span>');

  const id = esc(a.id);
  const name = esc(a.name || '未命名账号');
  const verifyMessage = a.verifyOk === false && a.verifyMessage
    ? '<p class="acc-verify-msg">' + esc(a.verifyMessage) + '</p>'
    : '';

  return '<li data-service="' + service + '" data-id="' + id + '">' +
    '<div class="acc-main">' +
      '<div class="acc-title"><b class="acc-name">' + name + '</b>' + states.join('') + '</div>' +
      '<div class="meta acc-meta">' + meta.join('') + '</div>' +
      verifyMessage +
    '</div>' +
    '<div class="acts acc-acts">' +
      (!a.isDefault ? '<button class="ef-btn small" type="button" data-acc-act="default">设为默认</button>' : '') +
      '<button class="ef-btn small" type="button" data-acc-act="verify">验证</button>' +
      '<button class="ef-btn small" type="button" data-acc-act="toggle">' + (a.enabled ? '停用' : '启用') + '</button>' +
      '<button class="ef-btn small" type="button" data-acc-act="rename">重命名</button>' +
      '<button class="ef-btn small danger" type="button" data-acc-act="delete">删除</button>' +
    '</div>' +
    '</li>';
}

function renderAccountLists() {
  ['netease', 'bilibili'].forEach(function (service) {
    const listEl = $('#list-' + service);
    const countEl = $('#count-' + service);
    if (!listEl || !countEl) return;
    if (!state.accounts) {
      countEl.textContent = state.accountsLoading ? '读取中' : '未读取';
      listEl.innerHTML = state.accountsLoading
        ? loadingRows('正在读取' + ACCOUNT_SP[service] + '账号')
        : '<p class="ef-empty acc-empty-note">账号列表还没有读取，点击上方的「重试读取」。</p>';
      return;
    }
    const list = Array.isArray(state.accounts[service]) ? state.accounts[service] : [];
    countEl.textContent = list.length + ' 个账号';
    if (!list.length) {
      listEl.innerHTML = '<p class="ef-empty acc-empty-note">还没有添加' + ACCOUNT_SP[service] +
        '账号。在下方粘贴 Cookie，或点「扫码添加」登录后，账号会出现在这里。</p>';
      return;
    }
    listEl.innerHTML = '<ul class="ef-rows acc-rows">' +
      list.map(function (account) { return accountRowHtml(service, account); }).join('') +
      '</ul>';
  });
  updateNavCount();
  updateServiceStatus();
}

async function loadAccounts() {
  if (!state.authenticated) return;
  const gen = authGen;
  const seq = ++seqAccounts;
  const hadData = !!state.accounts;
  state.accountsLoading = true;
  state.accountsError = '';
  hideAccLoadError();
  if (!hadData) renderAccountLists();
  try {
    const data = await api('/api/admin/accounts');
    if (seq !== seqAccounts || gen !== authGen) return;
    state.accounts = {
      netease: Array.isArray(data && data.netease) ? data.netease : [],
      bilibili: Array.isArray(data && data.bilibili) ? data.bilibili : []
    };
    state.accountsError = '';
  } catch (err) {
    if (seq !== seqAccounts || gen !== authGen) return;
    state.accountsError = (err && err.message) || '读取账号失败。';
  } finally {
    if (seq === seqAccounts && gen === authGen) {
      state.accountsLoading = false;
      if (state.accountsError) showAccLoadError(state.accountsError);
      else hideAccLoadError();
      renderAccountLists();
    }
  }
}

function openConfirm(service, account) {
  pendingDelete = { service: service, id: account.id, name: account.name || '账号' };
  const title = $('#confirmTitle');
  const text = $('#confirmText');
  const notice = $('#confirmNotice');
  const button = $('#confirmDelete');
  const dialog = $('#confirmDialog');
  if (title) title.textContent = '删除「' + (account.name || '未命名账号') + '」？';
  if (text) {
    text.textContent = '删除后，这个' + ACCOUNT_SP[service] + '账号的 Cookie 会从 Worker 的 KV 中移除，不能恢复。' +
      (account.isDefault ? '它当前是默认账号，删除后会自动改用其它已启用的账号。' : '');
  }
  hideNotice(notice);
  if (button) button.removeAttribute('aria-busy');
  if (dialog && !dialog.open) dialog.showModal();
}

async function onConfirmDelete() {
  if (!pendingDelete) return;
  const button = $('#confirmDelete');
  const notice = $('#confirmNotice');
  if (button.getAttribute('aria-busy') === 'true') return;
  hideNotice(notice);
  button.setAttribute('aria-busy', 'true');
  const target = pendingDelete;
  try {
    await api('/api/admin/accounts/' + target.service + '/' + encodeURIComponent(target.id), { method: 'DELETE' });
    pendingDelete = null;
    const dialog = $('#confirmDialog');
    if (dialog && dialog.open) await closeDialog(dialog);
    hideAccNotice();
    toast('已删除账号：' + target.name);
    await loadAccounts();
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      showNotice(notice, (err && err.message) || '删除失败，请重试。', '出错');
    }
    if (button.isConnected) button.removeAttribute('aria-busy');
  }
}

function openRename(service, account) {
  pendingRename = { service: service, id: account.id, name: account.name || '' };
  const title = $('#renameTitle');
  const input = $('#renameInput');
  const dialog = $('#renameDialog');
  const submit = $('#renameForm').querySelector('button[type="submit"]');
  if (title) title.textContent = '重命名' + ACCOUNT_SP[service] + '账号';
  if (input) input.value = account.name || '';
  hideNotice($('#renameNotice'));
  if (submit) submit.removeAttribute('aria-busy');
  if (dialog && !dialog.open) dialog.showModal();
  setTimeout(function () {
    if (!input) return;
    try {
      input.focus();
      input.select();
    } catch (err) {
      /* 忽略 */
    }
  }, 40);
}

async function onRenameSubmit(event) {
  event.preventDefault();
  if (!pendingRename) return;
  const input = $('#renameInput');
  const notice = $('#renameNotice');
  const submit = $('#renameForm').querySelector('button[type="submit"]');
  const name = input ? input.value.trim() : '';
  hideNotice(notice);
  if (!name) {
    showNotice(notice, '请输入新的显示名称。', '提示');
    if (input) input.focus();
    return;
  }
  if (name.length > 40) {
    showNotice(notice, '名称最多 40 个字符。', '出错');
    if (input) input.focus();
    return;
  }
  if (submit.getAttribute('aria-busy') === 'true') return;
  submit.setAttribute('aria-busy', 'true');
  const target = pendingRename;
  try {
    await api('/api/admin/accounts/' + target.service + '/' + encodeURIComponent(target.id) + '/rename', {
      method: 'POST',
      body: { name: name }
    });
    pendingRename = null;
    const dialog = $('#renameDialog');
    if (dialog && dialog.open) await closeDialog(dialog);
    hideAccNotice();
    toast('已重命名为「' + name + '」');
    await loadAccounts();
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      showNotice(notice, (err && err.message) || '重命名失败，请重试。', '出错');
    }
    if (submit.isConnected) submit.removeAttribute('aria-busy');
  }
}

async function onAccClick(event) {
  const target = event.target;
  if (!target || !target.closest) return;
  const qrButton = target.closest('[data-qr]');
  if (qrButton) {
    openQr(qrButton.dataset.qr);
    return;
  }
  const button = target.closest('[data-acc-act]');
  if (!button) return;
  const row = button.closest('li[data-id]');
  if (!row) return;
  const service = row.dataset.service;
  const id = row.dataset.id;
  const account = findAccount(service, id);
  if (!account) return;
  const action = button.dataset.accAct;
  if (action === 'delete') {
    openConfirm(service, account);
    return;
  }
  if (action === 'rename') {
    openRename(service, account);
    return;
  }
  const busyKey = action + ':' + service + ':' + id;
  if (state.busy.has(busyKey)) return;
  state.busy.add(busyKey);
  button.setAttribute('aria-busy', 'true');
  const base = '/api/admin/accounts/' + service + '/' + encodeURIComponent(id);
  try {
    if (action === 'default') {
      await api(base + '/default', { method: 'POST' });
      hideAccNotice();
      toast('已将「' + (account.name || '账号') + '」设为默认');
      await loadAccounts();
    } else if (action === 'toggle') {
      const enabled = !account.enabled;
      await api(base + '/toggle', { method: 'POST', body: { enabled: enabled } });
      hideAccNotice();
      toast(enabled ? '已启用「' + (account.name || '账号') + '」' : '已停用「' + (account.name || '账号') + '」');
      await loadAccounts();
    } else if (action === 'verify') {
      const result = await api(base + '/verify', { method: 'POST' });
      const passed = !!(result && result.ok);
      await loadAccounts();
      if (passed) {
        hideAccNotice();
        toast('验证通过' + (result && result.message ? '：' + result.message : ''));
      } else {
        showAccNotice('「' + (account.name || '账号') + '」验证未通过' +
          (result && result.message ? '：' + result.message : '。'), '注意');
      }
    }
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      showAccNotice((err && err.message) || '操作失败，请重试。', '出错');
    }
  } finally {
    state.busy.delete(busyKey);
    if (button.isConnected) button.removeAttribute('aria-busy');
  }
}

async function onAccSubmit(event) {
  const form = event.target && event.target.closest ? event.target.closest('form.acc-add') : null;
  if (!form) return;
  event.preventDefault();
  const service = form.dataset.service;
  const cookieEl = form.querySelector('[name="cookie"]');
  const nameEl = form.querySelector('[name="name"]');
  const notice = form.querySelector('.ef-notice');
  const submit = form.querySelector('button[type="submit"]');
  const cookie = cookieEl ? cookieEl.value.trim() : '';
  const name = nameEl ? nameEl.value.trim() : '';
  hideNotice(notice);
  if (!cookie) {
    showNotice(notice, '请先粘贴 Cookie，或点「扫码添加」登录。', '提示');
    if (cookieEl) cookieEl.focus();
    return;
  }
  if (submit && submit.getAttribute('aria-busy') === 'true') return;
  if (submit) submit.setAttribute('aria-busy', 'true');
  try {
    const body = { cookie: cookie };
    if (name) body.name = name;
    const account = await api('/api/admin/accounts/' + service, { method: 'POST', body: body });
    if (cookieEl) cookieEl.value = '';
    if (nameEl) nameEl.value = '';
    hideAccNotice();
    toast('已添加账号：' + ((account && account.name) || ACCOUNT_LABEL[service]));
    await loadAccounts();
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      showNotice(notice, (err && err.message) || '添加失败，请检查 Cookie 后重试。', '出错');
    }
  } finally {
    if (submit && submit.isConnected) submit.removeAttribute('aria-busy');
  }
}

/* ---------- 扫码登录 ---------- */

// B 站扫码方式：tv = TV 端二维码（默认，双登：同写 TV 会话与网页 Cookie）；web = 只写网页 Cookie。
function qrModeOf(service, mode) {
  if (service !== 'bilibili') return '';
  return mode === 'web' ? 'web' : 'tv';
}

// 同步扫码方式按钮与 TV 会话状态（仅 B 站显示）。
function syncQrModeUi() {
  const row = $('#qrModeRow');
  const isBili = !!qr && qr.service === 'bilibili';
  if (row) row.hidden = !isBili;
  if (!isBili) return;
  const nodes = document.querySelectorAll('[data-qr-mode]');
  for (let i = 0; i < nodes.length; i += 1) {
    const btn = nodes[i];
    btn.setAttribute('aria-pressed', btn.getAttribute('data-qr-mode') === qr.mode ? 'true' : 'false');
  }
}

// TV 会话摘要（只读：后端绝不回显 access_key）。
async function loadBiliTvStatus() {
  const el = $('#qrTvStatus');
  if (!el) return;
  el.textContent = 'TV 会话：读取中…';
  try {
    const data = await api('/api/admin/bilibili-tv/status');
    if (data && data.loggedIn) {
      const bits = ['已登录'];
      if (data.uname) bits.push(data.uname);
      if (data.vipLabel) bits.push(data.vipLabel);
      if (data.expiresAt) bits.push('有效期至 ' + fmtDateTime(data.expiresAt));
      el.textContent = 'TV 会话：' + bits.join(' · ');
    } else {
      el.textContent = 'TV 会话：未登录（去水印解析会用内置游客 access_key，最高 1080P）';
    }
  } catch (err) {
    if (err && err.code === 'unauthorized') return;
    el.textContent = 'TV 会话：读取失败（' + ((err && err.message) || '未知错误') + '）';
  }
}

function setQrState(text, kind) {
  const el = $('#qrState');
  if (!el) return;
  el.textContent = text;
  el.className = 'qr-state ef-state' + (kind ? ' ' + kind : '');
}

function clearQrTimers(q) {
  if (!q) return;
  if (q.pollTimer) clearTimeout(q.pollTimer);
  if (q.tickTimer) clearInterval(q.tickTimer);
  q.pollTimer = 0;
  q.tickTimer = 0;
}

function stopQr() {
  if (!qr) return;
  qr.active = false;
  clearQrTimers(qr);
  qr.key = '';
  qr.seq += 1;
}

function expireQr(q, seq, message) {
  if (!qr || qr !== q || q.seq !== seq) return;
  q.active = false;
  clearQrTimers(q);
  setQrState('二维码已过期', 'is-alert');
  const count = $('#qrCount');
  if (count) count.textContent = '已过期';
  showNotice($('#qrNotice'), message || '二维码已过期，请点击「重新生成」。', '注意');
  const refresh = $('#qrRefresh');
  if (refresh) refresh.disabled = false;
}

function startQrTicker(q, seq) {
  if (q.tickTimer) clearInterval(q.tickTimer);
  function tick() {
    if (!qr || qr !== q || q.seq !== seq || !q.active) return;
    const left = Math.max(0, Math.ceil((q.expiresAt - Date.now()) / 1000));
    const count = $('#qrCount');
    if (count) count.textContent = left > 0 ? '剩余 ' + left + ' 秒' : '已过期';
    if (left <= 0) expireQr(q, seq, '二维码已过期，请点击「重新生成」。');
  }
  tick();
  q.tickTimer = setInterval(tick, 1000);
}

async function pollQr(q, seq) {
  if (!qr || qr !== q || q.seq !== seq || !q.active || !q.key) return;
  try {
    const pollQuery = '?key=' + encodeURIComponent(q.key) + (q.mode ? '&mode=' + encodeURIComponent(q.mode) : '');
    const data = await api('/api/admin/qr/' + q.service + '/poll' + pollQuery);
    if (!qr || qr !== q || q.seq !== seq || !q.active) return;
    const status = data && data.state;
    if (status === 'success') {
      q.active = false;
      clearQrTimers(q);
      setQrState(data && data.tv ? '登录成功（双登）' : '登录成功', '');
      const count = $('#qrCount');
      if (count) count.textContent = '已完成';
      const refresh = $('#qrRefresh');
      if (refresh) refresh.disabled = true;
      // 双登结果：TV 二维码成功时后端同时写了 TV 会话与网页 Cookie，这里展示 TV 摘要。
      const tv = (data && data.tv) || null;
      if (tv) {
        const bits = ['TV 会话已写入'];
        if (tv.uname) bits.push(tv.uname);
        if (tv.vipLabel) bits.push(tv.vipLabel);
        if (tv.verified) bits.push('已认证');
        if (tv.expiresAt) bits.push('有效期至 ' + fmtDateTime(tv.expiresAt));
        showNotice($('#qrNotice'), bits.join(' · ') + '；网页端 Cookie 也已保存为默认账号。', '双登');
      } else {
        hideNotice($('#qrNotice'));
      }
      const account = (data && data.account) || {};
      toast('账号已添加：' + (account.name || ACCOUNT_LABEL[q.service]));
      await loadAccounts();
      if (q.service === 'bilibili') loadBiliTvStatus();
      const dialog = $('#qrDialog');
      setTimeout(function () {
        if (qr === q && dialog && dialog.open) closeDialog(dialog);
      }, tv ? 1800 : 650);
      return;
    }
    if (status === 'scanned') {
      setQrState((data && data.message) || '已扫码，请在手机上确认', 'is-alert');
    } else if (status === 'waiting') {
      setQrState((data && data.message) || '等待扫码', 'is-draft');
    } else if (status === 'expired') {
      expireQr(q, seq, (data && data.message) || '二维码已过期，请点击「重新生成」。');
      return;
    } else {
      q.active = false;
      clearQrTimers(q);
      setQrState('登录失败', 'is-alert');
      showNotice($('#qrNotice'), (data && data.message) || '扫码登录失败，请重新生成二维码。', '出错');
      const refresh = $('#qrRefresh');
      if (refresh) refresh.disabled = false;
      return;
    }
    if (qr === q && q.seq === seq && q.active) {
      q.pollTimer = setTimeout(function () { pollQr(q, seq); }, 2000);
    }
  } catch (err) {
    if (!qr || qr !== q || q.seq !== seq) return;
    if (err && err.code === 'unauthorized') return;
    q.active = false;
    clearQrTimers(q);
    setQrState('轮询失败', 'is-alert');
    showNotice($('#qrNotice'), (err && err.message) || '无法查询扫码状态，请点击「重新生成」。', '出错');
    const refresh = $('#qrRefresh');
    if (refresh) refresh.disabled = false;
  }
}

async function startQr(seq) {
  const q = qr;
  if (!q || q.seq !== seq) return;
  q.active = true;
  q.key = '';
  try {
    // mode 只在 B 站上带：缺省 tv（TV 端二维码，双登）；web 才显式要求网页二维码。
    const createQuery = q.mode ? '?mode=' + encodeURIComponent(q.mode) : '';
    const data = await api('/api/admin/qr/' + q.service + '/create' + createQuery, { method: 'POST' });
    if (!qr || qr !== q || q.seq !== seq || !q.active) return;
    q.key = data && data.key ? String(data.key) : '';
    if (!q.key) throw new Error('服务端没有返回二维码 key。');
    q.expiresAt = Date.now() + (num(data && data.expiresIn) || 200) * 1000;
    const box = $('#qrBox');
    if (box) {
      if (data && data.qrSvg) box.innerHTML = data.qrSvg;
      else if (data && data.url) box.innerHTML = '<a class="ef-btn small" href="' + esc(data.url) + '" target="_blank" rel="noopener">打开登录页</a>';
      else box.innerHTML = '<p class="ef-empty">服务端没有返回二维码图像。</p>';
    }
    const refresh = $('#qrRefresh');
    if (refresh) refresh.disabled = false;
    setQrState('等待扫码', 'is-draft');
    startQrTicker(q, seq);
    pollQr(q, seq);
  } catch (err) {
    if (!qr || qr !== q || q.seq !== seq) return;
    if (err && err.code === 'unauthorized') return;
    q.active = false;
    clearQrTimers(q);
    setQrState('二维码申请失败', 'is-alert');
    const failedCount = $('#qrCount');
    if (failedCount) failedCount.textContent = '未生成';
    showNotice($('#qrNotice'), (err && err.message) || '无法申请二维码，请稍后重试。', '出错');
    const box = $('#qrBox');
    if (box) box.innerHTML = '<p class="ef-empty">暂时无法显示二维码。</p>';
    const refresh = $('#qrRefresh');
    if (refresh) refresh.disabled = false;
  }
}

function restartQr() {
  if (!qr) return;
  const q = qr;
  q.active = false;
  clearQrTimers(q);
  q.key = '';
  q.seq += 1;
  q.active = true;
  hideNotice($('#qrNotice'));
  const box = $('#qrBox');
  if (box) box.innerHTML = '';
  const count = $('#qrCount');
  if (count) count.textContent = '剩余 -- 秒';
  const refresh = $('#qrRefresh');
  if (refresh) refresh.disabled = true;
  setQrState('正在申请二维码…', 'is-draft');
  startQr(q.seq);
}

function openQr(service, mode) {
  const dialog = $('#qrDialog');
  if (!dialog) return;
  stopQr();
  qr = { service: service, mode: qrModeOf(service, mode), key: '', seq: 0, active: true, expiresAt: 0, pollTimer: 0, tickTimer: 0 };
  const title = $('#qrTitle');
  if (title) title.textContent = '扫码添加' + ACCOUNT_SP[service] + '账号';
  hideNotice($('#qrNotice'));
  const box = $('#qrBox');
  if (box) box.innerHTML = '';
  const count = $('#qrCount');
  if (count) count.textContent = '剩余 -- 秒';
  const refresh = $('#qrRefresh');
  if (refresh) refresh.disabled = true;
  syncQrModeUi();
  if (qr.mode) loadBiliTvStatus();
  setQrState('正在申请二维码…', 'is-draft');
  if (!dialog.open) dialog.showModal();
  qr.seq += 1;
  startQr(qr.seq);
}

/* ---------- 设置 ---------- */

function hideSettingsLoadError() {
  const wrap = $('#settingsLoadErrorWrap');
  if (wrap) wrap.hidden = true;
}
function showSettingsLoadError(message) {
  const wrap = $('#settingsLoadErrorWrap');
  const text = $('#settingsLoadError');
  if (text) text.textContent = message;
  if (wrap) wrap.hidden = false;
}

function setSettingsControlsDisabled(disabled) {
  ['#settingsFieldset', '#settingsFieldsetBili', '#apiFieldset'].forEach(function (sel) {
    const el = $(sel);
    if (el) el.disabled = !!disabled;
  });
  ['#settingsSave', '#settingsReset'].forEach(function (sel) {
    const el = $(sel);
    if (el) el.disabled = !!disabled;
  });
}

function hideAnnouncementLoadError() {
  const wrap = $('#annLoadErrorWrap');
  if (wrap) wrap.hidden = true;
}
function showAnnouncementLoadError(message) {
  const wrap = $('#annLoadErrorWrap');
  const text = $('#annLoadError');
  if (text) text.textContent = message;
  if (wrap) wrap.hidden = false;
}
function setAnnouncementControlsDisabled(disabled) {
  const fieldset = $('#announcementFieldset');
  if (fieldset) fieldset.disabled = !!disabled;
  ['#annPublish', '#annWithdraw'].forEach(function (sel) {
    const el = $(sel);
    if (el) el.disabled = !!disabled;
  });
}
function updateAnnouncementPreview() {
  const titleEl = $('#annTitleInput');
  const contentEl = $('#annContentInput');
  const title = titleEl ? String(titleEl.value || '').trim() : '';
  const content = contentEl ? String(contentEl.value || '').trim() : '';
  const previewTitle = $('#annPreviewTitleText');
  const previewBody = $('#annPreviewBody');
  if (previewTitle) previewTitle.textContent = title || '公告标题';
  if (previewBody) previewBody.textContent = content || '公告正文会显示在这里。';
}
function fillAnnouncementForm(settings) {
  const form = $('#announcementForm');
  if (!form || !settings) return;
  const ann = settings.announcement && typeof settings.announcement === 'object' ? settings.announcement : {};
  const titleEl = $('#annTitleInput');
  const contentEl = $('#annContentInput');
  if (titleEl) titleEl.value = typeof ann.title === 'string' ? ann.title : '';
  if (contentEl) contentEl.value = typeof ann.content === 'string' ? ann.content : '';
  const active = ann.active === true;
  const hasText = !!(String(ann.title || '').trim() || String(ann.content || '').trim());
  const status = $('#annStatus');
  if (status) status.textContent = active ? '当前：已发布（用户进入工作台会看到弹窗）' : (hasText ? '当前：已下线（用户不会看到弹窗）' : '当前：未发布');
  const updated = $('#annUpdated');
  if (updated) {
    if (ann.updatedAt) { updated.textContent = '更新 ' + fmtTs(ann.updatedAt); updated.hidden = false; }
    else updated.hidden = true;
  }
  const meta = $('#annPreviewMeta');
  if (meta) {
    const parts = [active ? '已发布' : (hasText ? '已下线' : '未发布')];
    if (ann.updatedAt) parts.push('更新 ' + fmtTs(ann.updatedAt));
    meta.textContent = parts.join(' · ');
  }
  const fieldset = $('#announcementFieldset');
  if (fieldset) fieldset.disabled = false;
  const publish = $('#annPublish');
  if (publish) publish.disabled = false;
  const withdraw = $('#annWithdraw');
  if (withdraw) withdraw.disabled = !active;
  const loading = $('#annLoading');
  if (loading) loading.hidden = true;
  updateAnnouncementPreview();
}

/* ---------- API 代理（中转）与平台路由 ---------- */

const API_PLATFORMS = [
  { key: 'bilibili', label: 'B 站', suffix: 'Bilibili' },
  { key: 'netease', label: '网易云', suffix: 'Netease' }
];
const API_NODE_TYPE_LABEL = { relay: '中转 relay', direct: '直连 direct' };
const API_MAX_PROXIES = 8;
const API_MAX_ROUTE_NODES = 8;
const API_MAX_NAME = 40;
const API_MAX_URL = 300;
const API_MAX_SECRET = 200;

// 编辑中的副本：从服务端设置初始化，保存时整表提交（密钥走 keepSecret，不回显）。
let apiDraft = { proxies: [], routing: {} };

function apiEmptyRouting() {
  const routing = {};
  API_PLATFORMS.forEach(function (p) { routing[p.key] = []; });
  return routing;
}

function normalizeApiSettings(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const rawProxies = Array.isArray(data.proxies) ? data.proxies : [];
  const proxies = [];
  const ids = {};
  rawProxies.forEach(function (item) {
    const node = item && typeof item === 'object' ? item : {};
    const id = typeof node.id === 'string' ? node.id : '';
    proxies.push({
      id: id,
      name: typeof node.name === 'string' ? node.name : '',
      type: node.type === 'direct' ? 'direct' : 'relay',
      url: typeof node.url === 'string' ? node.url : '',
      secret: '',
      secretSet: node.secretSet === true,
      enabled: node.enabled !== false
    });
    if (id) ids[id] = true;
  });
  const rawRouting = data.routing && typeof data.routing === 'object' ? data.routing : {};
  const routing = apiEmptyRouting();
  API_PLATFORMS.forEach(function (p) {
    const chain = Array.isArray(rawRouting[p.key]) ? rawRouting[p.key] : [];
    chain.forEach(function (id) {
      if (typeof id === 'string' && id && ids[id] && routing[p.key].indexOf(id) === -1) routing[p.key].push(id);
    });
  });
  return { proxies: proxies, routing: routing };
}

function apiProxyLabel(node) {
  if (!node) return '未知节点';
  return String(node.name || '').trim() || node.id || '未命名节点';
}

function apiProxyRowHtml(node, index, total) {
  const isDirect = node.type === 'direct';
  const position = index + 1;
  const urlPlaceholder = isDirect ? '直连节点无需地址' : 'https://relay.example.com';
  const secretPlaceholder = node.secretSet ? '已设置（留空不变）' : '未设置';
  return '<tr data-api-row="' + index + '">' +
    '<td class="api-col-name"><input type="text" data-api-field="name" maxlength="' + API_MAX_NAME + '" autocomplete="off" value="' + esc(node.name) + '" aria-label="节点 ' + position + ' 名称"></td>' +
    '<td><select data-api-field="type" aria-label="节点 ' + position + ' 类型">' +
      '<option value="relay"' + (isDirect ? '' : ' selected') + '>中转 relay</option>' +
      '<option value="direct"' + (isDirect ? ' selected' : '') + '>直连 direct</option>' +
    '</select></td>' +
    '<td class="api-col-url"><input type="url" data-api-field="url" maxlength="' + API_MAX_URL + '" inputmode="url" autocomplete="off" spellcheck="false" placeholder="' + urlPlaceholder + '" value="' + esc(node.url) + '"' + (isDirect ? ' disabled' : '') + ' aria-label="节点 ' + position + ' 地址"></td>' +
    '<td class="api-col-secret"><input type="password" data-api-field="secret" maxlength="' + API_MAX_SECRET + '" autocomplete="new-password" placeholder="' + secretPlaceholder + '" value="' + esc(node.secret) + '" aria-label="节点 ' + position + ' 密钥"></td>' +
    '<td class="api-col-enabled"><input type="checkbox" data-api-field="enabled"' + (node.enabled !== false ? ' checked' : '') + ' aria-label="节点 ' + position + ' 启用"></td>' +
    '<td class="api-proxy-acts">' +
      '<button class="ef-btn small" type="button" data-api-act="proxy-up" data-index="' + index + '"' + (index === 0 ? ' disabled' : '') + ' title="上移" aria-label="节点 ' + position + ' 上移">↑</button>' +
      '<button class="ef-btn small" type="button" data-api-act="proxy-down" data-index="' + index + '"' + (index === total - 1 ? ' disabled' : '') + ' title="下移" aria-label="节点 ' + position + ' 下移">↓</button>' +
      '<button class="ef-btn small danger" type="button" data-api-act="proxy-remove" data-index="' + index + '" aria-label="删除节点 ' + position + '">删除</button>' +
    '</td>' +
  '</tr>';
}

function apiRouteRowHtml(platform, id, index, total, byId) {
  const node = byId[id] || { id: id, name: id, type: 'relay', enabled: true };
  const position = index + 1;
  const typeLabel = API_NODE_TYPE_LABEL[node.type] || '';
  const disabledNote = node.enabled === false ? ' · 已禁用（会被跳过）' : '';
  return '<li class="ef-setting" data-route-platform="' + platform + '" data-route-index="' + index + '">' +
    '<span><b>' + position + '. ' + esc(apiProxyLabel(node)) + '</b><small>id: ' + esc(id) + ' · ' + esc(typeLabel) + esc(disabledNote) + '</small></span>' +
    '<span class="api-proxy-acts">' +
      '<button class="ef-btn small" type="button" data-api-act="route-up" data-platform="' + platform + '" data-index="' + index + '"' + (index === 0 ? ' disabled' : '') + ' title="上移" aria-label="路由第 ' + position + ' 项上移">↑</button>' +
      '<button class="ef-btn small" type="button" data-api-act="route-down" data-platform="' + platform + '" data-index="' + index + '"' + (index === total - 1 ? ' disabled' : '') + ' title="下移" aria-label="路由第 ' + position + ' 项下移">↓</button>' +
      '<button class="ef-btn small danger" type="button" data-api-act="route-remove" data-platform="' + platform + '" data-index="' + index + '" aria-label="从路由移除第 ' + position + ' 项">移除</button>' +
    '</span>' +
  '</li>';
}

function renderApiSection() {
  const proxies = apiDraft.proxies || [];
  const byId = {};
  proxies.forEach(function (node) { if (node.id) byId[node.id] = node; });
  const tbody = $('#apiProxyRows');
  if (tbody) {
    let rows = '';
    proxies.forEach(function (node, index) { rows += apiProxyRowHtml(node, index, proxies.length); });
    if (!proxies.length) {
      rows = '<tr><td colspan="6" class="api-hint">还没有代理节点：点击「添加节点」新建；直连节点无需地址。</td></tr>';
    }
    tbody.innerHTML = rows;
  }
  const count = $('#apiProxyCount');
  if (count) count.textContent = '已配置 ' + proxies.length + ' / ' + API_MAX_PROXIES + ' 个节点';
  const add = $('#apiProxyAdd');
  if (add) add.disabled = proxies.length >= API_MAX_PROXIES;
  API_PLATFORMS.forEach(function (platform) {
    const chain = apiDraft.routing && apiDraft.routing[platform.key] ? apiDraft.routing[platform.key] : [];
    const list = $('#apiRoute' + platform.suffix);
    if (list) {
      let rows = '';
      chain.forEach(function (id, index) { rows += apiRouteRowHtml(platform.key, id, index, chain.length, byId); });
      if (!chain.length) rows = '<li class="api-route-empty">尚未配置节点：该平台解析直接走主 Worker 出口。</li>';
      list.innerHTML = rows;
    }
    const select = $('#apiRouteAdd' + platform.suffix);
    if (select) {
      let options = '';
      proxies.forEach(function (node) {
        if (!node.id || chain.indexOf(node.id) !== -1) return;
        options += '<option value="' + esc(node.id) + '">' + esc(apiProxyLabel(node) + '（' + node.id + '）') + '</option>';
      });
      const empty = chain.length >= API_MAX_ROUTE_NODES || !options;
      select.innerHTML = options || '<option value="">没有可加入的节点</option>';
      select.disabled = empty;
    }
  });
  const fieldset = $('#apiFieldset');
  if (fieldset) enhanceSelects(fieldset);
}

function syncApiDraftFromDom() {
  const tbody = $('#apiProxyRows');
  if (!tbody) return;
  $$('tr[data-api-row]', tbody).forEach(function (row) {
    const index = Number(row.getAttribute('data-api-row'));
    const node = apiDraft.proxies[index];
    if (!node) return;
    const name = row.querySelector('[data-api-field="name"]');
    const type = row.querySelector('[data-api-field="type"]');
    const url = row.querySelector('[data-api-field="url"]');
    const secret = row.querySelector('[data-api-field="secret"]');
    const enabled = row.querySelector('[data-api-field="enabled"]');
    if (name) node.name = name.value;
    if (type) node.type = type.value === 'direct' ? 'direct' : 'relay';
    if (url) node.url = url.value;
    if (secret) node.secret = secret.value;
    if (enabled) node.enabled = !!enabled.checked;
  });
}

function moveApiItem(list, from, to) {
  if (!list || from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return;
  const item = list[from];
  list.splice(from, 1);
  list.splice(to, 0, item);
}

function removeApiProxy(index) {
  const node = apiDraft.proxies[index];
  if (!node) return;
  apiDraft.proxies.splice(index, 1);
  if (!node.id) return;
  API_PLATFORMS.forEach(function (platform) {
    const chain = apiDraft.routing[platform.key] || [];
    const at = chain.indexOf(node.id);
    if (at !== -1) chain.splice(at, 1);
  });
}

function focusApiRow(index) {
  const tbody = $('#apiProxyRows');
  if (!tbody) return;
  const input = tbody.querySelector('tr[data-api-row="' + index + '"] [data-api-field="name"]');
  if (!input) return;
  try {
    input.focus();
  } catch (err) {
    /* 忽略 */
  }
}

function onApiSectionClick(event) {
  const target = event.target;
  if (!target || typeof target.closest !== 'function') return;
  const button = target.closest('[data-api-act]');
  if (!button || button.disabled) return;
  event.preventDefault();
  const act = button.getAttribute('data-api-act') || '';
  const platform = button.getAttribute('data-platform') || '';
  const index = Number(button.getAttribute('data-index'));
  syncApiDraftFromDom();
  let focusRow = -1;
  if (act === 'proxy-add') {
    if (apiDraft.proxies.length >= API_MAX_PROXIES) return;
    apiDraft.proxies.push({ id: '', name: '', type: 'relay', url: '', secret: '', secretSet: false, enabled: true });
    focusRow = apiDraft.proxies.length - 1;
  } else if (act === 'proxy-up') {
    moveApiItem(apiDraft.proxies, index, index - 1);
    focusRow = index - 1;
  } else if (act === 'proxy-down') {
    moveApiItem(apiDraft.proxies, index, index + 1);
    focusRow = index + 1;
  } else if (act === 'proxy-remove') {
    removeApiProxy(index);
  } else if (act === 'route-add') {
    const select = $('#apiRouteAdd' + apiPlatformSuffix(platform));
    const id = select && !select.disabled ? String(select.value || '') : '';
    const chain = apiDraft.routing[platform] || [];
    if (id && chain.indexOf(id) === -1 && chain.length < API_MAX_ROUTE_NODES) chain.push(id);
  } else if (act === 'route-up') {
    moveApiItem(apiDraft.routing[platform], index, index - 1);
  } else if (act === 'route-down') {
    moveApiItem(apiDraft.routing[platform], index, index + 1);
  } else if (act === 'route-remove') {
    const chain = apiDraft.routing[platform] || [];
    chain.splice(index, 1);
  }
  renderApiSection();
  if (focusRow >= 0) focusApiRow(focusRow);
}

function apiPlatformSuffix(key) {
  let suffix = '';
  API_PLATFORMS.forEach(function (platform) {
    if (platform.key === key) suffix = platform.suffix;
  });
  return suffix;
}

function onApiSectionInput() {
  syncApiDraftFromDom();
}

function onApiSectionChange(event) {
  const target = event.target;
  const field = target && typeof target.getAttribute === 'function' ? target.getAttribute('data-api-field') : '';
  syncApiDraftFromDom();
  // 类型决定地址是否可编辑、启用影响路由列表的提示文案：这两项变化后重绘区块。
  if (field === 'type' || field === 'enabled') renderApiSection();
}

function fillApiSection(api) {
  apiDraft = normalizeApiSettings(api);
  hideNotice($('#apiError'));
  renderApiSection();
}

function collectApiPayload() {
  syncApiDraftFromDom();
  const proxies = apiDraft.proxies.map(function (node) {
    const type = node.type === 'direct' ? 'direct' : 'relay';
    const secret = String(node.secret || '');
    return {
      id: node.id || '',
      name: String(node.name || '').trim(),
      type: type,
      url: type === 'direct' ? '' : String(node.url || '').trim(),
      secret: secret,
      keepSecret: !secret && node.secretSet === true,
      enabled: node.enabled !== false
    };
  });
  const routing = {};
  API_PLATFORMS.forEach(function (platform) {
    routing[platform.key] = (apiDraft.routing[platform.key] || []).slice();
  });
  return { proxies: proxies, routing: routing };
}

/** 客户端预检（服务端仍会完整校验）；返回第一条错误文案，空串表示通过。 */
function validateApiDraft() {
  syncApiDraftFromDom();
  if (apiDraft.proxies.length > API_MAX_PROXIES) return 'API 代理节点最多 ' + API_MAX_PROXIES + ' 个。';
  for (let i = 0; i < apiDraft.proxies.length; i += 1) {
    const node = apiDraft.proxies[i];
    const position = i + 1;
    const name = String(node.name || '').trim();
    if (!name) return '第 ' + position + ' 个 API 代理节点缺少名称。';
    if (name.length > API_MAX_NAME) return '第 ' + position + ' 个 API 代理节点名称不能超过 ' + API_MAX_NAME + ' 个字符。';
    if (node.type !== 'direct') {
      const url = String(node.url || '').trim();
      if (!url) return '第 ' + position + ' 个 API 代理（中转）节点缺少访问地址。';
      if (url.length > API_MAX_URL) return '第 ' + position + ' 个 API 代理地址不能超过 ' + API_MAX_URL + ' 个字符。';
      if (!/^https?:\/\//i.test(url)) return '第 ' + position + ' 个 API 代理地址只支持 http(s)。';
    }
    if (String(node.secret || '').length > API_MAX_SECRET) {
      return '第 ' + position + ' 个 API 代理节点密钥不能超过 ' + API_MAX_SECRET + ' 个字符。';
    }
  }
  const ids = {};
  apiDraft.proxies.forEach(function (node) { if (node.id) ids[node.id] = true; });
  for (let i = 0; i < API_PLATFORMS.length; i += 1) {
    const platform = API_PLATFORMS[i];
    const chain = apiDraft.routing[platform.key] || [];
    if (chain.length > API_MAX_ROUTE_NODES) return platform.label + '路由最多 ' + API_MAX_ROUTE_NODES + ' 个节点。';
    for (let j = 0; j < chain.length; j += 1) {
      if (!ids[chain[j]]) return platform.label + '路由引用了不存在的节点：' + chain[j] + '。';
    }
  }
  return '';
}

function normalizeSettings(data) {
  const d = data && typeof data === 'object' ? data : {};
  const ne = d.netease && typeof d.netease === 'object' ? d.netease : {};
  const bl = d.bilibili && typeof d.bilibili === 'object' ? d.bilibili : {};
  const an = d.announcement && typeof d.announcement === 'object' ? d.announcement : {};
  const qn = Number(bl.defaultQn);
  return {
    site: d.site && typeof d.site === 'object' ? d.site : {},
    netease: {
      enabled: ne.enabled !== false,
      defaultLevel: typeof ne.defaultLevel === 'string' && ne.defaultLevel ? ne.defaultLevel : 'lossless',
      direct: ne.direct === true
    },
    bilibili: {
      enabled: bl.enabled !== false,
      defaultQn: Number.isInteger(qn) && qn > 0 ? qn : 80,
      biliDirect: bl.biliDirect === true,
      unwatermark: bl.unwatermark !== false
    },
    api: normalizeApiSettings(d.api),
    announcement: {
      title: typeof an.title === 'string' ? an.title : '',
      content: typeof an.content === 'string' ? an.content : '',
      active: an.active === true,
      updatedAt: Number(an.updatedAt) > 0 ? Number(an.updatedAt) : 0
    }
  };
}

function ensureSelectValue(select, value, label) {
  if (!select) return;
  const text = String(value);
  let exists = false;
  Array.prototype.slice.call(select.options).forEach(function (option) {
    if (option.value === text) exists = true;
  });
  if (!exists) {
    const option = document.createElement('option');
    option.value = text;
    option.textContent = label || text;
    select.appendChild(option);
  }
  select.value = text;
}

function fillSettingsForm(settings) {
  const form = $('#settingsForm');
  if (!form || !settings) return;
  const neEnabled = form.querySelector('[name="neteaseEnabled"]');
  const neLevel = form.querySelector('[name="neteaseLevel"]');
  const neDirect = form.querySelector('[name="neteaseDirect"]');
  const blEnabled = form.querySelector('[name="bilibiliEnabled"]');
  const blQn = form.querySelector('[name="bilibiliQn"]');
  if (neEnabled) neEnabled.checked = !!settings.netease.enabled;
  if (neDirect) neDirect.checked = !!settings.netease.direct;
  if (neLevel) {
    ensureSelectValue(neLevel, settings.netease.defaultLevel,
      NETEASE_LEVEL_LABEL[settings.netease.defaultLevel] || settings.netease.defaultLevel);
  }
  if (blEnabled) blEnabled.checked = !!settings.bilibili.enabled;
  if (blQn) {
    ensureSelectValue(blQn, String(settings.bilibili.defaultQn),
      BILI_QN_LABEL[settings.bilibili.defaultQn] || ('qn ' + settings.bilibili.defaultQn));
  }
  const blDirect = form.querySelector('[name="bilibiliDirect"]');
  if (blDirect) blDirect.checked = settings.bilibili.biliDirect === true;
  const blUnwatermark = form.querySelector('[name="bilibiliUnwatermark"]');
  if (blUnwatermark) blUnwatermark.checked = settings.bilibili.unwatermark !== false;
  fillApiSection(settings.api);
}

async function loadSettings() {
  if (!state.authenticated) return;
  const gen = authGen;
  const seq = ++seqSettings;
  const hadData = !!state.settings;
  state.settingsLoading = true;
  state.settingsError = '';
  hideSettingsLoadError();
  hideAnnouncementLoadError();
  const loadingLabel = $('#settingsLoading');
  const annLoading = $('#annLoading');
  if (!hadData) {
    if (loadingLabel) loadingLabel.hidden = false;
    if (annLoading) annLoading.hidden = false;
    setSettingsControlsDisabled(true);
    setAnnouncementControlsDisabled(true);
  }
  try {
    const data = await api('/api/admin/settings');
    if (seq !== seqSettings || gen !== authGen) return;
    state.settings = normalizeSettings(data);
    state.settingsError = '';
    fillSettingsForm(state.settings);
    fillAnnouncementForm(state.settings);
    if (loadingLabel) loadingLabel.hidden = true;
    if (annLoading) annLoading.hidden = true;
    setSettingsControlsDisabled(false);
  } catch (err) {
    if (seq !== seqSettings || gen !== authGen) return;
    state.settingsError = (err && err.message) || '读取设置失败。';
    if (loadingLabel) loadingLabel.hidden = true;
    if (annLoading) annLoading.hidden = true;
  } finally {
    if (seq === seqSettings && gen === authGen) {
      state.settingsLoading = false;
      if (state.settingsError) {
        showSettingsLoadError(state.settingsError);
        showAnnouncementLoadError(state.settingsError);
        if (!state.settings) {
          setSettingsControlsDisabled(true);
          setAnnouncementControlsDisabled(true);
        }
      } else {
        hideSettingsLoadError();
        hideAnnouncementLoadError();
      }
      updateServiceStatus();
    }
  }
}

async function onSettingsSubmit(event) {
  event.preventDefault();
  if (!state.settings) return;
  const form = event.currentTarget;
  const button = $('#settingsSave');
  const notice = $('#settingsError');
  const neEnabled = form.querySelector('[name="neteaseEnabled"]');
  const neLevel = form.querySelector('[name="neteaseLevel"]');
  const neDirect = form.querySelector('[name="neteaseDirect"]');
  const blEnabled = form.querySelector('[name="bilibiliEnabled"]');
  const blQn = form.querySelector('[name="bilibiliQn"]');
  hideNotice(notice);
  const level = neLevel ? neLevel.value : '';
  const qn = blQn ? Number(blQn.value) : NaN;
  if (!Object.prototype.hasOwnProperty.call(NETEASE_LEVEL_LABEL, level)) {
    showNotice(notice, '请选择有效的默认音质。', '出错');
    if (neLevel) neLevel.focus();
    return;
  }
  if (!Number.isInteger(qn) || qn <= 0) {
    showNotice(notice, '请选择有效的默认清晰度。', '出错');
    if (blQn) blQn.focus();
    return;
  }
  const apiNotice = $('#apiError');
  const apiError = validateApiDraft();
  if (apiError) {
    showNotice(apiNotice, apiError, '出错');
    return;
  }
  hideNotice(apiNotice);
  if (button.getAttribute('aria-busy') === 'true') return;
  button.setAttribute('aria-busy', 'true');
  const blDirect = form.querySelector('[name="bilibiliDirect"]');
  const blUnwatermark = form.querySelector('[name="bilibiliUnwatermark"]');
  const bilibiliSettings = {
    enabled: !!(blEnabled && blEnabled.checked),
    defaultQn: qn,
    biliDirect: !!(blDirect && blDirect.checked),
    unwatermark: blUnwatermark ? !!blUnwatermark.checked : true
  };
  let done = false;
  try {
    const data = await api('/api/admin/settings', {
      method: 'POST',
      body: {
        netease: { enabled: !!(neEnabled && neEnabled.checked), defaultLevel: level, direct: !!(neDirect && neDirect.checked) },
        bilibili: bilibiliSettings,
        api: collectApiPayload()
      }
    });
    state.settings = normalizeSettings(data);
    state.settingsError = '';
    fillSettingsForm(state.settings);
    hideSettingsLoadError();
    hideNotice(notice);
    updateServiceStatus();
    const updated = $('#settingsUpdated');
    if (updated) {
      updated.textContent = '已保存 ' + fmtTs(Date.now()).slice(11, 16);
      updated.hidden = false;
    }
    flashDone(button, '已保存');
    done = true;
    toast('设置已保存');
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      showNotice(notice, (err && err.message) || '保存失败，请重试。', '出错');
    }
  } finally {
    if (!done && button.isConnected) button.removeAttribute('aria-busy');
  }
}

function onSettingsReset() {
  if (state.settings) {
    fillSettingsForm(state.settings);
    hideNotice($('#settingsError'));
    flashDone($('#settingsReset'), '已还原');
  } else {
    loadSettings();
  }
}

async function onAnnouncementSubmit(event) {
  event.preventDefault();
  if (!state.settings) return;
  const form = event.currentTarget;
  const button = $('#annPublish');
  const notice = $('#annError');
  const titleEl = form.querySelector('[name="title"]');
  const contentEl = form.querySelector('[name="content"]');
  const title = titleEl ? String(titleEl.value || '').trim() : '';
  const content = contentEl ? String(contentEl.value || '').replace(/\r\n?/g, '\n').trim() : '';
  hideNotice(notice);
  if (!title) {
    showNotice(notice, '请填写公告标题。', '出错');
    if (titleEl) titleEl.focus();
    return;
  }
  if (title.length > 100) {
    showNotice(notice, '公告标题不能超过 100 个字符。', '出错');
    if (titleEl) titleEl.focus();
    return;
  }
  if (!content) {
    showNotice(notice, '请填写公告正文。', '出错');
    if (contentEl) contentEl.focus();
    return;
  }
  if (content.length > 4000) {
    showNotice(notice, '公告正文不能超过 4000 个字符。', '出错');
    if (contentEl) contentEl.focus();
    return;
  }
  if (button.getAttribute('aria-busy') === 'true') return;
  button.setAttribute('aria-busy', 'true');
  let done = false;
  try {
    const data = await api('/api/admin/settings', {
      method: 'POST',
      body: { announcement: { title, content, active: true } }
    });
    state.settings = normalizeSettings(data);
    fillSettingsForm(state.settings);
    fillAnnouncementForm(state.settings);
    hideAnnouncementLoadError();
    hideNotice(notice);
    toast('公告已发布');
    flashDone(button, '已发布');
    done = true;
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      showNotice(notice, (err && err.message) || '发布失败，请重试。', '出错');
    }
  } finally {
    if (!done && button.isConnected) button.removeAttribute('aria-busy');
  }
}

async function onAnnouncementWithdraw() {
  if (!state.settings) return;
  const button = $('#annWithdraw');
  const notice = $('#annError');
  if (button && button.disabled) return;
  if (!window.confirm('确定下线当前公告？下线后，工作台不会再弹出此公告。')) return;
  hideNotice(notice);
  if (button.getAttribute('aria-busy') === 'true') return;
  button.setAttribute('aria-busy', 'true');
  let done = false;
  try {
    const data = await api('/api/admin/settings', {
      method: 'POST',
      body: { announcement: { active: false } }
    });
    state.settings = normalizeSettings(data);
    fillSettingsForm(state.settings);
    fillAnnouncementForm(state.settings);
    hideAnnouncementLoadError();
    hideNotice(notice);
    toast('公告已下线');
    flashDone(button, '已下线');
    done = true;
  } catch (err) {
    if (!(err && err.code === 'unauthorized')) {
      showNotice(notice, (err && err.message) || '下线失败，请重试。', '出错');
    }
  } finally {
    if (!done && button.isConnected) button.removeAttribute('aria-busy');
  }
}

/* ---------- 事件绑定与启动 ---------- */

function bindEvents() {
  $('#loginForm').addEventListener('submit', onLoginSubmit);

  $$('[data-logout]').forEach(function (button) {
    button.addEventListener('click', logout);
  });

  window.addEventListener('hashchange', function () {
    if (!state.authenticated) return;
    applyView(viewFromHash());
  });

  $$('input[name="stats-days"]').forEach(function (radio) {
    radio.addEventListener('change', function () {
      if (!radio.checked) return;
      state.statsDays = Number(radio.value) || 14;
      state.trendActive = -1;
      state.visitorActive = -1;
      loadStats();
    });
  });
  const refresh = $('#ovRefresh');
  if (refresh) {
    refresh.addEventListener('click', function () {
      if (!state.authenticated) return;
      loadStats();
      loadAccounts();
      loadSettings();
    });
  }

  const grid = $('#accGrid');
  if (grid) {
    grid.addEventListener('click', onAccClick);
    grid.addEventListener('submit', onAccSubmit);
  }
  const accRetry = $('#accRetry');
  if (accRetry) accRetry.addEventListener('click', function () { loadAccounts(); });

  const settingsForm = $('#settingsForm');
  if (settingsForm) settingsForm.addEventListener('submit', onSettingsSubmit);
  const apiFieldset = $('#apiFieldset');
  if (apiFieldset) {
    apiFieldset.addEventListener('click', onApiSectionClick);
    apiFieldset.addEventListener('input', onApiSectionInput);
    apiFieldset.addEventListener('change', onApiSectionChange);
  }
  const settingsReset = $('#settingsReset');
  if (settingsReset) settingsReset.addEventListener('click', onSettingsReset);
  const settingsRetry = $('#settingsRetry');
  if (settingsRetry) settingsRetry.addEventListener('click', function () { loadSettings(); });

  const announcementForm = $('#announcementForm');
  if (announcementForm) announcementForm.addEventListener('submit', onAnnouncementSubmit);
  const annWithdraw = $('#annWithdraw');
  if (annWithdraw) annWithdraw.addEventListener('click', onAnnouncementWithdraw);
  const annRetry = $('#annRetry');
  if (annRetry) annRetry.addEventListener('click', function () { loadSettings(); });
  ['#annTitleInput', '#annContentInput'].forEach(function (sel) {
    const el = $(sel);
    if (el) el.addEventListener('input', updateAnnouncementPreview);
  });

  $$('input[name="err-kind"]').forEach(function (radio) {
    radio.addEventListener('change', function () {
      if (!radio.checked) return;
      state.errKind = radio.value || 'all';
      renderClientErrors();
    });
  });
  const errQuery = $('#errQuery');
  if (errQuery) errQuery.addEventListener('input', function () {
    state.errQuery = errQuery.value || '';
    renderClientErrors();
  });

  const errRefresh = $('#errRefresh');
  if (errRefresh) errRefresh.addEventListener('click', function () {
    if (state.authenticated) loadClientErrors();
  });
  const errClear = $('#errClear');
  if (errClear) errClear.addEventListener('click', onClearClientErrors);
  const errExport = $('#errExport');
  if (errExport) errExport.addEventListener('click', onExportClientErrors);
  const errSeverity = $('#errSeverity');
  if (errSeverity) errSeverity.addEventListener('change', function () {
    state.errSeverity = errSeverity.value || 'all';
    loadClientErrors();
  });
  const errCategory = $('#errCategory');
  if (errCategory) errCategory.addEventListener('change', function () {
    state.errCategory = errCategory.value || 'all';
    loadClientErrors();
  });
  const errGroupToggle = $('#errGroupToggle');
  if (errGroupToggle) errGroupToggle.addEventListener('change', function () {
    state.errGroup = !!errGroupToggle.checked;
    if (state.errGroup) loadClientErrors();
    else renderClientErrors();
  });
  const errHideNoise = $('#errHideNoise');
  if (errHideNoise) errHideNoise.addEventListener('change', function () {
    state.errHideNoise = !!errHideNoise.checked;
    loadClientErrors();
  });
  const errMoreBtn = $('#errMoreBtn');
  if (errMoreBtn) errMoreBtn.addEventListener('click', function () {
    if (state.authenticated && state.errNextCursor && !state.clientErrorsLoading) loadClientErrors({ append: true });
  });
  const alertsEvalBtn = $('#alertsEvalBtn');
  if (alertsEvalBtn) alertsEvalBtn.addEventListener('click', onEvaluateAlerts);
  const alertsRefreshBtn = $('#alertsRefreshBtn');
  if (alertsRefreshBtn) alertsRefreshBtn.addEventListener('click', function () { if (state.authenticated) loadAlerts(); });
  const fbList = $('#fbList');
  if (fbList) fbList.addEventListener('click', onFeedbackListClick);
  const fbRefreshBtn = $('#fbRefreshBtn');
  if (fbRefreshBtn) fbRefreshBtn.addEventListener('click', function () { if (state.authenticated) loadFeedback(); });
  const fbExportBtn = $('#fbExportBtn');
  if (fbExportBtn) fbExportBtn.addEventListener('click', exportFeedback);
  const fbMoreBtn = $('#fbMoreBtn');
  if (fbMoreBtn) fbMoreBtn.addEventListener('click', function () {
    if (state.authenticated && state.feedbackNextCursor && !state.feedbackLoading) loadFeedback({ append: true });
  });
  $$('input[name="fb-status"]').forEach(function (radio) {
    radio.addEventListener('change', function () {
      if (!radio.checked) return;
      state.feedbackStatus = radio.value || '';
      loadFeedback();
    });
  });
  const opTraceCloseBtn = $('#opTraceCloseBtn');
  if (opTraceCloseBtn) opTraceCloseBtn.addEventListener('click', function () {
    const dlg = $('#opTraceDialog');
    if (dlg) {
      if (typeof dlg.close === 'function') dlg.close();
      else { dlg.removeAttribute('open'); try { dlg.open = false; } catch (err) {} }
    }
  });
  document.addEventListener('click', function (event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const btn = target.closest('[data-op-id]');
    if (btn) {
      event.preventDefault();
      const opId = btn.getAttribute('data-op-id');
      if (opId) showOperationTrace(opId);
    }
  });

  const qrDialog = $('#qrDialog');
  if (qrDialog) qrDialog.addEventListener('close', function () { stopQr(); });
  if (qrDialog) {
    qrDialog.addEventListener('click', function (event) {
      const modeBtn = event.target && event.target.closest ? event.target.closest('[data-qr-mode]') : null;
      if (!modeBtn || !qr || qr.service !== 'bilibili') return;
      const next = modeBtn.getAttribute('data-qr-mode') === 'web' ? 'web' : 'tv';
      if (next === qr.mode) return;
      qr.mode = next;
      syncQrModeUi();
      restartQr();
    });
  }
  const qrRefresh = $('#qrRefresh');
  if (qrRefresh) qrRefresh.addEventListener('click', restartQr);
  const renameForm = $('#renameForm');
  if (renameForm) renameForm.addEventListener('submit', onRenameSubmit);
  const confirmDelete = $('#confirmDelete');
  if (confirmDelete) confirmDelete.addEventListener('click', onConfirmDelete);
}

async function boot() {
  wireTheme(document);
  wireDialogs(document);
  enhanceSelects(document);
  bindEvents();
  try {
    const data = await api('/api/admin/session', { handleAuth: false });
    state.configured = !(data && data.configured === false);
    state.authenticated = !!(data && data.authenticated === true);
    if (state.authenticated) enterConsole();
    else showLogin('');
  } catch (err) {
    state.configured = true;
    state.authenticated = false;
    showLogin('无法读取登录状态：' + ((err && err.message) || '未知错误'));
  }
}

boot();
