// 工作台用户设置：下载方式（默认 / 浏览器兼容 / 下载工具）、失败询问与网易云保存格式。
// 设置保存在当前浏览器的 localStorage（RPC secret 仅存本机）；音频转换与重封装均在前端完成。
import { loadModule } from './common.js';

const STORAGE_KEY = 'betterstudio.netease.saveFormat';
const KEY_MODE = 'betterstudio.download.mode';
const KEY_ASK_FALLBACK = 'betterstudio.download.askFallback';
const KEY_NATIVE_302 = 'betterstudio.download.native302';
const KEY_TOOL_KIND = 'betterstudio.download.toolKind';
const KEY_RPC_ENABLED = 'betterstudio.aria2.rpcEnabled';
const KEY_RPC_URL = 'betterstudio.aria2.rpcUrl';
const KEY_RPC_SECRET = 'betterstudio.aria2.rpcSecret';

export const DOWNLOAD_MODES = [
  { value: 'auto', label: '默认模式（内置下载 / 进度 / 转换与合并）' },
  { value: 'native', label: '浏览器兼容模式（完成后弹浏览器下载）' },
  { value: 'tool', label: '下载工具模式（IDM 接管 / aria2 清单与推送）' },
];
export const ARIA2_DEFAULT_RPC_URL = 'ws://127.0.0.1:6800/jsonrpc';

export const NETEASE_FORMATS = [
  { value: 'original', label: '原始格式（不转换，默认）', short: '原始格式', ext: '' },
  { value: 'mp3', label: 'MP3（320 kbps）', short: 'MP3', ext: 'mp3' },
  { value: 'flac', label: 'FLAC（24-bit 无损压缩）', short: 'FLAC', ext: 'flac' },
  { value: 'wav', label: 'WAV（24-bit PCM）', short: 'WAV', ext: 'wav' },
];
const VALID = new Set(NETEASE_FORMATS.map((item) => item.value));
const MODES = new Set(['auto', 'native', 'tool']);
const TOOL_KINDS = new Set(['idm', 'aria2']);
let memoryFallback = 'original';

function normalize(value) { return VALID.has(String(value)) ? String(value) : 'original'; }
function normalizeMode(value) { return MODES.has(String(value)) ? String(value) : 'auto'; }
function normalizeToolKind(value) { return TOOL_KINDS.has(String(value)) ? String(value) : 'idm'; }

function readLocal(key) {
  try { return localStorage.getItem(key); } catch (error) { return null; }
}

function writeLocal(key, value) {
  try { localStorage.setItem(key, value); } catch (error) { /* 仅内存保存 */ }
}

function dispatchChange(detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  const payload = Object.assign({}, detail || {});
  let event = null;
  try { event = new CustomEvent('bs-settings-change', { detail: payload }); } catch (error) { event = null; }
  if (!event && typeof document !== 'undefined' && document.createEvent) {
    try {
      event = document.createEvent('CustomEvent');
      event.initCustomEvent('bs-settings-change', false, false, payload);
    } catch (error) { event = null; }
  }
  if (event) window.dispatchEvent(event);
  if (payload.downloadMode) {
    let modeEvent = null;
    try { modeEvent = new CustomEvent('bs-download-mode-change', { detail: { downloadMode: payload.downloadMode } }); } catch (error) { modeEvent = null; }
    if (modeEvent) window.dispatchEvent(modeEvent);
  }
}

export function getNeteaseSaveFormat() {
  const stored = readLocal(STORAGE_KEY);
  if (stored !== null) return normalize(stored);
  return normalize(memoryFallback);
}

export function getNeteaseFormatMeta(value) {
  const normalized = normalize(value);
  return NETEASE_FORMATS.find((item) => item.value === normalized) || NETEASE_FORMATS[0];
}

export function neteaseFormatLabel(value) { return getNeteaseFormatMeta(value).label; }
export function neteaseFormatShort(value) { return getNeteaseFormatMeta(value).short; }

export function setNeteaseSaveFormat(value) {
  const next = normalize(value);
  memoryFallback = next;
  writeLocal(STORAGE_KEY, next);
  dispatchChange({ neteaseFormat: next });
  return next;
}

export function getDownloadMode() {
  return normalizeMode(readLocal(KEY_MODE) || 'auto');
}

export function isNativeMode() { return getDownloadMode() === 'native'; }

export function setDownloadMode(mode) {
  const next = normalizeMode(mode);
  writeLocal(KEY_MODE, next);
  if (typeof document !== 'undefined') syncDownloadModeControls(next);
  dispatchChange({ downloadMode: next });
  return next;
}

export function getAskDownloadFallback() {
  const raw = readLocal(KEY_ASK_FALLBACK);
  if (raw === null) return true;
  return raw !== 'false' && raw !== '0';
}

