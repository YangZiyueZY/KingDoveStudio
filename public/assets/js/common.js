// KingDove Studio 工作台公共工具：接口信封、格式化、转义与常量。
// 只依赖浏览器原生 API；不引入任何框架或 CDN。
import { toast } from '/assets/endfield/fx.js';
import { markUse } from './visit.js';

export { toast };
// 透传导出遥测追踪工具（静态 re-export 若 observe.js 尚未就绪会让整图解析失败，因此此处用异步安全封装；
// 若 observe.js 导出已就绪，调用方也可直接 import { redactUrlString } from './observe.js'）。
export {
  createOperation,
  redactUrlString,
  getActiveOperationId,
} from './observe.js';

// 按需加载模块：把动态导入收进运行时字符串，让 Chrome 61-62 这类支持 ES Module、
// 却还不能解析动态导入的内核也能加载整张模块图；真正调用时才用 new Function 编译，
// 不支持的内核 reject 一个明确的中文错误。
let moduleLoader = null;
let moduleLoaderChecked = false;
export function loadModule(url) {
  return new Promise(function (resolve, reject) {
    if (!moduleLoaderChecked) {
      moduleLoaderChecked = true;
      try {
        moduleLoader = new Function('u', 'return import(u)');
      } catch (error) {
        moduleLoader = null;
      }
    }
    if (!moduleLoader) {
      reject(new Error('当前浏览器不支持按需加载模块，请升级浏览器后重试'));
      return;
    }
    let target = String(url == null ? '' : url);
    try {
      target = new URL(target, document.baseURI).href;
    } catch (error) {
      /* 保留原始地址 */
    }
    try {
      Promise.resolve(moduleLoader(target)).then(resolve, reject);
    } catch (error) {
      // 有的内核能编译 import() 却在调用时抛错，同样按“不支持按需加载”处理。
      reject(new Error('当前浏览器不支持按需加载模块，请升级浏览器后重试'));
    }
  });
}

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

export function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class ApiError extends Error {
  constructor(message, code = '', status = 0, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    if (extra && extra.upstreamStatus !== undefined) this.upstreamStatus = extra.upstreamStatus;
    if (extra && extra.opId !== undefined) this.opId = extra.opId;
  }
}

// 访客“使用”统计：成功调用网易云 / B 站业务接口即视为使用。
function tracksToolUse(path) {
  const bare = String(path == null ? '' : path).split('?')[0].split('#')[0];
  return bare.indexOf('/api/netease/') === 0 || bare.indexOf('/api/bilibili/') === 0;
}

// 所有接口都按 { ok, data | error } 信封解析；错误统一抛出可读的 ApiError。
// 第 2 参除原有 { method, body, signal } 外，也兼容直接传字符串 opId（或 opId 字段）：
// 仅同源 /api/ 路径才附带 x-op-id 头，避免泄露追踪标识给外站。
export async function apiJSON(path, options = {}, legacyOpId) {
  let opts = options || {};
  if (typeof opts === 'string') opts = { opId: opts };
  const { method = 'GET', body, signal } = opts;
  let opId = legacyOpId || opts.opId || '';
  if (!opId && opts.headers && opts.headers['x-op-id']) opId = opts.headers['x-op-id'];
  if (!opId && body && typeof body === 'object' && body.headers && body.headers['x-op-id']) {
    opId = body.headers['x-op-id'];
  }
  if (!opId) {
    try { opId = getActiveOperationId(); } catch (error) { opId = ''; }
  }
  const init = { method, headers: { accept: 'application/json' }, credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let isSameOriginApi = false;
  try {
    const u = new URL(String(path || ''), location.origin);
    isSameOriginApi = u.origin === location.origin && u.pathname.indexOf('/api/') === 0;
  } catch (error) {
    isSameOriginApi = String(path || '').indexOf('/api/') === 0;
  }
  if (opId && isSameOriginApi) init.headers['x-op-id'] = String(opId).slice(0, 80);
  if (signal) init.signal = signal;
  // 边缘层（站点前置网关）偶发 429/5xx 时会返回一个 HTML 错误页而不是我们的 JSON；
  // 这类「非 JSON 的 429/5xx」以及网络抖动做有限退避重试，业务错误（JSON 信封，如风控 502）不重试。
  let response = null;
  let payload = null;
  let bodyText = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => { setTimeout(resolve, 600 * attempt); });
    try {
      response = await fetch(path, init);
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      if (attempt < 2) continue;
      throw new ApiError('网络连接失败，请检查网络后重试', 'network', 0, { opId });
    }
    try {
      bodyText = await response.text();
      payload = bodyText ? JSON.parse(bodyText) : null;
    } catch (error) {
      payload = null;
    }
    const transient = !payload && (response.status === 429 || response.status >= 500);
    if (transient && attempt < 2) continue;
    break;
  }
  const upstreamHeader = response.headers && response.headers.get ? response.headers.get('x-upstream-status') : '';
  const upstreamStatus = upstreamHeader && Number.isFinite(Number(upstreamHeader)) ? Number(upstreamHeader) : undefined;
  if (!response.ok || !payload || payload.ok !== true) {
    const detail = payload && payload.error;
    let message = (detail && detail.message) || '';
    if (!message) {
      message = '请求失败（HTTP ' + response.status + '）';
      // 非 JSON 响应（例如 Cloudflare 边缘 / Worker 运行时的 503 错误页）带上正文摘要，便于判断是谁返回的。
      if (!payload) {
        const snippet = String(bodyText || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
        if (snippet) message += '：' + snippet;
      }
    }
    throw new ApiError(message, (detail && detail.code) || '', response.status, {
      upstreamStatus,
      opId: opId || (response.headers && response.headers.get ? (response.headers.get('x-op-id') || '') : ''),
    });
  }
  // 网易云 / B 站业务接口成功返回即记一次“使用”；埋点失败不影响业务。
  if (tracksToolUse(path)) {
    try { markUse(); } catch (error) { /* 忽略 */ }
  }
  return payload.data;
}

