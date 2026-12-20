// 主工作台入口：视图切换（网易云 / B 站 / 打包 / 任务）、读取 /api/config、导航角标与总览。
import { wireTheme, wireDialogs, wireReadouts } from '/assets/endfield/fx.js';
import { $, $$, apiJSON, setNotice, toast, neteaseLevelMeta, biliQualityLabel, fmtDateTime } from './common.js';
import { initNetease } from './netease.js';
import { initBilibili } from './bilibili.js';
import { initPackView, packCount, subscribePack } from './pack.js';
import { initTasksView, subscribeTasks, activeCount, taskList } from './downloads.js';
import { enhanceSelects } from './theme-select.js';
import { initSettings } from './settings.js';

wireTheme();
wireDialogs();

// ---------- 公告弹窗 ----------

const ANNOUNCEMENT_SEEN_KEY = 'betterstudio.announcement.seen';
let currentAnnouncementVersion = '';

function readSeenAnnouncement() {
  try { return localStorage.getItem(ANNOUNCEMENT_SEEN_KEY) || ''; } catch (error) { return ''; }
}
function markAnnouncementSeen(version) {
  if (!version) return;
  try { localStorage.setItem(ANNOUNCEMENT_SEEN_KEY, version); } catch (error) { /* 无存储权限时每次进入都提示 */ }
}
function showAnnouncement(announcement) {
  if (!announcement || !announcement.title || !announcement.content) return;
  const dialog = document.getElementById('announcement-dialog');
  if (!dialog) return;
  const version = String(announcement.updatedAt || announcement.version || '');
  if (version && readSeenAnnouncement() === version) return;
  const titleEl = document.getElementById('announcement-title');
  const dateEl = document.getElementById('announcement-date');
  const bodyEl = document.getElementById('announcement-body');
  if (titleEl) titleEl.textContent = String(announcement.title);
  if (dateEl) dateEl.textContent = announcement.updatedAt ? '更新于 ' + fmtDateTime(announcement.updatedAt) : '';
  if (bodyEl) bodyEl.textContent = String(announcement.content);
  currentAnnouncementVersion = version;
  if (dialog.open) return;
  if (typeof dialog.showModal === 'function') {
    try { dialog.showModal(); } catch (error) { dialog.setAttribute('open', ''); }
  } else {
    dialog.setAttribute('open', '');
  }
}

const announcementDialog = document.getElementById('announcement-dialog');
if (announcementDialog) {
  announcementDialog.addEventListener('close', () => {
    if (currentAnnouncementVersion) markAnnouncementSeen(currentAnnouncementVersion);
  });
}

wireReadouts(document);

const VIEWS = ['netease', 'bilibili', 'pack', 'tasks', 'settings'];
const VIEW_TITLES = { netease: '网易云', bilibili: 'B 站', pack: '打包清单', tasks: '下载任务', settings: '设置' };
let currentView = 'netease';

const netease = initNetease();
const bilibili = initBilibili();
initSettings();
enhanceSelects(document);

// ---------- 视图切换（hash 可直接定位：#netease / #bilibili / #pack / #tasks / #settings） ----------