export function setAskDownloadFallback(value) {
  const next = Boolean(value);
  writeLocal(KEY_ASK_FALLBACK, next ? 'true' : 'false');
  dispatchChange({ askDownloadFallback: next });
  return next;
}

export function getNativeDirect302() {
  return readLocal(KEY_NATIVE_302) === 'true';
}

export function setNativeDirect302(value) {
  const next = Boolean(value);
  writeLocal(KEY_NATIVE_302, next ? 'true' : 'false');
  dispatchChange({ nativeDirect302: next });
  return next;
}

export function getToolKind() {
  return normalizeToolKind(readLocal(KEY_TOOL_KIND) || 'idm');
}

export function setToolKind(kind) {
  const next = normalizeToolKind(kind);
  writeLocal(KEY_TOOL_KIND, next);
  dispatchChange({ toolKind: next });
  return next;
}

export function getAria2RpcConfig() {
  return {
    enabled: readLocal(KEY_RPC_ENABLED) === 'true',
    url: (readLocal(KEY_RPC_URL) || '').trim() || ARIA2_DEFAULT_RPC_URL,
    secret: readLocal(KEY_RPC_SECRET) || '',
  };
}

export function setAria2RpcConfig(patch) {
  const current = getAria2RpcConfig();
  const input = patch || {};
  const next = {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : current.enabled,
    url: input.url !== undefined ? (String(input.url || '').trim() || ARIA2_DEFAULT_RPC_URL) : current.url,
    secret: input.secret !== undefined ? String(input.secret || '') : current.secret,
  };
  writeLocal(KEY_RPC_ENABLED, next.enabled ? 'true' : 'false');
  writeLocal(KEY_RPC_URL, next.url);
  writeLocal(KEY_RPC_SECRET, next.secret);
  dispatchChange({ aria2Rpc: { enabled: next.enabled, url: next.url } });
  return next;
}

// 页面提示条上的“切回默认模式”统一走事件委托（内嵌在结果区 / 打包页的提示条都能响应）。
let delegatedBound = false;
function bindModeDelegation() {
  if (delegatedBound || typeof document === 'undefined') return;
  delegatedBound = true;
  document.addEventListener('click', (event) => {
    const target = event.target && event.target.closest ? event.target.closest('[data-action="switch-auto-mode"]') : null;
    if (target) {
      event.preventDefault();
      setDownloadMode('auto');
    }
  });
}

function upsertBanner(anchor, id, html) {
  if (typeof document === 'undefined' || !anchor || !anchor.parentNode) return;
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.className = 'ef-notice bs-mode-banner';
    el.setAttribute('data-flag', '兼容模式');
    anchor.parentNode.insertBefore(el, anchor);
  }
  el.innerHTML = html;
  el.hidden = false;
}

// 同步页面上的批量 / 打包禁用态与提示条。
function syncDownloadModeControls() {
  applyDownloadModeUI();
}

export function applyDownloadModeUI() {
  const mode = getDownloadMode();
  const native = mode === 'native';
  // 兼容模式不再禁用专辑 / 批量 / ZIP 按钮（按钮 disabled 仅由勾选数量决定）
  const bulkBtns = document.querySelectorAll('[data-ne-bulk="zip"], [data-ne-bulk="download"], [data-bi-bulk="zip"], #pack-zip, [data-bi-action="pack-collection"]');
  for (let i = 0; i < bulkBtns.length; i += 1) {
    const b = bulkBtns[i];
    if (native && b.title.indexOf('无法专辑') >= 0) b.title = '';
  }
  if (!native) {
    ['ne-native-mode-banner', 'pack-native-mode-banner', 'bi-native-mode-banner'].forEach((id) => {
      const el = document.getElementById(id); if (el && el.parentNode) el.parentNode.removeChild(el);
    });
  } else {
    const bannerHtml = '<div class="bs-mode-banner-row"><strong>兼容模式提醒：</strong><span>下载完成后再弹浏览器保存框（无需选保存位置）；专辑/批量会先打包为 ZIP 再保存。一次性下载大量文件可能导致浏览器卡顿甚至闪退，建议分批。</span></div>';
    upsertBanner(document.getElementById('ne-bulk-bar') || (document.getElementById('view-netease') ? document.getElementById('view-netease').querySelector('.ef-panel') : null), 'ne-native-mode-banner', bannerHtml);
    const packPanel = document.getElementById('view-pack') ? document.getElementById('view-pack').querySelector('.ef-panel') : null;
    upsertBanner(packPanel, 'pack-native-mode-banner', bannerHtml);
    const biRes = document.getElementById('bi-result');
    if (biRes && !biRes.hidden) upsertBanner(biRes, 'bi-native-mode-banner', bannerHtml);
  }
  const packModeNote = document.getElementById('pack-mode-note');
  if (packModeNote) { packModeNote.hidden = !native; if (native) packModeNote.textContent = '当前为兼容模式：打包完成后直接弹出浏览器下载窗口（大批量下载请留意内存占用）。'; }
  // 网易云原生 302 子开关只在原生模式下可改；工具偏好区只在 tool 模式下高亮。
  const nativeSub = document.getElementById('set-native-302');
  if (nativeSub) {
    nativeSub.checked = getNativeDirect302();
    nativeSub.disabled = false;
  }
  const nativeSubWrap = document.getElementById('set-native-302-row');
  if (nativeSubWrap) nativeSubWrap.classList.toggle('is-dim', !native);
  const toolKindRadios = document.querySelectorAll('input[name="set-tool-kind"]');
  for (let i = 0; i < toolKindRadios.length; i += 1) {
    if (toolKindRadios[i].parentElement) toolKindRadios[i].parentElement.classList.toggle('is-checked', toolKindRadios[i].value === getToolKind());
  }
  const toolPanel = document.getElementById('set-tool-options');
  if (toolPanel) toolPanel.classList.toggle('is-active', mode === 'tool');
}

