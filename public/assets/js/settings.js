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
  { value: 'native', label: '浏览器兼容模式（完成后弹浏览器下载，不支持专辑）' },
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

// 同步页面上的批量 / 打包禁用态与提示条。
export function applyDownloadModeUI(modeArg) {
  if (typeof document === 'undefined') return;
  const mode = normalizeMode(modeArg || getDownloadMode());
  syncDownloadModeControls(mode);
}

function upsertBanner(anchor, bannerId, html) {
  if (!anchor || !anchor.parentNode) return;
  let banner = document.getElementById(bannerId);
  if (modeIsNativeBannerNeeded() && !banner) {
    banner = document.createElement('div');
    banner.id = bannerId;
    banner.className = 'bs-mode-banner ef-notice';
    banner.setAttribute('data-flag', '兼容模式');
    banner.setAttribute('role', 'status');
    anchor.parentNode.insertBefore(banner, anchor);
  }
  if (!banner) return;
  banner.innerHTML = html;
  banner.hidden = !modeIsNativeBannerNeeded();
}

function modeIsNativeBannerNeeded() { return getDownloadMode() === 'native'; }

function syncDownloadModeControls(mode) {
  const native = mode === 'native';
  const tip = '浏览器兼容模式下无法专辑下载，请切回默认模式';
  const radioName = 'set-download-mode';
  const radios = document.querySelectorAll('input[name="' + radioName + '"]');
  for (let i = 0; i < radios.length; i += 1) {
    radios[i].checked = radios[i].value === mode;
    if (radios[i].parentElement) radios[i].parentElement.classList.toggle('is-checked', radios[i].value === mode);
  }

  // 网易云批量按钮：native 禁用；tool 允许（用于导出 aria2 清单 / 逐个原生触发）。
  const neBulk = document.querySelectorAll('[data-ne-bulk="download"], [data-ne-bulk="zip"]');
  for (let i = 0; i < neBulk.length; i += 1) {
    const btn = neBulk[i];
    if (native) {
      btn.disabled = true;
      btn.title = tip;
    } else {
      const root = btn.closest ? btn.closest('.bs-coll, #ne-result') : null;
      if (btn.dataset.neBulk === 'zip' || btn.dataset.neBulk === 'download') {
        const hasChecked = root ? Boolean(root.querySelector('input[data-ne-check]:checked')) : false;
        const selectedText = document.getElementById('ne-selected-count');
        let hasSelected = hasChecked;
        if (!hasSelected && selectedText) {
          const m = /已选\s*(\d+)\s*\//.exec(selectedText.textContent || '');
          hasSelected = Boolean(m && Number(m[1]) > 0);
        }
        btn.disabled = !hasSelected;
      }
      btn.title = btn.dataset.neBulk === 'zip' ? '打包为 ZIP' : (mode === 'tool' ? '使用下载工具批量处理选中歌曲' : '逐文件下载选中歌曲');
    }
  }

  // B 站合集 / 收藏夹批量打包按钮。
  const biBulk = document.querySelectorAll('[data-bi-bulk="zip"]');
  for (let i = 0; i < biBulk.length; i += 1) {
    if (native) { biBulk[i].disabled = true; biBulk[i].title = tip; }
    else {
      const selectedText = document.getElementById('bi-selected-count');
      const m = selectedText ? /已选\s*(\d+)\s*\//.exec(selectedText.textContent || '') : null;
      biBulk[i].disabled = !(m && Number(m[1]) > 0);
      biBulk[i].title = '';
    }
  }

  const packZipBtn = document.getElementById('pack-zip');
  if (packZipBtn) {
    packZipBtn.disabled = native;
    packZipBtn.title = native ? tip : '';
  }

  const bannerHtml = '<div class="bs-mode-banner-row"><strong>浏览器兼容模式已开启：</strong><span>单曲下载会进入任务列表，完成后弹出浏览器保存窗口（支持标签与格式转换）。不支持专辑/批量与 ZIP 打包。</span><button class="ef-btn small" type="button" data-action="switch-auto-mode">切回默认模式</button></div>';
  const neBulkAnchor = document.querySelector('[data-ne-bulk="zip"]') || document.getElementById('ne-result');
  upsertBanner(neBulkAnchor, 'ne-native-mode-banner', bannerHtml);
  const packAnchor = document.getElementById('pack-empty') || document.getElementById('pack-list');
  upsertBanner(packAnchor, 'pack-native-mode-banner', bannerHtml);
  const biResult = document.getElementById('bi-result');
  upsertBanner(biResult, 'bi-native-mode-banner', bannerHtml);

  const packBanner = document.getElementById('pack-mode-note');
  if (packBanner) {
    packBanner.hidden = !native;
  }

  // 网易云原生 302 子开关只在原生模式下可改；工具偏好区只在 tool 模式下高亮。
  const nativeSub = document.getElementById('set-native-302');
  if (nativeSub) {
    nativeSub.checked = getNativeDirect302();
    nativeSub.disabled = !native;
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
      updateStatus('已保存：' + neteaseFormatLabel(saved) + '；默认模式下转发下载将在浏览器本地转换（兼容模式不转换）。');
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
    if (mode === 'native') modeStatus.textContent = '当前：浏览器兼容模式。下载后直接进入任务列表，下载完成自动弹出浏览器保存窗口；不支持专辑与 ZIP。';
    else if (mode === 'tool') modeStatus.textContent = '当前：下载工具模式（' + (getToolKind() === 'idm' ? 'IDM 接管浏览器原生下载' : 'aria2 清单 / 本机 RPC') + '）。';
    else modeStatus.textContent = '当前：默认模式。支持单曲标签/转码、专辑批量与浏览器内 ZIP / DASH 合并。';
  };

  const modeRadios = document.querySelectorAll('input[name="set-download-mode"]');
  for (let i = 0; i < modeRadios.length; i += 1) {
    modeRadios[i].addEventListener('change', (event) => {
      if (event.target && event.target.checked) {
        const next = setDownloadMode(event.target.value);
        syncModeStatus('已切换下载方式：' + (next === 'native' ? '浏览器兼容模式（不支持专辑）' : next === 'tool' ? '下载工具模式' : '默认模式'));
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
