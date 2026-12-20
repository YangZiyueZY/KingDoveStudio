// 工作台用户设置：当前只包含网易云转发下载的保存格式。
// 设置保存在当前浏览器的 localStorage；音频转换完全在前端完成，不上传服务器。

const STORAGE_KEY = 'betterstudio.netease.saveFormat';
export const NETEASE_FORMATS = [
  { value: 'original', label: '原始格式（不转换，默认）', short: '原始格式', ext: '' },
  { value: 'mp3', label: 'MP3（320 kbps）', short: 'MP3', ext: 'mp3' },
  { value: 'flac', label: 'FLAC（24-bit 无损压缩）', short: 'FLAC', ext: 'flac' },
  { value: 'wav', label: 'WAV（24-bit PCM）', short: 'WAV', ext: 'wav' },
];
const VALID = new Set(NETEASE_FORMATS.map((item) => item.value));
let memoryFallback = 'original';

function normalize(value) { return VALID.has(String(value)) ? String(value) : 'original'; }

export function getNeteaseSaveFormat() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored !== null) return normalize(stored);
  } catch (error) { /* 无存储权限时使用内存值 */ }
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
  try { localStorage.setItem(STORAGE_KEY, next); } catch (error) { /* 仅内存保存 */ }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('bs-settings-change', { detail: { neteaseFormat: next } }));
  }
  return next;
}

export function initSettings() {
  const select = document.getElementById('set-ne-format');
  const status = document.getElementById('set-ne-status');
  const resetBtn = document.getElementById('set-ne-reset');
  if (!select) return;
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
    updateStatus('已保存：' + neteaseFormatLabel(saved) + '；转发下载时将在浏览器本地转换。');
  });
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      const saved = setNeteaseSaveFormat('original');
      select.value = saved;
      updateStatus('已恢复默认：原始格式（不转换）。');
    });
  }
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY) return;
    select.value = getNeteaseSaveFormat();
    updateStatus('');
  });
}