export function initSettings() {
  const select = document.getElementById('set-ne-format');
  const status = document.getElementById('set-ne-status');
  const resetBtn = document.getElementById('set-ne-reset');
  if (select) {
    if (!select.options.length) {
      select.innerHTML = NETEASE_FORMATS.map((item) => '<option value="' + item.value + '">' + item.label + '</option>').join('');
    }
    select.value = getNeteaseSaveFormat();
    const updateStatus = (message) => {
      if (!status) return;
      status.textContent = message || '当前保存格式：' + neteaseFormatLabel(select.value) + '（仅保存在当前浏览器）';
    };
    updateStatus('');
    select.addEventListener('change', () => {
      const saved = setNeteaseSaveFormat(select.value);
      select.value = saved;
      updateStatus('已保存：' + neteaseFormatLabel(saved) + '；转发下载将在浏览器本地转换（兼容模式完成后弹出浏览器保存）。');
    });
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        const saved = setNeteaseSaveFormat('original');
        select.value = saved;
        updateStatus('已恢复默认：原始格式（不转换）。');
      });
    }
  }

  const modeStatus = document.getElementById('set-download-mode-status');
  const syncModeStatus = (msg) => {
    if (!modeStatus) return;
    const mode = getDownloadMode();
    if (msg) { modeStatus.textContent = msg; return; }
    if (mode === 'native') modeStatus.textContent = '当前：浏览器兼容模式。下载完成后弹出浏览器保存窗口（支持专辑 ZIP 打包；大批量下载请留意浏览器内存占用）。';
    else if (mode === 'tool') modeStatus.textContent = '当前：下载工具模式（' + (getToolKind() === 'idm' ? 'IDM 接管浏览器原生下载' : 'aria2 清单 / 本机 RPC') + '）。';
    else modeStatus.textContent = '当前：默认模式。支持单曲标签/转码、专辑批量与浏览器内 ZIP / DASH 合并。';
  };

  const modeRadios = document.querySelectorAll('input[name="set-download-mode"]');
  for (let i = 0; i < modeRadios.length; i += 1) {
    modeRadios[i].addEventListener('change', (event) => {
      if (event.target && event.target.checked) {
        const next = setDownloadMode(event.target.value);
        syncModeStatus('已切换下载方式：' + (next === 'native' ? '浏览器兼容模式（大批量注意内存）' : next === 'tool' ? '下载工具模式' : '默认模式'));
      }
    });
  }
  const modeSelect = document.getElementById('set-download-mode');
  if (modeSelect) {
    modeSelect.value = getDownloadMode();
    modeSelect.addEventListener('change', () => {
      const next = setDownloadMode(modeSelect.value);
      syncModeStatus('已切换下载方式：' + next);
    });
  }

  const askBox = document.getElementById('set-download-ask-fallback');
  if (askBox) {
    askBox.checked = getAskDownloadFallback();
    askBox.addEventListener('change', () => setAskDownloadFallback(askBox.checked));
  }

  const native302 = document.getElementById('set-native-302');
  if (native302) {
    native302.checked = getNativeDirect302();
    native302.addEventListener('change', () => setNativeDirect302(native302.checked));
  }

  const toolRadios = document.querySelectorAll('input[name="set-tool-kind"]');
  for (let i = 0; i < toolRadios.length; i += 1) {
    toolRadios[i].checked = toolRadios[i].value === getToolKind();
    toolRadios[i].addEventListener('change', (event) => {
      if (event.target && event.target.checked) {
        setToolKind(event.target.value);
        const trs = document.querySelectorAll('input[name="set-tool-kind"]');
        for (let j = 0; j < trs.length; j += 1) if (trs[j].parentElement) trs[j].parentElement.classList.toggle('is-checked', trs[j].checked);
        syncModeStatus();
      }
    });
  }

  // aria2 RPC 实验区（密钥只写 localStorage，不上传服务器）。
  const rpcEnabled = document.getElementById('set-aria2-rpc-enabled');
  const rpcUrl = document.getElementById('set-aria2-rpc-url');
  const rpcSecret = document.getElementById('set-aria2-rpc-secret');
  const rpcTestBtn = document.getElementById('set-aria2-rpc-test');
  const rpcStatus = document.getElementById('set-aria2-rpc-status');
  const cfg = getAria2RpcConfig();
  if (rpcEnabled) rpcEnabled.checked = cfg.enabled;
  if (rpcUrl) rpcUrl.value = cfg.url;
  if (rpcSecret) rpcSecret.value = cfg.secret;
  const saveRpc = () => setAria2RpcConfig({
    enabled: rpcEnabled ? rpcEnabled.checked : false,
    url: rpcUrl ? rpcUrl.value : ARIA2_DEFAULT_RPC_URL,
    secret: rpcSecret ? rpcSecret.value : '',
  });
  if (rpcEnabled) rpcEnabled.addEventListener('change', saveRpc);
  if (rpcUrl) rpcUrl.addEventListener('change', saveRpc);
  if (rpcSecret) rpcSecret.addEventListener('change', saveRpc);
  if (rpcTestBtn) {
    rpcTestBtn.addEventListener('click', () => {
      const saved = saveRpc();
      setAria2RpcConfig(Object.assign({}, saved, { enabled: true }));
      if (rpcEnabled) rpcEnabled.checked = true;
      rpcTestBtn.disabled = true;
      if (rpcStatus) rpcStatus.textContent = '正在连接本机 aria2 RPC…';
      const runner = loadRpcTestHelper();
      runner.then((fn) => fn({ url: saved.url, secret: saved.secret })).then((res) => {
        if (rpcStatus) rpcStatus.textContent = '连接成功：aria2 ' + ((res && res.version) || '') + '（已开启实验推送，可在工具模式面板推送任务）';
        window.dispatchEvent(new CustomEvent('bs-aria2-rpc-state', { detail: { ok: true, url: saved.url } }));
      }).catch((error) => {
        if (rpcStatus) rpcStatus.textContent = '连接失败：' + (error && error.message ? error.message : String(error)) + '。请确认已运行 aria2c --enable-rpc --rpc-secret=...（或改用 AriaNg / 清单导出）。';
        window.dispatchEvent(new CustomEvent('bs-aria2-rpc-state', { detail: { ok: false } }));
      }).then(() => { rpcTestBtn.disabled = false; });
    });
  }

  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY && select) select.value = getNeteaseSaveFormat();
    if (event.key && event.key.indexOf('betterstudio.download.') === 0) {
      syncDownloadModeControls(getDownloadMode());
      syncModeStatus();
    }
  });
  window.addEventListener('bs-download-mode-change', (event) => {
    const mode = event && event.detail ? event.detail.downloadMode : getDownloadMode();
    syncDownloadModeControls(mode);
    syncModeStatus();
    if (modeSelect) modeSelect.value = mode;
  });
  window.addEventListener('bs-settings-change', () => {
    syncDownloadModeControls(getDownloadMode());
    const modeStatusEl = document.getElementById('set-download-mode-status');
    if (modeStatusEl) syncModeStatus();
  });

  bindModeDelegation();
  syncModeStatus();
  syncDownloadModeControls(getDownloadMode());
  // 初始化末尾广播一次当前模式，让已渲染的批量按钮与外部监听同步。
  dispatchChange({ downloadMode: getDownloadMode(), init: true });
}

// 复用 downloads.js 里的 RPC 测试函数，避免设置页与任务面板重复实现。
function loadRpcTestHelper() {
  return loadModule('/assets/js/downloads.js').then((mod) => (cfg) => mod.testAria2Rpc(cfg));
}

// 供工具模式面板与业务层复用的“打开原生下载确认/工具对话框”通用开关（兼容无 showModal 的老浏览器）。
export function openCompatDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) { try { dialog.showModal(); } catch (error) { dialog.setAttribute('open', ''); } }
  } else {
    dialog.setAttribute('open', '');
  }
}

export function closeCompatDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.close === 'function' && dialog.open) {
    try { dialog.close(); return; } catch (error) { /* 回退属性移除 */ }
  }
  dialog.removeAttribute('open');
}