export function field(obj, ...names) {
  if (!obj) return undefined;
  for (const name of names) {
    if (obj[name] !== undefined && obj[name] !== null) return obj[name];
  }
  return undefined;
}

// 文件名清洗：去掉路径分隔符与非法字符；不用于 ZIP 内的目录路径。
export function safeName(value, fallback = 'file', max = 120) {
  let name = String(value == null ? '' : value)
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  if (name.length > max) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
    name = name.slice(0, max - ext.length) + ext;
  }
  return name || fallback;
}

export function trimExt(name) {
  return String(name || '').replace(/\.(mp3|flac|m4a|mp4|m4s|aac|ogg|wav|json|xml|txt|zip)$/i, '');
}

export function fmtCount(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('zh-CN');
}

export function fmtSize(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = value;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return (i ? v.toFixed(1) : String(Math.round(v))) + ' ' + units[i];
}

export function fmtSpeed(bytesPerSecond) {
  const v = Number(bytesPerSecond || 0);
  if (!Number.isFinite(v) || v <= 0) return '—';
  return fmtSize(v) + '/s';
}

export function fmtMs(ms) {
  let total = Math.max(0, Math.round(Number(ms || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => (n < 10 ? '0' + n : String(n));
  return h ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s);
}

export function fmtSec(seconds) {
  let total = Math.max(0, Math.round(Number(seconds || 0)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => (n < 10 ? '0' + n : String(n));
  return h ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s);
}

// 上游时间戳可能是秒也可能是毫秒：大于 1e12 视为毫秒。
export function fmtDate(value) {
  const n = Number(value || 0);
  if (!n) return '—';
  const ms = n > 1e12 ? n : n * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (x) => (x < 10 ? '0' + x : String(x));
  return d.getFullYear() + '.' + pad(d.getMonth() + 1) + '.' + pad(d.getDate());
}

export function fmtDateTime(date) {
  const d = date instanceof Date ? date : new Date(Number(date || Date.now()));
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (x) => (x < 10 ? '0' + x : String(x));
  return d.getFullYear() + '.' + pad(d.getMonth() + 1) + '.' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

export function stampCompact(date = new Date()) {
  const pad = (x) => (x < 10 ? '0' + x : String(x));
  return date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate()) + '_' + pad(date.getHours()) + pad(date.getMinutes());
}

// 封面走 /api/img 代理；网易云封面常见 3000×3000 原图，统一请求 400×400 缩略图省流量（B 站封面不动）。
export function proxyImg(url) {
  if (!url) return '';
  let target = String(url);
  try {
    const parsed = new URL(target, location.origin);
    const host = parsed.hostname.toLowerCase();
    if ((/^https?:$/.test(parsed.protocol)) && (host === 'music.126.net' || host.endsWith('.music.126.net'))) {
      parsed.searchParams.set('param', '400y400');
      target = parsed.toString();
    }
  } catch (error) {
    /* 保留原始地址 */
  }
  return '/api/img?url=' + encodeURIComponent(target);
}

export function coverHtml(url, extraClass = '') {
  const cls = 'bs-cover' + (extraClass ? ' ' + extraClass : '');
  if (!url) return '<span class="' + cls + ' is-empty" aria-hidden="true"></span>';
  return '<span class="' + cls + '"><img src="' + esc(proxyImg(url)) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-cover /></span>';
}

// 图片失败（上游防盗链或网络问题）时退成 NO COVER 占位，不显示破图。
export function bindCovers(root = document) {
  $$('img[data-cover]', root).forEach((img) => {
    const fail = () => {
      const wrap = img.parentElement;
      img.remove();
      if (wrap) wrap.classList.add('is-empty');
    };
    if (img.complete && img.naturalWidth === 0) fail();
    else img.addEventListener('error', fail, { once: true });
  });
}

// 代理链接的 fn 参数就是后端签名时用的文件名（含扩展名）。
export function filenameFromProxy(proxyUrl) {
  if (!proxyUrl) return '';
  try {
    const url = new URL(proxyUrl, location.origin);
    const fn = url.searchParams.get('fn') || '';
    return fn ? safeName(fn, '', 160) : '';
  } catch (error) {
    return '';
  }
}

export function setNotice(el, message, flag = '提示') {
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.dataset.flag = flag;
  el.textContent = message;
  el.hidden = false;
}

export function setNoticeHtml(el, html, flag = '提示') {
  if (!el) return;
  if (!html) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.dataset.flag = flag;
  el.innerHTML = html;
  el.hidden = false;
}

export function setBusy(button, on, label) {
  if (!button) return;
  if (on) {
    if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
    button.setAttribute('aria-busy', 'true');
    button.disabled = true;
    if (label) button.textContent = label;
  } else {
    button.removeAttribute('aria-busy');
    button.disabled = false;
    if (button.dataset.idleLabel) {
      button.textContent = button.dataset.idleLabel;
      delete button.dataset.idleLabel;
    }
  }
}

// 直链对话框：列出上游直链（不经过本站代理），每个链接可复制 / 打开；copy 由 app.js 统一代理。
export function openLinkDialog({ eyebrow = 'Direct link', title = '直链', desc = '', links = [] }) {
  const dialog = document.getElementById('link-dialog');
  if (!dialog) {
    toast('直链对话框不可用', 2200);
    return;
  }
  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  setText('link-dialog-eyebrow', eyebrow);
  setText('link-dialog-title', title);
  setText('link-dialog-desc', desc);
  const body = document.getElementById('link-dialog-body');
  if (body) {
    const rows = (Array.isArray(links) ? links : []).filter((link) => link && link.url);
    if (!rows.length) {
      body.innerHTML = '<p class="ef-empty">没有可用的直链。请改用「转发下载」，它会通过本站 /api/proxy 读取。</p>';
    } else {
      body.innerHTML = rows.map((link) =>
        '<div class="bs-link-row">' +
          '<div class="bs-link-head"><span class="ef-field">' + esc(link.label || '直链') + '</span>' + (link.note ? '<span class="ef-field bs-link-note">' + esc(link.note) + '</span>' : '') + '</div>' +
          '<input class="bs-link-url" type="text" readonly value="' + esc(link.url) + '" aria-label="' + esc((link.label || '直链') + ' 地址') + '" data-link-input />' +
          '<p class="ef-actions">' +
            '<button class="ef-btn small" type="button" data-copy-url="' + esc(link.url) + '">复制直链</button>' +
            '<a class="ef-btn small" href="' + esc(link.url) + '" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">打开直链</a>' +
          '</p>' +
        '</div>'
      ).join('');
    }
  }
  if (!dialog.open) {
    if (typeof dialog.showModal === 'function') {
      try { dialog.showModal(); } catch (error) { dialog.setAttribute('open', ''); }
    } else {
      dialog.setAttribute('open', '');
    }
  }
}

export function prefersReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function scrollToEl(el, block = 'nearest') {
  if (!el) return;
  try {
    el.scrollIntoView({ block, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  } catch (error) {
    /* 旧浏览器不支持 options */
  }
}

export const NETEASE_LEVELS = [
  { value: 'standard', label: '标准音质 128k', short: '标准', tier: 'free' },
  { value: 'exhigh', label: '极高音质 320k', short: '极高', tier: 'vip' },
  { value: 'lossless', label: '无损音质 FLAC', short: '无损', tier: 'vip' },
  { value: 'hires', label: 'Hi-Res 音质', short: 'Hi-Res', tier: 'vip' },
  { value: 'jyeffect', label: '高清环绕声', short: '环绕', tier: 'vip' },
  { value: 'sky', label: '沉浸环绕声', short: '沉浸', tier: 'svip' },
  { value: 'jymaster', label: '超清母带', short: '母带', tier: 'svip' },
  // 上游对 dolby 返回的是 AC-4 编码的 MP4（12 声道），多数播放器解不了，这里给出标注。
  { value: 'dolby', label: '杜比全景声', short: '杜比', tier: 'svip', hint: '需支持 AC-4 的播放器' },
];

export function neteaseLevelMeta(value) {
  return NETEASE_LEVELS.find((item) => item.value === value) || NETEASE_LEVELS[0];
}

export const BILI_QUALITY_LABELS = {
  127: '8K 超高清', 126: '杜比视界', 125: 'HDR 真彩', 120: '4K 超清',
  116: '1080P 60帧', 112: '1080P 高码率', 80: '1080P 高清', 74: '720P 60帧',
  64: '720P 高清', 32: '480P 清晰', 16: '360P 流畅',
};

export const BILI_QUALITY_SHORT = {
  127: '8K', 126: '杜比', 125: 'HDR', 120: '4K', 116: '1080P60',
  112: '1080P+', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P',
};

export function biliQualityLabel(qn) {
  return BILI_QUALITY_LABELS[Number(qn)] || ('清晰度 ' + qn);
}

export function biliQualityShort(qn) {
  return BILI_QUALITY_SHORT[Number(qn)] || String(qn);
}