function viewFromHash() {
  const hash = location.hash.replace(/^#\/?/, '');
  return VIEWS.includes(hash) ? hash : 'netease';
}

function applyView(name, { scroll = false } = {}) {
  const view = VIEWS.includes(name) ? name : 'netease';
  currentView = view;
  for (const item of VIEWS) {
    const el = document.getElementById('view-' + item);
    if (el) el.hidden = item !== view;
  }
  $$('[data-view]').forEach((link) => {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  document.title = (VIEW_TITLES[view] || '工作台') + ' · BetterStudio';
  if (scroll) window.scrollTo(0, 0);
}

$$('[data-view]').forEach((link) => {
  link.addEventListener('click', (event) => {
    const view = link.dataset.view;
    if (!VIEWS.includes(view)) return;
    event.preventDefault();
    if (view === currentView) {
      applyView(view);
      window.scrollTo(0, 0);
      return;
    }
    if (location.hash === '#' + view) applyView(view, { scroll: true });
    else location.hash = view;
  });
});

window.addEventListener('hashchange', () => applyView(viewFromHash(), { scroll: true }));
applyView(viewFromHash());

// ---------- 角标与总览 ----------

function setBadge(ids, count) {
  for (const id of ids) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.textContent = count > 99 ? '99+' : String(count);
    el.hidden = !(count > 0);
  }
}

function updatePackUi() {
  const count = packCount();
  const overview = document.getElementById('ov-pack');
  if (overview) overview.textContent = count ? count + ' 项' : '空';
  setBadge(['nav-pack-count', 'tab-pack-count'], count);
}

function updateTaskUi() {
  const active = activeCount();
  const total = taskList().length;
  const overview = document.getElementById('ov-tasks');
  if (overview) overview.textContent = active + ' 进行中 / ' + total + ' 总计';
  setBadge(['nav-task-count', 'tab-task-count'], active);
}

subscribePack(updatePackUi);
subscribeTasks(updateTaskUi);
updatePackUi();
updateTaskUi();

initTasksView({
  list: document.getElementById('task-list'),
  empty: document.getElementById('tasks-empty'),
  summary: document.getElementById('tasks-summary'),
  actions: document.getElementById('tasks-actions'),
  clearBtn: document.getElementById('tasks-clear'),
  onChange: updateTaskUi,
});

initPackView({
  list: document.getElementById('pack-list'),
  empty: document.getElementById('pack-empty'),
  foot: document.getElementById('pack-foot'),
  ledger: document.getElementById('pack-ledger'),
  summary: document.getElementById('pack-summary'),
  notice: document.getElementById('pack-notice'),
  zipBtn: document.getElementById('pack-zip'),
  clearBtn: document.getElementById('pack-clear'),
  onChange: updatePackUi,
});

// ---------- /api/config：服务开关、默认音质/清晰度 ----------

function applyConfig(cfg) {
  const ne = cfg && cfg.services ? cfg.services.netease : null;
  const bi = cfg && cfg.services ? cfg.services.bilibili : null;
  const ovNe = document.getElementById('ov-netease');
  const ovBi = document.getElementById('ov-bilibili');
  if (ovNe && ne) {
    ovNe.textContent = (ne.enabled !== false ? '已启用' : '已停用') + ' / 默认 ' + neteaseLevelMeta(ne.defaultLevel).short;
  }
  if (ovBi && bi) {
    ovBi.textContent = (bi.enabled !== false ? '已启用' : '已停用') + ' / 默认 ' + biliQualityLabel(bi.defaultQn);
  }
  const util = document.getElementById('util-status');
  if (util) util.textContent = 'v' + (cfg.version || '—');
  const foot = document.getElementById('foot-status');
  if (foot) foot.textContent = 'BetterStudio v' + (cfg.version || '—');
  setNotice(document.getElementById('config-notice'), '');
  netease.applyConfig(cfg);
  bilibili.applyConfig(cfg);
  showAnnouncement(cfg && cfg.announcement);
}

async function loadConfig() {
  try {
    const cfg = await apiJSON('/api/config');
    applyConfig(cfg);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    const ovNe = document.getElementById('ov-netease');
    const ovBi = document.getElementById('ov-bilibili');
    if (ovNe) ovNe.textContent = '状态未知';
    if (ovBi) ovBi.textContent = '状态未知';
    const util = document.getElementById('util-status');
    if (util) util.textContent = '服务配置读取失败';
    const foot = document.getElementById('foot-status');
    if (foot) foot.textContent = 'BetterStudio · 服务配置读取失败：' + message;
    setNotice(document.getElementById('config-notice'), '读取服务配置失败（' + message + '）。页面仍可使用，若接口持续失败请检查后端部署或稍后刷新。', '配置');
    netease.applyConfig(null);
    bilibili.applyConfig(null);
  }
}

// 直链对话框里的「复制直链」：优先 navigator.clipboard，失败时选中输入框让用户手动复制。
const linkDialog = document.getElementById('link-dialog');
if (linkDialog) {
  linkDialog.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy-url]');
    if (!button) return;
    const url = button.dataset.copyUrl || '';
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(url);
      toast('已复制直链', 1800);
    } catch (error) {
      const input = linkDialog.querySelector('[data-link-input]');
      if (input) {
        try {
          input.focus();
          input.select();
        } catch (selectError) { /* 忽略 */ }
      }
      toast('复制失败：请手动选中输入框里的链接后复制', 3200);
    }
  });
}

loadConfig();
