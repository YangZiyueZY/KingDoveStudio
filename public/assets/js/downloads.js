// 浏览器下载与 ZIP 打包任务队列。
// - 文件下载与打包都流式读取响应：默认 fetch(proxyUrl) 经 /api/proxy 代理，不依赖上游 CORS。
// - 条目带 directUrl 时（网易云音频）优先访问 302 直连地址，失败/超时/返回 HTML 自动回退代理；B 站仍只走代理。
// - 支持 File System Access API 时边下边写入选定文件/目录；不支持时回退到 Blob 下载。
// - ZIP 用 /assets/vendor/fflate.js 的 Zip + ZipPassThrough 流式写入（store 不压缩，音视频本身已压缩）。
import { Zip, ZipPassThrough } from '/assets/vendor/fflate.js';
import { $$, toast, esc, fmtSize, fmtSpeed, safeName, loadModule } from './common.js';
import { streamAudioWithTags } from './audio-tags.js';
import { getActiveOperationId } from './observe.js';
import {
  getDownloadMode, isNativeMode, getAskDownloadFallback, getNativeDirect302,
  getAria2RpcConfig, setDownloadMode, openCompatDialog, closeCompatDialog,
} from './settings.js';

const MAX_TASKS = 40;
const BLOB_WARN_BYTES = 1.5 * 1024 ** 3;
const tasks = [];
const listeners = new Set();
let seq = 0;
let progressTimer = 0;
let fallbackPromptOpen = false;
// 模块内记录最近一次 picker 非取消异常的时间（用于归因是否“选完位置但写入权限/磁盘失败”）。
const pickerHintWindowMs = 30000;

// ---------- 纯函数：aria2 清单 / RPC 请求构造 / 原生回退白名单（供测试与业务复用） ----------

export const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// 清洗 aria2 的 out 文件名：去掉换行、路径分隔与控制字符，防 CRLF 注入额外配置项。
export function sanitizeAria2Out(value, fallback = 'download') {
  const text = String(value == null ? '' : value)
    .replace(/[\r\n\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  return safeName(text || fallback, fallback, 160);
}

// 清洗 dir：去掉盘符、反斜杠、.. 路径穿越与换行，仅保留安全的相对目录段。
export function sanitizeAria2Dir(value) {
  const parts = String(value == null ? '' : value)
    .replace(/[\r\n\u0000-\u001f\u007f]/g, ' ')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..' && !/^[A-Za-z]:/.test(seg))
    .map((seg) => seg.replace(/[:*?"<>|]/g, '_').replace(/^\.+/, '').trim())
    .filter(Boolean);
  return parts.join('/');
}

function singleLine(value) {
  return String(value == null ? '' : value).replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').trim();
}

function absoluteProxyUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  try {
    const base = typeof location !== 'undefined' && location.origin ? location.origin : 'https://studio.sumuxi.cfd';
    return new URL(raw, base).href;
  } catch (error) {
    return raw;
  }
}

// 生成 aria2 输入文件文本（-i list.txt）：每个任务 1 行 URL + 缩进配置行。
// tasks: [{ url, name / filename, out, dir, referer, userAgent, isProxy, omitReferer, mirrorRewrite }]
export function buildAria2ListText(tasks, options = {}) {
  const opts = options || {};
  const list = Array.isArray(tasks) ? tasks : [];
  const lines = [
    '# KingDove Studio aria2 批量下载清单',
    '# 使用方法：aria2c -i list.txt',
    '# 注意：直链有时效（上游与 /api/proxy 签名链接通常约 2 小时过期），请尽快在本地开始下载。',
  ];
  let proxyCount = 0;
  list.forEach((item, index) => {
    if (!item) return;
    const rawUrl = singleLine(item.url || item.proxyUrl || '');
    if (!rawUrl) return;
    const isProxy = item.isProxy !== undefined ? Boolean(item.isProxy) : (rawUrl.indexOf('/api/proxy') !== -1 || rawUrl.indexOf('/api/dl') !== -1);
    // omitReferer 的任务（B 站去水印解析 TV 源）连镜像域名改写也一并跳过：上游直链的 host 与签名绑定。
    const url = isProxy ? absoluteProxyUrl(rawUrl) : (item.mirrorRewrite !== false && item.omitReferer !== true ? toMainlandMirrorUrl(rawUrl) : rawUrl);
    if (isProxy) proxyCount += 1;
    const out = sanitizeAria2Out(item.out || item.filename || item.name, 'file_' + (index + 1));
    const dir = sanitizeAria2Dir(item.dir || opts.dir || '');
    const referer = singleLine(inferAria2Referer({
      url: rawUrl,
      service: item.service || '',
      referer: item.referer || opts.referer || '',
      omitReferer: item.omitReferer === true,
    }));
    const ua = singleLine(item.userAgent || item['user-agent'] || opts.userAgent || DESKTOP_UA);
    lines.push(url);
    lines.push('  out=' + out);
    if (dir) lines.push('  dir=' + dir);
    if (referer) lines.push('  header=Referer: ' + referer);
    lines.push('  header=User-Agent: ' + ua);
    lines.push('  max-connection-per-server=4');
    lines.push('  split=4');
  });
  if (proxyCount > 0) {
    lines.splice(3, 0, '# 提示：本清单含 ' + proxyCount + ' 个 /api/proxy 代理链接（2 小时过期，非永久直链），过期后需重新导出。');
  }
  return lines.join('\n') + '\n';
}

function shellQuote(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "'\\''") + "'";
}

// 生成单条 aria2c 命令文本（供“复制 aria2 命令”）。
export function buildAria2Command(task) {
  const item = task || {};
  const rawUrl = singleLine(item.url || item.proxyUrl || '');
  const isProxy = rawUrl.indexOf('/api/proxy') !== -1 || rawUrl.indexOf('/api/dl') !== -1;
  const url = isProxy ? absoluteProxyUrl(rawUrl) : rawUrl;
  const parts = ['aria2c', '--max-connection-per-server=4', '--split=4'];
  // omitReferer 的任务（B 站去水印解析 TV 源）连兜底的网易云 Referer 也不能加，否则上游会 403。
  const referer = item.omitReferer === true ? '' : singleLine(item.referer || 'https://music.163.com/');
  if (referer) parts.push('--referer=' + shellQuote(referer));
  parts.push('--user-agent=' + shellQuote(singleLine(item.userAgent || DESKTOP_UA)));
  const out = sanitizeAria2Out(item.out || item.filename || item.name, 'download');
  parts.push('--out=' + shellQuote(out));
  const dir = sanitizeAria2Dir(item.dir || '');
  if (dir) parts.push('--dir=' + shellQuote(dir));
  parts.push(shellQuote(url));
  return parts.join(' ');
}

// 构造单条 JSON-RPC 请求（token:secret 放 params 首参；无 secret 时不放 token 参数）。
export function buildAria2RpcRequest(id, method, params, secret) {
  const args = Array.isArray(params) ? params.slice() : [];
  if (secret) args.unshift('token:' + String(secret));
  return { jsonrpc: '2.0', id: String(id), method: method, params: args };
}

// 将海外解析常见的境外镜像或易 403 的 PCDN 直链改写为国内通用 UPOS 镜像（保留原 path 与签名 query）。
// 实测国内 UPOS（mirrorcos / mirrorali / mirrorhw）不严格校验 host 签名且对大陆客户端开放，下载可达 6MB/s+。
const CN_UPOS_MIRRORS = ['upos-sz-mirrorcos.bilivideo.com', 'upos-sz-mirrorali.bilivideo.com', 'upos-sz-mirrorhw.bilivideo.com'];
export function toMainlandMirrorUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(s)) return s;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    // 国内非 PCDN 的 *.bilivideo.com 且不含 cosov 的镜像保持原样
    if (host.endsWith('.bilivideo.com') && host.indexOf('cosov') < 0 && host.indexOf('mcdn') < 0) return s;
    // akamaized.net、cosov（海外 COS）、mcdn（PCDN，可能 IPv6）、mountaintoys、szbdyd 等改写为国内 UPOS 镜像
    if (host.endsWith('akamaized.net') || host.indexOf('cosov') >= 0 || host.indexOf('mcdn') >= 0 || host.indexOf('mountaintoys') >= 0 || host.endsWith('bilivideo.cn')) {
      u.protocol = 'https:';
      u.hostname = CN_UPOS_MIRRORS[0];
      return u.toString();
    }
  } catch (e) { /* 忽略非法 URL */ }
  return s;
}
// 根据任务 URL 或所属服务推断防盗链 Referer（绝不给 B 站链接误传网易云 Referer）。
export function inferAria2Referer(task) {
  const t = task || {};
  // 首行短路：显式声明 omitReferer 的任务（B 站去水印解析 TV 源：上游只认 BiliTV UA、不认 Referer）
  // 必须一无所获——只靠 referer:'' 会被下面的兜底逻辑改回 bilibili / netease Referer。
  if (t.omitReferer === true) return '';
  const rawUrl = String(t.url || '');
  // 本站签名代理/直连跳转链接由 Worker 端注入 Referer，外部工具访问本站不需要带特定 Referer
  if (rawUrl.indexOf('/api/proxy') !== -1 || rawUrl.indexOf('/api/dl') !== -1) {
    return t.referer === '' ? '' : (t.referer || '');
  }
  if (t.referer) return String(t.referer);
  if (t.service === 'bilibili' || /bilibili|bilivideo|hdslb|akamaized\.net/i.test(rawUrl)) return 'https://www.bilibili.com/';
  return 'https://music.163.com/';
}

// 构造单条 aria2.addUri 的 params（token 首参 + [url] + 选项对象）。
export function buildAria2AddUriParams(task, secret = '') {
  const t = task || {};
  const rawUrl = singleLine(t.url || '');
  const isProxy = rawUrl.indexOf('/api/proxy') !== -1 || rawUrl.indexOf('/api/dl') !== -1;
  const url = isProxy ? absoluteProxyUrl(rawUrl) : rawUrl;
  const optionsObj = {
    out: sanitizeAria2Out(t.out || t.name || t.filename, 'download'),
  };
  // 可选连接数（保守 4，避免部分 CDN 节点并发过高限速）
  optionsObj['max-connection-per-server'] = '4';
  optionsObj.split = '4';
  // 注意：不强推相对 dir（Windows 下 aria2 若以系统服务/快捷方式启动，工作目录可能无写权限导致 errorCode 13）；
  // 默认让 aria2 写入其自身配置的下载目录。仅当显式传入绝对路径 dir（如 D:/Downloads）时才传递。
  const dirRaw = String(t.dir || '').trim();
  if (/^(?:[A-Za-z]:[\/]|[\/])/.test(dirRaw)) optionsObj.dir = singleLine(dirRaw);
  // omitReferer 的任务（B 站去水印解析 TV 源）由 inferAria2Referer 首行短路返回 ''，这里就不会写 referer 选项。
  const referer = inferAria2Referer(t);
  if (referer) optionsObj.referer = referer;
  const ua = t.userAgent ? singleLine(t.userAgent) : (referer.indexOf('bilibili.com') >= 0 ? DESKTOP_UA : '');
  if (ua) optionsObj['user-agent'] = ua;
  return (secret ? ['token:' + String(secret)] : []).concat([[url], optionsObj]);
}

// 把任务列表分批构造成 system.multicall 请求。
// 注意：aria2 的 system.multicall 外层 params 只能是 [calls]（不能放 token，否则报错 'parameter at 0 has wrong type'），
// token 必须放在每个内层 method 的 params 首参。
export function buildAria2MulticallBatches(tasks, options = {}) {
  const opts = options || {};
  const size = Math.max(1, Math.min(20, Number(opts.batchSize) || 20));
  const secret = opts.secret || '';
  const list = (Array.isArray(tasks) ? tasks : []).filter((t) => t && t.url);
  const batches = [];
  let rpcId = Number(opts.startId) || 1000;
  for (let i = 0; i < list.length; i += size) {
    const slice = list.slice(i, i + size);
    const calls = slice.map((task) => ({
      methodName: 'aria2.addUri',
      params: buildAria2AddUriParams(Object.assign({ referer: task.referer || opts.referer || '' }, task), secret),
    }));
    batches.push({ jsonrpc: '2.0', id: String(rpcId++), method: 'system.multicall', params: [calls] });
  }
  return batches;
}
function isCancelLike(err, taskMeta) {
  const meta = taskMeta || {};
  if (meta._cancel || meta.cancelled || meta.status === 'cancelled') return true;
  if (err && (err.name === 'AbortError' || err.code === 'cancelled' || err.code === 'ABORT_ERR')) return true;
  return false;
}

// 原生回退白名单（纯函数）：只在“单文件、非转换、非 ZIP”且属于浏览器保存能力/磁盘/权限问题时建议兼容模式。
export function shouldOfferNativeFallback(err, taskMeta) {
  const meta = taskMeta || {};
  const e = err || {};
  if (isCancelLike(e, meta)) return false;
  if (meta.isZip || meta.isMulti || meta.transform) return false;
  const code = String(e.code || '');
  const phase = String(e.phase || '');
  const name = String(e.name || '');
  const status = Number(e.httpStatus || e.status || 0);
  const bizCode = String(e.bizCode || '');
  if (code === 'bad_signature' || code === 'upstream_error' || bizCode === 'bad_signature') return false;
  if (phase === 'fetch-http' || status) {
    if ([401, 403, 404, 502, 567].indexOf(status) !== -1) return false;
    if (status >= 400) return false;
  }
  if (code === 'network' || phase === 'convert' || code === 'convert_error' || phase === 'remux' || code === 'remux_error') return false;
  if (phase === 'stream-body' || phase === 'fetch-http') return false;

  if (code === 'capability_missing' || phase === 'capability' || name === 'NotSupportedError') return true;
  if (name === 'QuotaExceededError') return true;
  if (phase === 'write-sink' && ['NotAllowedError', 'SecurityError', 'QuotaExceededError', 'InvalidStateError'].indexOf(name) !== -1) return true;
  // 辅助归因：30 秒内 picker 抛过非取消错误且本次落入 blob 模式失败（非 HTTP/网络错误）。
  if (meta.pickedMode === 'blob' && phase !== 'stream-body') {
    if (e.pickerFallback || meta.pickerFallback || e.pickerRecent || meta.pickerRecent) return true;
    try {
      const last = typeof window !== 'undefined' ? window.__BS_PICKER_LAST_ERROR__ : null;
      if (last && Date.now() - Number(last.ts || 0) < pickerHintWindowMs) return true;
    } catch (err2) { /* 忽略 */ }
  }
  return false;
}

export function createDownloadError(message, options = {}) {
  const opts = options || {};
  const cause = opts.cause;
  const causeIsError = cause instanceof Error;
  const causeMessage = cause && typeof cause.message === 'string' ? cause.message : '';
  const causeName = cause && typeof cause.name === 'string' ? cause.name : '';
  // 始终新建普通 Error，不直接改写 cause 本体：DOMException 的 name/message 是只读 getter，
  // 严格模式下赋值会抛 "Cannot set property name of which has only a getter"，把真实失败原因
  // 盖成 TypeError，还会让 shouldOfferNativeFallback 丢失 name（兼容模式回退失效）。
  const err = new Error(message || causeMessage || '下载失败');
  if (opts.name) err.name = String(opts.name);
  else if (causeName) err.name = causeName;
  else if (!err.name) err.name = 'Error';
  if (opts.code) err.code = opts.code;
  else if (causeIsError && cause.code !== undefined && cause.code !== null && cause.code !== '') err.code = cause.code;
  if (opts.phase) err.phase = opts.phase;
  if (cause) err.cause = cause;
  if (opts.httpStatus !== undefined) err.httpStatus = opts.httpStatus;
  if (opts.bizCode !== undefined) err.bizCode = opts.bizCode;
  if (opts.upstreamStatus !== undefined) err.upstreamStatus = opts.upstreamStatus;
  return err;
}

// 从 URL 或 filename 猜测常见媒体 MIME（保持 ZIP 等二进制默认 application/octet-stream 不变）。
export function mimeForFilename(filename, fallback = 'application/octet-stream') {
  const m = /\.([a-z0-9]+)$/i.exec(String(filename || ''));
  const ext = m ? m[1].toLowerCase() : '';
  const map = {
    mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg',
    mp4: 'video/mp4', m4s: 'video/mp4', webm: 'video/webm', zip: 'application/zip', lrc: 'text/plain', txt: 'text/plain', json: 'application/json',
  };
  return map[ext] || fallback;
}

export function subscribeTasks(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function taskList() {
  return tasks;
}

export function activeCount() {
  return tasks.filter((task) => !task.finishedAt).length;
}

function emit() {
  for (const fn of listeners) {
    try {
      fn(tasks);
    } catch (error) {
      console.error('task listener failed', error);
    }
  }
}

function emitSoon() {
  if (progressTimer) return;
  progressTimer = setTimeout(() => {
    progressTimer = 0;
    emit();
  }, 140);
}

// 读取响应声明的文件总大小：优先 content-length；代理返回流式响应时 Cloudflare 会去掉
// content-length，但 206 响应的 content-range（bytes start-end/total）里仍带有总大小。
export function responseTotalBytes(response) {
  const headers = response && response.headers;
  if (!headers || typeof headers.get !== 'function') return 0;
  const len = Number(headers.get('content-length') || 0);
  if (Number.isFinite(len) && len > 0) return len;
  const range = String(headers.get('content-range') || '');
  const m = /\/\s*(\d+)\s*$/.exec(range);
  const total = m ? Number(m[1]) : 0;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

async function readResponseBlob(response, onProgress) {
  const total = responseTotalBytes(response);
  const type = response.headers.get('content-type') || 'application/octet-stream';
  if (response.body) {
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      let readOut;
      try {
        readOut = await reader.read();
      } catch (error) {
        throw createDownloadError('读取数据流中断：' + (error && error.message ? error.message : String(error)), { phase: 'stream-body', code: 'stream_error', cause: error });
      }
      const { done, value } = readOut;
      if (done) break;
      if (value && value.length) {
        chunks.push(value);
        loaded += value.length;
        if (typeof onProgress === 'function') onProgress(loaded, total);
      }
    }
    if (total > 0 && loaded < total) {
      throw createDownloadError('下载不完整：只收到 ' + loaded + ' / ' + total + ' 字节，请重试', {
        phase: 'stream-body', code: 'stream_incomplete',
      });
    }
    return new Blob(chunks, { type });
  }
  let rawBuf;
  try {
    rawBuf = await response.arrayBuffer();
  } catch (error) {
    throw createDownloadError('读取响应内容失败：' + (error && error.message ? error.message : String(error)), { phase: 'stream-body', code: 'stream_error', cause: error });
  }
  const buf = new Uint8Array(rawBuf);
  if (typeof onProgress === 'function') onProgress(buf.length, total || buf.length);
  return new Blob([buf], { type });
}

async function writeBodyToSink(body, write, { filename, tag, signal } = {}) {
  if (!body) return;
  if (tag) {
    // 手动迭代 async generator，兼容旧内核（避免 for-await 语法）。
    const iterable = streamAudioWithTags(body, { filename, tag, signal });
    const iter = iterable[Symbol.asyncIterator]();
    for (;;) {
      const step = await iter.next();
      if (step.done) break;
      await writeTaggedChunk(step.value, write, filename);
    }
    return;
  }
  const reader = body.getReader();
  for (;;) {
    let readOut;
    try {
      readOut = await reader.read();
    } catch (error) {
      throw createDownloadError('读取数据流中断：' + (error && error.message ? error.message : String(error)), { phase: 'stream-body', code: 'stream_error', cause: error });
    }
    const { done, value } = readOut;
    if (done) break;
    await writeWithPhase(write, value);
  }
}

async function writeWithPhase(write, value) {
  try {
    await write(value);
  } catch (error) {
    throw createDownloadError(error && error.message ? error.message : String(error), {
      name: (error && error.name) || 'Error', code: error && error.code, phase: 'write-sink', cause: error,
    });
  }
}

// 标签写入失败（streamAudioWithTags 内部抛错）标记为 tag_error（不混入 convert 转换失败白名单）。
async function writeTaggedChunk(value, write, filename) {
  try {
    await write(value);
  } catch (error) {
    throw createDownloadError(error && error.message ? error.message : String(error), {
      name: (error && error.name) || 'Error', code: error && error.code, phase: 'write-sink', cause: error,
    });
  }
}

function newTask(patch) {
  const base = {
    id: 't' + (++seq) + '_' + Date.now().toString(36),
    kind: 'file',
    title: '下载任务',
    filename: '',
    status: 'queued',
    loaded: 0,
    total: 0,
    progress: 0,
    speed: 0,
    entries: [],
    error: '',
    saveMode: 'blob',
    createdAt: Date.now(),
    finishedAt: 0,
    controller: null,
    _cancel: false,
    _speed: null,
  };
  if (patch) Object.assign(base, patch);
  return base;
}

function pushTask(task) {
  tasks.unshift(task);
  while (tasks.length > MAX_TASKS) {
    let index = -1;
    for (let i = tasks.length - 1; i >= 0; i -= 1) {
      if (tasks[i].finishedAt) {
        index = i;
        break;
      }
    }
    if (index < 0) break;
    tasks.splice(index, 1);
  }
  emit();
}

function abortError() {
  try {
    return new DOMException('已取消', 'AbortError');
  } catch (error) {
    const err = new Error('已取消');
    err.name = 'AbortError';
    return err;
  }
}

async function responseErrorInfo(response) {
  let bizCode = '';
  let message = 'HTTP ' + response.status;
  try {
    const payload = await response.json();
    if (payload && payload.error) {
      if (payload.error.message) message = payload.error.message;
      if (payload.error.code) bizCode = String(payload.error.code);
    }
  } catch (error) {
    /* 不是 JSON：退回 HTTP 状态 */
  }
  const upstreamHeader = response.headers && response.headers.get ? response.headers.get('x-upstream-status') : '';
  const upstreamStatus = upstreamHeader && Number.isFinite(Number(upstreamHeader)) ? Number(upstreamHeader) : undefined;
  return { message, bizCode, httpStatus: response.status, upstreamStatus };
}

async function responseError(response) {
  const info = await responseErrorInfo(response);
  return info.message;
}

async function httpDownloadError(response, prefix) {
  const info = await responseErrorInfo(response);
  const msg = (prefix || '下载失败') + '：' + info.message + (info.upstreamStatus ? '（上游 HTTP ' + info.upstreamStatus + '）' : '');
  return createDownloadError(msg, {
    name: 'DownloadHttpError',
    code: info.bizCode || ('http_' + info.httpStatus),
    phase: 'fetch-http',
    httpStatus: info.httpStatus,
    bizCode: info.bizCode,
    upstreamStatus: info.upstreamStatus,
  });
}

// ---------- 直连优先 / 代理回退 ----------

const DIRECT_FIRST_TIMEOUT_MS = 12000;

// 把外部取消信号联动到直连请求自己的 controller，用来区分“用户取消”与“首响应超时”。
function linkAbortSignal(signal, controller) {
  if (!signal) return () => {};
  if (signal.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

async function cancelBody(response) {
  try {
    if (response && response.body) await response.body.cancel();
  } catch (error) {
    /* 响应体已结束或不可取消，不影响回退 */
  }
}

// 直连（302 后的 CDN 地址）优先，只有拿到成功响应才返回。
// - directUrl 为空或与 proxyUrl 相同时直接走 proxy，保持旧行为（B 站条目即如此）。
// - 直连首响应 12 秒超时；超时或网络失败回退 proxy，不当作“用户取消”。
// - 外部 signal 取消时直接抛 AbortError，不回退。
// - 直连非 2xx 或返回 text/html（错误页）时先 cancel 响应体再回退。
// - 不加自定义请求头、不改 credentials、不使用 no-cors、不加 Range。
// - proxy 响应原样返回（含非 2xx），由调用方沿用 responseError 逻辑并保留各自的错误前缀。
function withOpQuery(rawUrl, opId) {
  try {
    const u = new URL(String(rawUrl || ''), location.origin);
    if (opId && u.origin === location.origin && u.pathname.indexOf('/api/') === 0 && !u.searchParams.get('op')) {
      u.searchParams.set('op', opId);
      return u.origin === location.origin && String(rawUrl).charAt(0) === '/' ? u.pathname + u.search : u.toString();
    }
  } catch (e) { /* 忽略 */ }
  return rawUrl;
}

export async function fetchWithDirectFallback({ directUrl = '', proxyUrl, signal, timeoutMs = DIRECT_FIRST_TIMEOUT_MS, onFallback } = {}) {
  const direct = typeof directUrl === 'string' ? directUrl : '';
  const opId = getActiveOperationId();
  const proxy = withOpQuery(proxyUrl, opId);
  if (direct && direct !== proxy) {
    const startedAt = performance.now();
    let fallbackReason = '';
    let directStatus = 0;
    const controller = new AbortController();
    const unlink = linkAbortSignal(signal, controller);
    const timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || DIRECT_FIRST_TIMEOUT_MS));
    let response = null;
    try {
      response = await fetch(direct, {
        credentials: 'same-origin',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      unlink();
      if (signal && signal.aborted) throw abortError();
      // 首响应超时或网络失败：继续下面的 proxy 回退
      fallbackReason = error && error.name === 'AbortError' ? 'timeout' : 'network';
    }
    if (response) {
      clearTimeout(timer);
      directStatus = response.status;
      const type = String(response.headers.get('content-type') || '').toLowerCase();
      if (response.ok && type.indexOf('text/html') < 0) {
        // 直连成功：保留外部 signal 与 controller 的联动，流式读取期间用户取消仍能中断请求。
        return response;
      }
      fallbackReason = response.ok ? 'html-content' : 'http-' + response.status;
      await cancelBody(response);
      unlink();
    }
    if (fallbackReason && typeof onFallback === 'function') {
      let finalHost = '';
      try { finalHost = new URL(proxy, location.origin).hostname; } catch (e) { finalHost = ''; }
      try {
        onFallback({ reason: fallbackReason, httpStatus: directStatus, ms: Math.round(performance.now() - startedAt), finalHost });
      } catch (e) { /* 回调异常不影响下载 */ }
    }
  }
  try {
    return await fetch(proxy, { credentials: 'same-origin', signal });
  } catch (error) {
    if ((signal && signal.aborted) || (error && error.name === 'AbortError')) throw abortError();
    throw createDownloadError('网络连接失败（' + (error && error.message ? error.message : 'NetworkError') + '）', {
      name: (error && error.name) || 'TypeError', code: 'network', phase: 'fetch-network', cause: error,
    });
  }
}

function touchSpeed(task) {
  const now = performance.now();
  const sample = task._speed;
  if (!sample) {
    task._speed = { at: now, loaded: task.loaded };
    return;
  }
  const dt = now - sample.at;
  if (dt < 500) return;
  const inst = Math.max(0, (task.loaded - sample.loaded) / (dt / 1000));
  task.speed = task.speed > 0 ? task.speed * 0.55 + inst * 0.45 : inst;
  task._speed = { at: now, loaded: task.loaded };
}

// 整体进度：大小都已知时按字节；有未知大小的流时按已完成条目数 + 当前条目已知比例估算。
// 注意：只要还有条目大小未知，就不能把“已知条目的合计”当 task.total（例如只剩说明.txt 的几百字节）。
export function recompute(task) {
  const entries = task.entries;
  if (!entries.length) {
    task.progress = 0;
    task.loaded = 0;
    return;
  }
  let allKnown = true;
  let knownTotal = 0;
  let knownLoaded = 0;
  let loaded = 0;
  let doneCount = 0;
  for (const entry of entries) {
    loaded += entry.loaded || 0;
    if (entry.status === 'done') doneCount += 1;
    if (entry.total > 0) {
      knownTotal += entry.total;
      knownLoaded += Math.min(entry.loaded || 0, entry.total);
    } else {
      allKnown = false;
    }
  }
  task.loaded = loaded;
  if (doneCount === entries.length) {
    task.progress = 1;
    if (allKnown && knownTotal > 0) task.total = knownTotal;
    return;
  }
  if (allKnown && knownTotal > 0) {
    task.total = knownTotal;
    task.progress = Math.max(0, Math.min(0.999, knownLoaded / knownTotal));
    return;
  }
  let frac = 0;
  for (const entry of entries) {
    if (entry.status === 'done') frac += 1;
    else if (entry.status === 'running' && entry.total > 0) frac += Math.max(0, Math.min(1, (entry.loaded || 0) / entry.total));
  }
  task.progress = Math.max(0, Math.min(0.999, frac / entries.length));
  // 有未知大小时不显示“部分合计”，清 0 让界面只显示已下载量，等大小齐全后再显示总和。
  task.total = 0;
}

function acceptFor(filename) {
  const match = /\.([a-z0-9]+)$/i.exec(filename || '');
  const ext = match ? '.' + match[1].toLowerCase() : '';
  const table = {
    '.zip': ['application/zip', '.zip'],
    '.mp4': ['video/mp4', '.mp4'],
    '.m4s': ['video/iso.segment', '.m4s'],
    '.m4a': ['audio/mp4', '.m4a'],
    '.mp3': ['audio/mpeg', '.mp3'],
    '.flac': ['audio/flac', '.flac'],
    '.json': ['application/json', '.json'],
    '.xml': ['application/xml', '.xml'],
    '.txt': ['text/plain', '.txt'],
  };
  const hit = table[ext];
  if (!hit) return undefined;
  return [{ description: hit[1].slice(1).toUpperCase() + ' 文件', accept: { [hit[0]]: [hit[1]] } }];
}

export function pickFileToSave(filename) { return pickFile(filename); }

// 返回 null 表示用户在保存对话框里取消；其余情况回退到 Blob（记录非取消错误供后续归因）。
async function pickFile(filename) {
  const picker = typeof window.showSaveFilePicker === 'function' ? window.showSaveFilePicker.bind(window) : null;
  if (!picker || typeof Blob === 'undefined') return { mode: 'blob', filename };
  try {
    const options = { suggestedName: filename };
    const types = acceptFor(filename);
    if (types) options.types = types;
    const handle = await picker(options);
    return { mode: 'fs', handle, filename: handle.name || filename };
  } catch (error) {
    if (error && error.name === 'AbortError') return null;
    if (error && ['NotAllowedError', 'SecurityError', 'QuotaExceededError'].indexOf(error.name) !== -1) {
      try {
        window.__BS_PICKER_LAST_ERROR__ = { name: error.name, message: error.message || '', ts: Date.now() };
      } catch (e) { /* 忽略 */ }
    }
    return { mode: 'blob', filename };
  }
}

async function pickDirectory() {
  const picker = typeof window.showDirectoryPicker === 'function' ? window.showDirectoryPicker.bind(window) : null;
  if (!picker) return { mode: 'blob' };
  try {
    const handle = await picker({ mode: 'readwrite' });
    return { mode: 'dir', handle };
  } catch (error) {
    if (error && error.name === 'AbortError') return null;
    try {
      window.__BS_PICKER_LAST_ERROR__ = { name: (error && error.name) || 'Error', message: (error && error.message) || '', ts: Date.now() };
    } catch (e) { /* 忽略 */ }
    return { mode: 'blob' };
  }
}

function fsSink(handle) {
  const ready = handle.createWritable();
  ready.catch(() => {});
  // 标记 promise 失败为 write-sink，保留原始 name（QuotaExceededError / NotAllowedError 等）。
  const wrapped = ready.catch((error) => {
    throw createDownloadError(error && error.message ? error.message : String(error), {
      name: (error && error.name) || 'Error', phase: 'write-sink', code: error && error.code, cause: error,
    });
  });
  wrapped.catch(() => {});
  return {
    mode: 'fs',
    async write(chunk) {
      const writable = await wrapped;
      await writable.write(chunk);
    },
    async close() {
      const writable = await wrapped;
      await writable.close();
    },
    async abort() {
      try {
        const writable = await ready;
        await writable.abort();
      } catch (error) {
        /* 已经关闭或失败 */
      }
    },
  };
}

export function triggerBlob(chunks, filename, mime) {
  if (typeof Blob === 'undefined' || !URL || typeof URL.createObjectURL !== 'function') {
    throw createDownloadError('当前浏览器不支持 Blob 内存下载（缺少 Blob / createObjectURL 能力）', {
      name: 'NotSupportedError', code: 'capability_missing', phase: 'capability',
    });
  }
  const blob = new Blob(chunks, { type: mime || mimeForFilename(filename) });
  let url;
  try {
    url = URL.createObjectURL(blob);
  } catch (error) {
    throw createDownloadError('创建内存下载地址失败：' + (error && error.message ? error.message : String(error)), {
      name: (error && error.name) || 'Error', phase: 'write-sink', cause: error,
    });
  }
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName(filename, 'download');
  link.rel = 'noopener';
  link.style.display = 'none';
  (document.body || document.documentElement).appendChild(link);
  try { link.click(); } finally { link.remove(); }
  // 手机系统下载器启动较慢，5 分钟后再释放 Blob URL，避免读不到文件。
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ } }, 10 * 60 * 1000);
  return url;
}

function blobSink(filename, task) {
  const chunks = [];
  return {
    mode: 'blob',
    async write(chunk) {
      chunks.push(chunk);
    },
    async close() {
      const url = triggerBlob(chunks, filename, task && task._mimeOverride);
      if (task) {
        task._lastBlobUrl = url;
        task._lastBlobCreatedAt = Date.now();
        setTimeout(() => { if (task && task._lastBlobUrl === url) task._lastBlobUrl = ''; }, 5 * 60 * 1000);
      }
    },
    async abort() {
      chunks.length = 0;
    },
  };
}

function uniqueName(name, used) {
  let out = String(name || 'file').replace(/^\/+/, '') || 'file';
  if (!used.has(out)) {
    used.add(out);
    return out;
  }
  const slash = out.lastIndexOf('/');
  const dir = slash >= 0 ? out.slice(0, slash + 1) : '';
  const leaf = slash >= 0 ? out.slice(slash + 1) : out;
  const dot = leaf.lastIndexOf('.');
  const base = dot > 0 ? leaf.slice(0, dot) : leaf;
  const ext = dot > 0 ? leaf.slice(dot) : '';
  let n = 2;
  while (used.has(dir + base + ' (' + n + ')' + ext)) n += 1;
  out = dir + base + ' (' + n + ')' + ext;
  used.add(out);
  return out;
}

function failTask(task, error) {
  if (task.finishedAt) return;
  task.status = task._cancel ? 'cancelled' : 'error';
  if (!task._cancel) recordTaskFailure(task, error);
  if (!task._cancel) task.error = error && error.message ? error.message : String(error || '未知错误');
  task.finishedAt = Date.now();
  task.speed = 0;
  task.controller = null;
  emit();
}

// 记录失败原因的结构化字段（只在内存保留，不展示完整签名 URL）并上报遥测。
function recordTaskFailure(task, error) {
  const e = error || {};
  let targetHost = '';
  try {
    const raw = task._directUrl || task._sourceUrl || '';
    targetHost = raw ? new URL(raw, location.origin).hostname : '';
  } catch (err) { targetHost = ''; }
  task._rawError = {
    name: e.name || 'Error',
    code: e.code || '',
    phase: e.phase || '',
    httpStatus: e.httpStatus || e.status || 0,
    upstreamStatus: e.upstreamStatus,
    bizCode: e.bizCode || '',
    targetHost,
    operationId: task.operationId || '',
  };
  const tracker = task._tracker;
  try {
    if (tracker && typeof tracker.fail === 'function') {
      tracker.fail(e, {
        stage: e.phase || 'download',
        saveMode: task.saveMode,
        channel: 'web',
        httpStatus: e.httpStatus || e.status || 0,
        upstreamHttp: e.upstreamStatus,
        bizCode: e.bizCode || e.code || '',
        targetHost: targetHost || '',
        proxyUrl: task._sourceUrl || '',
        context: { code: e.code || '', name: e.name || '', upstreamStatus: e.upstreamStatus },
      });
    } else if (typeof window !== 'undefined' && window.BSReport && typeof window.BSReport.sendEvent === 'function') {
      window.BSReport.sendEvent({
        category: 'download_error',
        severity: 'error',
        outcome: 'failed',
        kind: 'manual',
        message: String(task.error || '下载失败').slice(0, 240),
        stage: e.phase || 'download',
        service: task.service || '',
        action: 'download',
        saveMode: task.saveMode || '',
        channel: 'web',
        httpStatus: e.httpStatus || e.status || 0,
        bizCode: e.bizCode || '',
        upstreamHttp: e.upstreamStatus,
        targetHost,
        operationId: task.operationId || '',
        dedup_key: 'dl:' + (task.service || 'web') + ':' + (e.phase || '') + ':' + (e.code || '') + ':' + (e.name || ''),
      });
    }
  } catch (err) { /* 遥测失败不影响下载流程 */ }
}

function makeTracker(service, action, workId) {
  try {
    if (typeof window !== 'undefined' && typeof window.__BS_CREATE_OPERATION__ === 'function') {
      return window.__BS_CREATE_OPERATION__({ service, action, workId });
    }
  } catch (error) { /* 遥测未就绪时忽略 */ }
  return null;
}

export function createTaskOperation(service, action, workId) { return makeTracker(service, action, workId); }

function reportRecoveredFallback(info, task) {
  try {
    if (task && task._tracker && typeof task._tracker.warn === 'function') {
      task._tracker.warn({ message: '直连失败已回退代理成功', category: 'download_error', severity: 'warn', outcome: 'recovered', context: { fallback: info } });
      return;
    }
    if (typeof window !== 'undefined' && window.BSReport && typeof window.BSReport.sendEvent === 'function') {
      window.BSReport.sendEvent({
        category: 'download_error',
        severity: 'warn',
        outcome: 'recovered',
        kind: 'manual',
        message: '直连失败已回退代理成功',
        targetHost: info && info.finalHost ? info.finalHost : '',
        httpStatus: info && info.httpStatus ? info.httpStatus : 0,
        context: { fallback: info },
      });
    }
  } catch (error) { /* 忽略 */ }
}

export function cancelTask(id) {
  const task = tasks.find((item) => item.id === id);
  if (!task || task.finishedAt) return;
  task._cancel = true;
  if (task.controller) task.controller.abort();
  emit();
}

// ---------- 原生触发与兼容模式辅助 ----------

// 同步创建 <a download> 触发浏览器原生下载；同源 /api/proxy 用 _self（后端带 attachment 不跳页），
// 跨源链接用 _blank + noopener，避免丢失本站窗口控制权。
export function triggerNativeDownload(url, filename) {
  if (!url || typeof document === 'undefined') return false;
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName(filename, 'download', 160);
  link.rel = 'noopener';
  link.referrerPolicy = 'no-referrer';
  link.setAttribute('referrerpolicy', 'no-referrer');
  link.style.display = 'none';
  let sameOrigin = true;
  try {
    sameOrigin = new URL(url, location.origin).origin === location.origin || String(url).indexOf('blob:') === 0;
  } catch (error) { sameOrigin = String(url).indexOf('/') === 0; }
  link.target = sameOrigin ? '_self' : '_blank';
  (document.body || document.documentElement).appendChild(link);
  try { link.click(); } finally { link.remove(); }
  return true;
}

// 解析链接的剩余有效期（秒）；没有 exp 参数返回 Infinity。
export function proxyExpRemainingSec(url) {
  if (!url) return Infinity;
  try {
    const base = typeof location !== 'undefined' ? location.origin : 'https://studio.sumuxi.cfd';
    const u = new URL(url, base);
    const exp = u.searchParams.get('exp');
    if (!exp) return Infinity;
    const n = Number(exp);
    return Number.isFinite(n) ? n - Date.now() / 1000 : Infinity;
  } catch (error) {
    return Infinity;
  }
}

export function isProxyUrlFresh(url, minSeconds = 60) {
  return proxyExpRemainingSec(url) >= minSeconds;
}

// 辅助判断：{ count, transform, isZip, biliKind } -> { ok, reason }
// 辅助判断：兼容模式下单曲、批量与 ZIP 均允许，仅提示大批量内存占用风险
export function describeNativeLimit({ count = 1 } = {}) {
  if (Number(count) >= 5) return { ok: true, reason: '大批量下载将打包为 ZIP，一次性下载大量文件可能造成浏览器卡顿或闪退，建议分批。' };
  return { ok: true, reason: '' };
}

export function canDownloadInNative(entryLike) {
  if (!entryLike || (!entryLike.url && !entryLike.prepare)) return false;
  return true;
}

// 原生目标 URL：B 站绝不用裸 baseUrl（调用方传进来的 proxyUrl 就是 url 参数）；网易云仅在开启 302 子开关且有 directUrl 时用 directUrl。
function nativeTargetUrl({ url, directUrl, prefer302 }) {
  if (prefer302 === undefined ? getNativeDirect302() : prefer302) {
    if (directUrl && /^https?:\/\//i.test(directUrl)) return directUrl;
  }
  return url;
}

// 把原生移交记录写入任务列表（progress 保持真实值，标签写“已移交浏览器”）。
function pushHandedOffTask({ title, filename, url, directUrl, size = 0, service = '', workId = '' }) {
  const task = newTask({
    kind: 'file',
    title: title || filename || '浏览器下载',
    filename: filename || '',
    status: 'handed-off',
    saveMode: 'native',
    size: Number(size) || 0,
    total: Number(size) || 0,
    progress: 0,
    finishedAt: Date.now(),
    service,
    workId,
  });
  task.entries = [{ name: task.filename || 'download', loaded: 0, total: Number(size) || 0, status: 'handed-off' }];
  task._nativeUrl = nativeTargetUrl({ url, directUrl });
  task._nativeProxyUrl = url;
  task._nativeDirectUrl = directUrl || '';
  task._nativeFilename = task.filename;
  pushTask(task);
  return task;
}

function markTaskHandedOff(task, url, directUrl) {
  if (!task) return;
  task.status = 'handed-off';
  task.saveMode = 'native';
  task.finishedAt = Date.now();
  task.speed = 0;
  task.error = '';
  task._pendingNativeUrl = '';
  task._nativeProxyUrl = url;
  task._nativeDirectUrl = directUrl || task._directUrl || '';
  task._nativeUrl = nativeTargetUrl({ url, directUrl: task._nativeDirectUrl });
  for (const e of task.entries || []) { if (e.status !== 'done') e.status = 'handed-off'; }
  emit();
}

// 刷新签名链接：refreshUrl 可返回字符串或 { url, proxyUrl, directUrl }。
async function resolveFreshUrl(currentUrl, refreshUrl) {
  if (!refreshUrl || isProxyUrlFresh(currentUrl, 60)) return { url: currentUrl, directUrl: '' };
  const res = await refreshUrl();
  if (typeof res === 'string' && res) return { url: res, directUrl: '' };
  if (res && typeof res === 'object') {
    return { url: res.proxyUrl || res.url || currentUrl, directUrl: res.directUrl || '' };
  }
  return { url: currentUrl, directUrl: '' };
}

function describeFallbackReason(err) {
  const e = err || {};
  const detail = e.message ? String(e.message).replace(/^下载失败：/, '').slice(0, 90) : '';
  if (e.code === 'capability_missing' || e.phase === 'capability' || e.name === 'NotSupportedError') {
    return '当前浏览器不支持直接写入文件（缺少现代下载写入能力）';
  }
  if (e.name === 'QuotaExceededError') return '设备存储空间不足或浏览器配额已满：QuotaExceededError';
  if (e.phase === 'write-sink') return '写入文件失败（' + (e.name || '写入错误') + '）' + (detail ? '：' + detail : '');
  return detail || '内置下载通道保存失败';
}

// 原生回退弹窗：多任务同时失败只弹一次；兼容无 showModal 的老浏览器。
export function showNativeFallbackPrompt(info = {}) {
  if (typeof document === 'undefined') return null;
  if (fallbackPromptOpen) return null;
  fallbackPromptOpen = true;

  let dialog = document.getElementById('native-fallback-dialog');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'native-fallback-dialog';
    dialog.className = 'ef-dialog bs-native-dialog';
    dialog.innerHTML =
      '<div class="ef-panel cut-br">' +
        '<p class="ef-eyebrow slash">// Fallback</p>' +
        '<h2 id="native-fallback-title">开启浏览器兼容模式？</h2>' +
        '<div id="native-fallback-body"></div>' +
        '<div id="native-fallback-actions"></div>' +
      '</div>';
    document.body.appendChild(dialog);
  }
  const body = document.getElementById('native-fallback-body');
  const actions = document.getElementById('native-fallback-actions');
  const title = document.getElementById('native-fallback-title');
  if (title) title.textContent = info.title || '开启浏览器兼容模式？';

  const reason = describeFallbackReason(info.error || {});
  if (body) {
    body.innerHTML =
      '<p class="bs-native-reason">失败原因：<b>' + esc(reason) + '</b></p>' +
      '<ul class="bs-native-proscons">' +
        '<li><b>利：</b>下载过程与默认模式一致（保留任务进度与直连加速），无需手动选择保存位置，下载完成后直接弹出浏览器自带的保存弹窗。</li>' +
        '<li><b>弊：</b>文件先下载到网页内存再交由浏览器保存；批量下载会先打包成 ZIP 再保存，一次性下载大量文件可能占用较多内存、导致浏览器卡顿甚至闪退。</li>' +
      '</ul>' +
      '<p class="bs-native-warn"><strong>提示：专辑与批量下载会先打包成 ZIP 再触发浏览器保存。大批量文件请留意设备内存。</strong></p>' +
      '<p class="ef-field" id="native-fallback-status" role="status"></p>';
  }
  const release = () => { fallbackPromptOpen = false; };
  const onClose = () => release();
  if (!dialog._bsFallbackBound) {
    dialog._bsFallbackBound = true;
    dialog.addEventListener('close', () => { fallbackPromptOpen = false; });
    dialog.addEventListener('cancel', () => { fallbackPromptOpen = false; });
  }

  const finishNative = (persist) => {
    closeCompatDialog(dialog);
    release();
    if (persist) setDownloadMode('native');
    const infoErr = info.error;
    // 默认模式失败后重试：走兼容模式任务队列重新下载（直连优先），完成后弹出浏览器保存弹窗
    startFileTask({
      title: (info.task && info.task.title) || info.filename,
      filename: info.filename,
      url: info.url,
      directUrl: info.directUrl || '',
      tag: info.tag || null,
      transform: info.transform || null,
      service: info.service || 'netease',
      workId: info.workId || '',
      refreshUrl: info.refreshUrl || null,
      nativeOnce: !persist,
    });
    if (info.task && info.task.status !== 'cancelled') {
      // 旧失败任务保留为失败历史，新任务已进入任务列表开始下载
    }
    toast(persist ? '已开启浏览器兼容模式，已添加到下载任务' : '已添加到下载任务（本次用浏览器保存）', 3200);
  };
  if (actions) {
    actions.innerHTML =
      '<div class="bs-native-actions">' +
        '<button class="ef-btn go" type="button" data-native-choice="persist">开启兼容模式并下载本文件</button>' +
        '<button class="ef-btn" type="button" data-native-choice="once">仅本次用浏览器下载（不开启兼容模式）</button>' +
        '<button class="ef-btn small" type="button" data-native-choice="dismiss">暂不开启</button>' +
      '</div>';
  }
  if (dialog._bsChoiceHandler) dialog.removeEventListener('click', dialog._bsChoiceHandler);
  const onChoice = (event) => {
    const btn = event.target && event.target.closest ? event.target.closest('[data-native-choice]') : null;
    if (!btn) return;
    const choice = btn.getAttribute('data-native-choice');
    if (choice === 'persist') finishNative(true);
    else if (choice === 'once') finishNative(false);
    else {
      closeCompatDialog(dialog);
      release();
      if (info.onDismiss) { try { info.onDismiss(); } catch (e) { /* 忽略 */ } }
    }
  };
  dialog._bsChoiceHandler = onChoice;
  dialog.addEventListener('click', onChoice);

  openCompatDialog(dialog);
  if (info.task) {
    info.task.status = 'awaiting-native-choice';
    info.task.finishedAt = Date.now();
    info.task._pendingNativeUrl = info.url;
    emit();
  }
  return dialog;
}

// 原生模式下 B 站 DASH / 多分段等需要二选一的引导弹窗。
export function showNativeLimitPrompt({ title = '浏览器兼容模式限制', message = '', showTool = true, onChoose } = {}) {
  if (typeof document === 'undefined') return;
  let dialog = document.getElementById('native-fallback-dialog');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'native-fallback-dialog';
    dialog.className = 'ef-dialog bs-native-dialog';
    dialog.innerHTML = '<div class="ef-panel cut-br"><h2 id="native-fallback-title"></h2><div id="native-fallback-body"></div><div id="native-fallback-actions"></div></div>';
    document.body.appendChild(dialog);
  }
  if (dialog.open) closeCompatDialog(dialog);
  fallbackPromptOpen = false;
  const titleEl = document.getElementById('native-fallback-title');
  if (titleEl) titleEl.textContent = title;
  const body = document.getElementById('native-fallback-body');
  const actions = document.getElementById('native-fallback-actions');
  if (body) {
    body.innerHTML = '<p class="ef-notice" data-flag="模式限制">' + esc(message) + '</p>' +
      '<p class="ef-field">兼容模式只保存原始单文件，不做格式转换、歌词封面写入或 DASH 音视频合并。</p>';
  }
  if (actions) {
    actions.innerHTML =
      '<div class="bs-native-actions">' +
        '<button class="ef-btn go" type="button" data-limit-choice="auto">切回默认模式下载</button>' +
        (showTool ? '<button class="ef-btn" type="button" data-limit-choice="tool">用下载工具模式</button>' : '') +
        '<button class="ef-btn small" type="button" data-limit-choice="cancel">取消</button>' +
      '</div>';
  }
  if (dialog._bsLimitHandler) dialog.removeEventListener('click', dialog._bsLimitHandler);
  if (dialog._bsChoiceHandler) { dialog.removeEventListener('click', dialog._bsChoiceHandler); dialog._bsChoiceHandler = null; }
  const handler = (event) => {
    const btn = event.target && event.target.closest ? event.target.closest('[data-limit-choice]') : null;
    if (!btn) return;
    const v = btn.getAttribute('data-limit-choice');
    dialog.removeEventListener('click', handler);
    dialog._bsLimitHandler = null;
    closeCompatDialog(dialog);
    fallbackPromptOpen = false;
    if (v === 'auto' || v === 'tool') {
      setDownloadMode(v);
      if (typeof onChoose === 'function') {
        try { onChoose(v); } catch (e) { console.error(e); }
      }
    }
  };
  dialog._bsLimitHandler = handler;
  dialog.addEventListener('click', handler);
  openCompatDialog(dialog);
}

// ---------- 单文件下载 ----------

export async function startFileTask({ title, filename, url, directUrl = '', size = 0, tag = null, transform = null, prePicked = null, refreshUrl = null, service = '', workId = '', nativeOnce = false } = {}) {
  if (!url) {
    toast('没有可用的下载地址', 2400);
    return null;
  }
  const mode = nativeOnce ? 'native' : getDownloadMode();
  const isLocalBlob = url.indexOf('blob:') === 0;
  // 浏览器兼容模式：照常进任务队列拉流下载（直连优先/代理回退/转换与标签均保留），
  // 只是不弹「选择保存位置」框——文件下载完成后再用 Blob 触发浏览器自带下载弹窗。
  if (mode === 'native') {
    const task = newTask({
      kind: 'file',
      title: title || filename,
      filename,
      saveMode: 'native',
      service,
      workId,
      operationId: '',
      entries: [{ name: filename, loaded: 0, total: Number(size) || 0, status: 'queued' }],
    });
    task._sourceUrl = url;
    task._directUrl = directUrl || '';
    task._refreshUrl = refreshUrl || null;
    task._metaTransform = typeof transform === 'function';
    task._tracker = makeTracker(service || 'netease', 'download', workId || filename);
    if (task._tracker) task.operationId = task._tracker.id || '';
    pushTask(task);
    if (Number(size) > BLOB_WARN_BYTES) {
      toast('文件较大（>1.5GB），内存缓冲模式可能失败；建议切回默认模式选择保存位置', 4800);
    }
    const blobTarget = { mode: 'blob', filename };
    if (typeof transform === 'function') {
      runTransformedFileTask(task, url, blobTarget, tag, transform, directUrl).catch((error) => handleSingleFailure(task, error));
    } else {
      runFileTask(task, url, blobTarget, tag, directUrl).catch((error) => handleSingleFailure(task, error));
    }
    return task;
  }
  const pickedPromise = prePicked ? Promise.resolve(prePicked) : pickFile(filename);
  const picked = await pickedPromise;
  if (!picked) return null;
  const name = picked.filename || filename;
  const task = newTask({
    kind: 'file',
    title: title || name,
    filename: name,
    saveMode: picked.mode,
    service,
    workId,
    operationId: '',
    entries: [{ name, loaded: 0, total: Number(size) || 0, status: 'queued' }],
  });
  task._sourceUrl = url;
  task._directUrl = directUrl || '';
  task._refreshUrl = refreshUrl || null;
  task._hasTransform = typeof transform === 'function';
  task._metaTransform = typeof transform === 'function';
  task._tagObj = tag || null;
  task._transformFn = typeof transform === 'function' ? transform : null;
  task._tracker = makeTracker(service || 'netease', 'download', workId || filename);
  if (task._tracker) task.operationId = task._tracker.id || '';
  pushTask(task);
  if (picked.mode === 'blob' && Number(size) > BLOB_WARN_BYTES) {
    toast('文件超过 1.5GB，浏览器内存模式可能失败；建议用 Chrome / Edge 选择保存位置。', 4800);
  }
  if (typeof transform === 'function') {
    runTransformedFileTask(task, url, picked, tag, transform, directUrl).catch((error) => handleSingleFailure(task, error));
  } else {
    runFileTask(task, url, picked, tag, directUrl).catch((error) => handleSingleFailure(task, error));
  }
  return task;
}

function handleSingleFailure(task, error) {
  if (task.status === 'cancelled' || task._cancel) return;
  const phase = (error && error.phase) || 'download';
  task.error = error && error.message ? error.message : String(error || '未知错误');
  if (task.entries && task.entries[0] && task.entries[0].status !== 'done') {
    task.entries[0].status = 'error';
    task.entries[0].error = task.error;
  }
  task.status = 'error';
  task.finishedAt = Date.now();
  task.speed = 0;
  task.controller = null;
  recordTaskFailure(task, error);
  // 默认模式且开启询问、命中原生白名单时询问是否开启兼容模式。
  const meta = {
    isZip: false,
    isMulti: false,
    transform: task._metaTransform,
    pickedMode: task.saveMode,
    _cancel: task._cancel,
    status: task.status,
  };
  if (getDownloadMode() === 'auto' && getAskDownloadFallback() && shouldOfferNativeFallback(error, meta)) {
    const info = {
      task,
      error,
      url: task._sourceUrl || '',
      directUrl: task._directUrl || '',
      filename: task.filename,
      refreshUrl: task._refreshUrl,
      tag: task._tagObj || null,
      transform: task._transformFn || null,
      service: task.service || 'netease',
      workId: task.workId || '',
      onDismiss: () => { if (task.status === 'awaiting-native-choice') { task.status = 'error'; emit(); } },
    };
    const dialog = showNativeFallbackPrompt(info);
    if (!dialog) task.status = 'error';
    toast('下载失败：可开启兼容模式用浏览器直接下载', 3600);
  } else {
    toast('下载失败（' + phase + '）：' + task.filename, 3200);
  }
  recompute(task);
  emit();
}

// 手动迭代 async generator 并把标签写入阶段与写盘阶段分开标记。
async function pipeTaggedStream(body, options, write) {
  const iterable = streamAudioWithTags(body, options);
  const iter = iterable[Symbol.asyncIterator]();
  for (;;) {
    let step;
    try {
      step = await iter.next();
    } catch (error) {
      throw createDownloadError('标签写入处理失败：' + (error && error.message ? error.message : String(error)), { phase: 'tag', code: 'tag_error', cause: error });
    }
    if (step.done) break;
    try {
      await write(step.value);
    } catch (error) {
      if (error && error.phase) throw error;
      throw createDownloadError(error && error.message ? error.message : String(error), {
        name: (error && error.name) || 'Error', phase: 'write-sink', code: error && error.code, cause: error,
      });
    }
  }
}

async function readChunkSafe(reader) {
  try {
    return await reader.read();
  } catch (error) {
    throw createDownloadError('下载数据流中断：' + (error && error.message ? error.message : String(error)), {
      phase: 'stream-body', code: 'stream_error', cause: error,
    });
  }
}

function sleepMs(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// 发起下载请求（首个响应）时的抖动重试：边缘 429/5xx 或网络失败退避重试几次；4xx 业务错误立即抛。
async function fetchStartWithRetry(factory, signal, prefix) {
  let lastRes = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let res = null;
    try {
      res = await factory();
    } catch (error) {
      if (signal && signal.aborted) throw abortError();
      lastErr = error;
    }
    if (res) {
      if (res.ok) return res;
      if (res.status === 429 || res.status >= 500) {
        if (res.body) { try { await res.body.cancel(); } catch (e) { /* 忽略 */ } }
        lastRes = res;
      } else {
        throw await httpDownloadError(res, prefix);
      }
    }
    await sleepMs(700 * (attempt + 1));
  }
  if (lastRes) throw await httpDownloadError(lastRes, prefix);
  throw lastErr || createDownloadError('下载请求失败', { phase: 'fetch-network', code: 'network' });
}

// 可续传的流读取：代理/网络在长连接上被中途掐断（响应没有 content-length 可校验）时，
// 用 Range: bytes=<已读>- 续传同一个 URL，直到读满 total（最多 maxResume 次）。
// firstResponse 是已经拿到的首个成功响应；onChunk 负责消费每个字节块。
// 可续传的「响应读取器」：只实现 getReader()（与 ReadableStreamDefaultReader 同形），
// 供带标签写入（streamAudioWithTags / pipeTaggedStream）等按 body.getReader() 消费的路径使用。
// 流被提前掐断（读到的字节数 < 声明的 total）时，用 Range: bytes=<已读>- 续传同一链接，
// 直到读满（最多 maxResume 次），避免「下载不完整：只收到 X / Y 字节」。
export function openResumableReader(options) {
  const opts = options || {};
  const signal = opts.signal;
  const baseUrl = String(opts.url || '');
  const limit = Number(opts.maxResume) > 0 ? Number(opts.maxResume) : 40;
  let expected = Number(opts.total) > 0 ? Number(opts.total) : 0;
  const first = opts.firstResponse || null;
  if (!expected && first) expected = responseTotalBytes(first);
  let loaded = 0;
  let resumes = 0;
  let reader = first && first.body ? first.body.getReader() : null;
  let finished = false;

  const fetchRange = async () => {
    const resumeUrl = withOpQuery(baseUrl, getActiveOperationId());
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let res = null;
      try {
        res = await fetch(resumeUrl, { credentials: 'same-origin', headers: { Range: 'bytes=' + loaded + '-' }, signal: signal });
      } catch (error) {
        if (signal && signal.aborted) throw abortError();
        lastErr = error;
        res = null;
      }
      if (res) {
        if (res.status === 416) return 'done';
        if (res.ok) return res;
        if (res.status === 429 || res.status >= 500) {
          if (res.body) { try { await res.body.cancel(); } catch (error) { /* 忽略 */ } }
          lastErr = new Error('HTTP ' + res.status);
        } else {
          throw await httpDownloadError(res, '续传');
        }
      }
      await sleepMs(800 * (attempt + 1));
    }
    throw createDownloadError('续传请求失败（已下载 ' + loaded + ' 字节）：' + (lastErr && lastErr.message ? lastErr.message : '网络错误'), {
      name: (lastErr && lastErr.name) || 'Error', code: 'network', phase: 'fetch-network', cause: lastErr,
    });
  };

  const cancel = async () => {
    finished = true;
    if (reader) { try { await reader.cancel(); } catch (error) { /* 忽略 */ } }
  };

  const read = async () => {
    for (;;) {
      if (signal && signal.aborted) throw abortError();
      if (reader) {
        let out;
        try {
          out = await reader.read();
        } catch (error) {
          if (signal && signal.aborted) throw abortError();
          out = { done: true }; // 断流：交给下面的续传判断
        }
        if (!out.done) {
          if (out.value && out.value.length) loaded += out.value.length;
          return out;
        }
        reader = null;
      }
      if (finished) return { done: true };
      // 流结束：大小未知或已读满就收尾，否则按 Range 续传
      if (expected <= 0 || loaded >= expected) { finished = true; return { done: true }; }
      resumes += 1;
      if (resumes > limit) {
        throw createDownloadError('下载多次中断仍未读完整（已读 ' + loaded + ' / ' + expected + ' 字节），请稍后重试', {
          phase: 'stream-body', code: 'stream_incomplete',
        });
      }
      if (typeof opts.onResume === 'function') opts.onResume(loaded, expected, resumes);
      await sleepMs(500);
      const res = await fetchRange();
      if (res === 'done') { finished = true; return { done: true }; }
      if (!expected) {
        const t = responseTotalBytes(res);
        if (t > 0) {
          expected = t;
          if (typeof opts.onTotal === 'function') opts.onTotal(t);
        }
      }
      reader = res.body ? res.body.getReader() : null;
      if (!reader) { finished = true; return { done: true }; }
    }
  };

  return {
    getReader() { return { read: read, cancel: cancel }; },
    get loaded() { return loaded; },
    get total() { return expected; },
    get resumes() { return resumes; },
  };
}

export async function streamResumable(options) {
  const { firstResponse, signal, onChunk, onProgress, onResume, maxResume } = options || {};
  const baseUrl = String(options && options.url || '');
  const limit = Number(maxResume) > 0 ? Number(maxResume) : 40;
  let loaded = 0;
  let expected = Number(options && options.total) > 0 ? Number(options.total) : 0;
  let response = firstResponse || null;
  let resumes = 0;
  for (;;) {
    if (!response) {
      const resumeUrl = withOpQuery(baseUrl, getActiveOperationId());
      // 续传请求失败（边缘 503/429/网络抖动）时退避重试若干次；4xx 业务错误直接抛。
      let res = null;
      let lastErr = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          res = await fetch(resumeUrl, { credentials: 'same-origin', headers: { Range: 'bytes=' + loaded + '-' }, signal: signal });
        } catch (error) {
          if (signal && signal.aborted) throw abortError();
          res = null;
          lastErr = error;
        }
        if (res) {
          if (res.status === 416) return { loaded: loaded, total: expected };
          if (res.ok) break;
          if (res.status === 429 || res.status >= 500) {
            if (res.body) { try { await res.body.cancel(); } catch (e) { /* 忽略 */ } }
            lastErr = new Error('HTTP ' + res.status);
            res = null;
          } else {
            throw await httpDownloadError(res, '续传');
          }
        }
        await sleepMs(800 * (attempt + 1));
      }
      if (!res) {
        throw createDownloadError('续传请求失败（已下载 ' + loaded + ' 字节）：' + (lastErr && lastErr.message ? lastErr.message : '网络错误'), {
          name: (lastErr && lastErr.name) || 'Error', code: 'network', phase: 'fetch-network', cause: lastErr,
        });
      }
      response = res;
    }
    if (!expected) {
      const t = responseTotalBytes(response);
      if (t > 0) {
        expected = t;
        if (typeof options.onTotal === 'function') options.onTotal(t);
      }
    }
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        let out;
        try {
          out = await reader.read();
        } catch (error) {
          if (signal && signal.aborted) throw abortError();
          break; // 断流：交给下面的续传逻辑
        }
        if (out.done) break;
        const value = out.value;
        if (value && value.length) {
          await onChunk(value);
          loaded += value.length;
          if (typeof onProgress === 'function') onProgress(loaded, expected);
        }
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.length) {
        await onChunk(buf);
        loaded += buf.length;
        if (typeof onProgress === 'function') onProgress(loaded, expected);
      }
    }
    response = null;
    if (expected <= 0) return { loaded: loaded, total: 0 }; // 大小未知：以流结束为准
    if (loaded >= expected) return { loaded: loaded, total: expected };
    resumes += 1;
    if (resumes > limit) {
      throw createDownloadError('下载多次中断仍未读完整（已读 ' + loaded + ' / ' + expected + ' 字节），请稍后重试', {
        phase: 'stream-body', code: 'stream_incomplete',
      });
    }
    if (typeof onResume === 'function') onResume(loaded, expected, resumes);
    await sleepMs(500);
  }
}

// 带续传的整段下载（返回 Blob）：供“浏览器内重封装 MP4”等一次性读取场景复用。
export async function fetchResumableBlob(url, options) {
  const opts = options || {};
  const res = await fetch(url, { credentials: 'same-origin', signal: opts.signal });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 120); } catch (error) { /* 忽略 */ }
    throw new Error('下载失败（HTTP ' + res.status + '）' + (detail ? '：' + detail : ''));
  }
  const type = res.headers.get('content-type') || 'application/octet-stream';
  const chunks = [];
  await streamResumable({
    url: url,
    firstResponse: res,
    signal: opts.signal,
    total: responseTotalBytes(res),
    onChunk: async (value) => { chunks.push(value); },
    onProgress: opts.onProgress,
  });
  return new Blob(chunks, { type: type });
}


async function closeSinkSafe(sink) {
  try {
    await sink.close();
  } catch (error) {
    if (error && error.phase) throw error;
    throw createDownloadError(error && error.message ? error.message : String(error), {
      name: (error && error.name) || 'Error', phase: 'write-sink', code: error && error.code, cause: error,
    });
  }
}

function writeFailToTask(task, error, labelPrefix) {
  const msg = error && error.message ? error.message : String(error);
  task.status = 'error';
  task.error = msg;
  task.finishedAt = Date.now();
  task.speed = 0;
  recordTaskFailure(task, error);
  void labelPrefix;
}

function reportSuccess(task) {
  if (task._tracker && typeof task._tracker.succeed === 'function') {
    try { task._tracker.succeed({ saveMode: task.saveMode, receivedBytes: task.loaded }); } catch (e) { /* 忽略 */ }
  }
}

async function runFileTask(task, url, picked, tag, directUrl) {
  const controller = new AbortController();
  task.controller = controller;
  task.status = 'running';
  const entry = task.entries[0];
  entry.status = 'running';
  emit();
  let sink = null;
  try {
    const response = await fetchStartWithRetry(() => fetchWithDirectFallback({
      directUrl, proxyUrl: url, signal: controller.signal,
      onFallback: (info) => reportRecoveredFallback(info, task),
    }), controller.signal, '下载失败');
    const headerLen = responseTotalBytes(response);
    if (headerLen > 0) entry.total = headerLen;
    if (!response.body && typeof response.arrayBuffer !== 'function') {
      throw createDownloadError('当前浏览器不支持流式读取响应', { name: 'NotSupportedError', code: 'capability_missing', phase: 'capability' });
    }
    // 拿到成功响应后才创建目标文件；此前失败不会留下空文件，也不会提前占用保存位置。
    sink = picked.mode === 'fs' ? fsSink(picked.handle) : blobSink(task.filename, task);
    const writeChunk = async (value) => {
      if (task._cancel) throw abortError();
      if (!value || !value.length) return;
      try {
        await sink.write(value);
      } catch (error) {
        if (error && error.phase) throw error;
        throw createDownloadError(error && error.message ? error.message : String(error), {
          name: (error && error.name) || 'Error', phase: 'write-sink', code: error && error.code, cause: error,
        });
      }
      entry.loaded += value.length;
      recompute(task);
      touchSpeed(task);
      emitSoon();
    };
    const options = { filename: task.filename, tag, signal: controller.signal };
    if (response.body) {
      if (tag) {
        // 写标签的路径同样要断点续传：把响应流包成可续传读取器（按 Range 续到读满）。
        const resumable = openResumableReader({
          url: url,
          firstResponse: response,
          signal: controller.signal,
          total: entry.total,
          onTotal: (total2) => { if (total2 > 0) entry.total = total2; },
        });
        await pipeTaggedStream(resumable, options, writeChunk);
      } else {
        await streamResumable({
          url: url,
          firstResponse: response,
          signal: controller.signal,
          total: entry.total,
          onChunk: writeChunk,
          onTotal: (total2) => { if (total2 > 0) entry.total = total2; },
        });
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (tag) {
        const body = new Response(buf).body;
        if (body) await pipeTaggedStream(body, options, writeChunk);
        else if (buf.length) await writeChunk(buf);
      } else if (buf.length) {
        await writeChunk(buf);
      }
    }
    if (task._cancel) throw abortError();
    if (entry.total > 0 && entry.loaded < entry.total) {
      throw createDownloadError('下载不完整：只收到 ' + entry.loaded + ' / ' + entry.total + ' 字节，请重试', {
        phase: 'stream-body', code: 'stream_incomplete',
      });
    }
    await closeSinkSafe(sink);
    if (!entry.total || entry.loaded > entry.total) entry.total = entry.loaded;
    entry.loaded = entry.total;
    entry.status = 'done';
    task.status = 'done';
    task.finishedAt = Date.now();
    task.speed = 0;
    task.progress = 1;
    reportSuccess(task);
    toast(task.saveMode === 'native' ? '已下载完成，正在弹出浏览器保存…' : '已下载：' + task.filename, 2800);
  } catch (error) {
    if (sink) { try { await sink.abort(); } catch (e) { /* 忽略 */ } }
    if (task._cancel || (error && error.name === 'AbortError')) {
      entry.status = 'cancelled';
      task.status = 'cancelled';
      task.error = '';
      task.finishedAt = Date.now();
      task.speed = 0;
      toast('已取消：' + task.title, 2200);
    } else {
      entry.status = 'error';
      entry.error = error && error.message ? error.message : String(error);
      writeFailToTask(task, error);
      handleSingleFailure(task, error);
      return;
    }
  } finally {
    task.controller = null;
    recompute(task);
    emit();
  }
}

// 带浏览器本地转换的单文件下载：先拉源文件，转换，再按目标文件名写入并套用标签。
async function runTransformedFileTask(task, url, picked, tag, transform, directUrl) {
  const controller = new AbortController();
  task.controller = controller;
  task.status = 'running';
  const entry = task.entries[0];
  entry.status = 'running';
  emit();
  let sink = null;
  try {
    const response = await fetchWithDirectFallback({
      directUrl, proxyUrl: url, signal: controller.signal,
      onFallback: (info) => reportRecoveredFallback(info, task),
    });
    if (!response.ok) throw await httpDownloadError(response, '下载失败');
    const sourceBlob = await readResponseBlob(response, (loaded, total) => {
      if (total > 0) entry.total = total;
      entry.loaded = loaded;
      recompute(task);
      touchSpeed(task);
      emitSoon();
    });
    if (!entry.total || sourceBlob.size > entry.total) entry.total = sourceBlob.size;
    entry.loaded = entry.total;
    recompute(task);
    emitSoon();
    if (task._cancel) throw abortError();
    task.converting = true;
    emitSoon();
    let converted;
    try {
      converted = await transform(sourceBlob, { filename: task.filename, tag, signal: controller.signal });
    } catch (error) {
      throw createDownloadError('格式转换失败：' + (error && error.message ? error.message : String(error)), {
        name: (error && error.name) || 'Error', code: 'convert_error', phase: 'convert', cause: error,
      });
    } finally {
      task.converting = false;
      emitSoon();
    }
    if (task._cancel) throw abortError();
    const outBlob = converted instanceof Blob ? converted : new Blob([converted]);
    if (!outBlob.size) throw createDownloadError('转换后的文件为空', { code: 'convert_error', phase: 'convert' });
    entry.loaded = 0;
    entry.total = outBlob.size;
    recompute(task);
    emitSoon();
    // 源文件已完整取回且转换成功，即将写入时才创建目标文件。
    sink = picked.mode === 'fs' ? fsSink(picked.handle) : blobSink(task.filename, task);
    const writeChunk = async (value) => {
      if (task._cancel) throw abortError();
      if (!value || !value.length) return;
      try {
        await sink.write(value);
      } catch (error) {
        if (error && error.phase) throw error;
        throw createDownloadError(error && error.message ? error.message : String(error), {
          name: (error && error.name) || 'Error', phase: 'write-sink', code: error && error.code, cause: error,
        });
      }
      entry.loaded += value.length;
      recompute(task);
      touchSpeed(task);
      emitSoon();
    };
    const body = typeof outBlob.stream === 'function' ? outBlob.stream() : new Response(outBlob).body;
    await writeBodyToSink(body, writeChunk, { filename: task.filename, tag, signal: controller.signal });
    if (task._cancel) throw abortError();
    await closeSinkSafe(sink);
    if (!entry.total || entry.loaded > entry.total) entry.total = entry.loaded;
    entry.loaded = entry.total;
    entry.status = 'done';
    task.status = 'done';
    task.finishedAt = Date.now();
    task.speed = 0;
    task.progress = 1;
    reportSuccess(task);
    toast('已下载：' + task.filename, 2400);
  } catch (error) {
    if (sink) { try { await sink.abort(); } catch (e) { /* 忽略 */ } }
    if (task._cancel || (error && error.name === 'AbortError')) {
      entry.status = 'cancelled';
      task.status = 'cancelled';
      task.error = '';
      task.finishedAt = Date.now();
      task.speed = 0;
      toast('已取消：' + task.title, 2200);
    } else {
      entry.status = 'error';
      entry.error = error && error.message ? error.message : String(error);
      writeFailToTask(task, error);
      handleSingleFailure(task, error);
      return;
    }
  } finally {
    task.converting = false;
    task.controller = null;
    recompute(task);
    emit();
  }
}

// ---------- 文本文件下载（弹幕 XML 等没有代理链接的内容） ----------

export async function startTextFileTask({ title, filename, text }) {
  if (isNativeMode()) {
    // 文本文件体积小，兼容模式用 Blob 原生触发保存即可（不走 fs picker）。
    const name = safeName(filename || 'file.txt', 'file.txt');
    try {
      triggerBlob([new TextEncoder().encode(String(text == null ? '' : text))], name, 'text/plain');
      const task = newTask({
        kind: 'text', title: title || name, filename: name, saveMode: 'native', status: 'handed-off',
        progress: 1, finishedAt: Date.now(), entries: [{ name, loaded: String(text || '').length, total: String(text || '').length, status: 'done' }],
      });
      pushTask(task);
      return task;
    } catch (error) { toast('保存失败：' + (error && error.message ? error.message : String(error)), 3000); return null; }
  }
  const picked = await pickFile(filename);
  if (!picked) return null;
  const name = picked.filename || filename;
  const bytes = new TextEncoder().encode(String(text == null ? '' : text));
  const task = newTask({
    kind: 'text',
    title: title || name,
    filename: name,
    saveMode: picked.mode,
    entries: [{ name, loaded: 0, total: bytes.length, status: 'running' }],
  });
  pushTask(task);
  const sink = picked.mode === 'fs' ? fsSink(picked.handle) : blobSink(name);
  try {
    task.status = 'running';
    await sink.write(bytes);
    await sink.close();
    task.entries[0].loaded = bytes.length;
    task.entries[0].status = 'done';
    task.status = 'done';
    task.finishedAt = Date.now();
    task.progress = 1;
    toast('已保存：' + name, 2200);
  } catch (error) {
    await sink.abort();
    task.entries[0].status = 'error';
    task.status = 'error';
    task.error = error && error.message ? error.message : String(error);
    task.finishedAt = Date.now();
    toast('保存失败：' + title, 3000);
  } finally {
    recompute(task);
    emit();
  }
  return task;
}

// 兼容模式下大批量下载前的一次性风险确认（仅当前页面会话首次批量时确认，避免每个任务重复骚扰）
let bulkRiskConfirmedSession = false;
export function confirmNativeBulkRisk(count) {
  if (!isNativeMode() || bulkRiskConfirmedSession) return true;
  const n = Number(count) || 0;
  if (n < 5) { bulkRiskConfirmedSession = true; return true; }
  const ok = window.confirm('浏览器兼容模式提醒：\n\n本次将把 ' + n + ' 个文件先下载到浏览器内存并打包成 ZIP，最后弹出浏览器下载窗口（不逐个弹窗）。\n\n一次性下载大量文件可能占用较多内存，造成浏览器卡顿甚至闪退。确定继续吗？');
  if (ok) bulkRiskConfirmedSession = true;
  return ok;
}

// ---------- 多文件下载（先选目录，不支持时逐个 Blob 下载） ----------

export async function startFilesTask({ title, prepare, zipFilename = '' }) {
  if (isNativeMode()) {
    // 兼容模式不支持逐文件并发触发大量浏览器下载弹窗，改为先打包成 ZIP 再弹出一次保存
    return startZipTask({
      title: title + '（ZIP）',
      filename: zipFilename || (safeName(title, '批量下载', 80) + '.zip'),
      prepare: async (ctx) => {
        const res = await prepare(ctx);
        const files = (res && res.files) || [];
        return { entries: files.map((f) => Object.assign({}, f)) };
      },
    });
  }
  const picked = await pickDirectory();
  if (!picked) return null;
  const task = newTask({ kind: 'files', title, filename: '', saveMode: picked.mode, status: 'preparing', entries: [] });
  pushTask(task);
  runFilesTask(task, picked, prepare).catch((error) => failTask(task, error));
  return task;
}

async function runFilesTask(task, picked, prepare) {
  const controller = new AbortController();
  task.controller = controller;
  // 目标文件（目录内的文件句柄或 Blob sink）延迟到拿到成功响应后再创建。
  const openSink = async (name) => {
    if (picked.mode === 'dir') {
      const handle = await picked.handle.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      return {
        async write(chunk) { await writable.write(chunk); },
        async close() { await writable.close(); },
        async abort() { try { await writable.abort(); } catch (error) { /* 已关闭或失败 */ } },
      };
    }
    return blobSink(name);
  };
  try {
    const prepared = await prepare({ task, signal: controller.signal });
    if (task._cancel) throw abortError();
    const files = (prepared && prepared.files) || [];
    if (!files.length) throw new Error('没有可下载的文件');
    const used = new Set();
    task.entries = files.map((file) => {
      const name = uniqueName(safeName(file.name, 'file'), used);
      return { name, loaded: 0, total: Number(file.size) || 0, status: 'queued' };
    });
    task.filename = picked.mode === 'dir' ? (picked.handle.name || '所选文件夹') : files.length + ' 个文件';
    const expected = task.entries.reduce((sum, entry) => sum + (entry.total || 0), 0);
    if (picked.mode === 'blob' && expected > BLOB_WARN_BYTES) {
      toast('下载内容超过 1.5GB，浏览器内存模式可能失败；建议用 Chrome / Edge 选择保存位置。', 4800);
    }
    task.status = 'running';
    emit();
    for (let i = 0; i < files.length; i += 1) {
      if (task._cancel) throw abortError();
      const file = files[i];
      const ui = task.entries[i];
      ui.status = 'running';
      emitSoon();
      let sink = null;
      const writeChunk = async (value) => {
        if (task._cancel) throw abortError();
        if (!value || !value.length) return;
        await sink.write(value);
        ui.loaded += value.length;
        recompute(task);
        touchSpeed(task);
        emitSoon();
      };
      try {
        if (file.text !== undefined) {
          sink = await openSink(ui.name);
          const bytes = new TextEncoder().encode(String(file.text));
          await sink.write(bytes);
          ui.total = bytes.length;
          ui.loaded = bytes.length;
        } else if (typeof file.transform === 'function') {
          const response = await fetchWithDirectFallback({ directUrl: file.directUrl, proxyUrl: file.url, signal: controller.signal, onFallback: (info) => reportRecoveredFallback(info, task) });
          if (!response.ok) throw await httpDownloadError(response, ui.name);
          const sourceBlob = await readResponseBlob(response, (loaded, total) => {
            if (total > 0) ui.total = total;
            ui.loaded = loaded;
            recompute(task);
            touchSpeed(task);
            emitSoon();
          });
          if (!ui.total || sourceBlob.size > ui.total) ui.total = sourceBlob.size;
          ui.loaded = ui.total;
          recompute(task);
          emitSoon();
          if (task._cancel) throw abortError();
          task.converting = true;
          ui.converting = true;
          emitSoon();
          let converted;
          try {
            try { converted = await file.transform(sourceBlob, { filename: ui.name, tag: file.tag, signal: controller.signal }); } catch (err) { throw createDownloadError('格式转换失败：' + (err && err.message ? err.message : String(err)), { code: 'convert_error', phase: 'convert', cause: err }); }
          } finally {
            task.converting = false;
            ui.converting = false;
            emitSoon();
          }
          if (task._cancel) throw abortError();
          const outBlob = converted instanceof Blob ? converted : new Blob([converted]);
          if (!outBlob.size) throw new Error(ui.name + '：转换后的文件为空');
          ui.loaded = 0;
          ui.total = outBlob.size;
          recompute(task);
          emitSoon();
          sink = await openSink(ui.name);
          const body = typeof outBlob.stream === 'function' ? outBlob.stream() : new Response(outBlob).body;
          await writeBodyToSink(body, writeChunk, { filename: ui.name, tag: file.tag, signal: controller.signal });
        } else {
          const response = await fetchWithDirectFallback({ directUrl: file.directUrl, proxyUrl: file.url, signal: controller.signal, onFallback: (info) => reportRecoveredFallback(info, task) });
          if (!response.ok) throw await httpDownloadError(response, ui.name);
          sink = await openSink(ui.name);
          const headerLen = responseTotalBytes(response);
          if (headerLen > 0) ui.total = headerLen;
          const options = { filename: file.name, tag: file.tag, signal: controller.signal };
          if (response.body) {
            if (file.tag) {
              const resumable = openResumableReader({
                url: file.url,
                firstResponse: response,
                signal: controller.signal,
                total: ui.total,
                onTotal: (total2) => { if (total2 > 0) ui.total = total2; },
              });
              await pipeTaggedStream(resumable, options, writeChunk);
            } else {
              await streamResumable({
                url: file.url,
                firstResponse: response,
                signal: controller.signal,
                total: ui.total,
                onChunk: writeChunk,
              });
            }
          } else {
            const buf = new Uint8Array(await response.arrayBuffer());
            if (file.tag) {
              const tagBody = new Response(buf).body;
              if (tagBody) {
                await pipeTaggedStream(tagBody, options, writeChunk);
              } else if (buf.length) {
                await sink.write(buf);
                ui.loaded += buf.length;
                recompute(task);
                emitSoon();
              }
            } else if (buf.length) {
              await sink.write(buf);
              ui.loaded += buf.length;
              recompute(task);
              emitSoon();
            }
          }
        }
        if (task._cancel) throw abortError();
        if (ui.total > 0 && ui.loaded < ui.total) {
          throw createDownloadError('下载不完整：只收到 ' + ui.loaded + ' / ' + ui.total + ' 字节，请重试', {
            phase: 'stream-body', code: 'stream_incomplete',
          });
        }
        await sink.close();
        if (!ui.total || ui.loaded > ui.total) ui.total = ui.loaded;
        ui.loaded = ui.total;
        ui.status = 'done';
      } catch (error) {
        if (sink) await sink.abort();
        if (!task._cancel && file.optional) {
          ui.status = 'skipped';
          ui.loaded = 0;
          recompute(task);
          emitSoon();
          continue;
        }
        ui.status = task._cancel ? 'cancelled' : 'error';
        throw error;
      }
      recompute(task);
      emitSoon();
    }
    if (task._cancel) throw abortError();
    task.status = 'done';
    task.finishedAt = Date.now();
    task.speed = 0;
    task.progress = 1;
    const doneFiles = task.entries.filter((entry) => entry.status === 'done').length;
    const skippedFiles = task.entries.filter((entry) => entry.status === 'skipped').length;
    toast(picked.mode === 'dir'
      ? '已保存 ' + doneFiles + ' 个文件到「' + (picked.handle.name || '所选文件夹') + '」' + (skippedFiles ? '，跳过 ' + skippedFiles + ' 个可选文件' : '')
      : '已下载 ' + doneFiles + ' 个文件' + (skippedFiles ? '，跳过 ' + skippedFiles + ' 个可选文件' : ''), 2600);
  } catch (error) {
    if (task._cancel || (error && error.name === 'AbortError')) {
      for (const ui of task.entries) if (ui.status === 'running' || ui.status === 'queued') ui.status = 'cancelled';
      task.status = 'cancelled';
      task.error = '';
      task.finishedAt = Date.now();
      task.speed = 0;
      toast('已取消：' + task.title, 2200);
    } else {
      for (const ui of task.entries) if (ui.status === 'running') ui.status = 'error';
      task.status = 'error';
      task.error = error && error.message ? error.message : String(error);
      task.finishedAt = Date.now();
      task.speed = 0;
      recordTaskFailure(task, error);
      toast('下载失败：' + task.title, 3200);
    }
  } finally {
    task.controller = null;
    recompute(task);
    emit();
  }
}

// ---------- ZIP 打包 ----------

// prepare({ task, signal }) 在保存位置确定后执行，返回 { entries: [{ name, url?, directUrl?, size?, text? }] }。
// 文件条目优先 fetch(directUrl)（网易云音频），失败/超时/返回 HTML 回退 fetch(url)，校验通过后才 add 到 ZIP；
// text 条目直接写入（用于 说明.txt 等）。
export async function startZipTask({ title, filename, prepare }) {
  const picked = isNativeMode() ? { mode: 'blob', filename } : await pickFile(filename);
  if (!picked) return null;
  const name = picked.filename || filename;
  const task = newTask({ kind: 'zip', title, filename: name, saveMode: picked.mode, status: 'preparing', entries: [] });
  pushTask(task);
  runZipTask(task, picked, prepare).catch((error) => failTask(task, error));
  return task;
}

async function runZipTask(task, picked, prepare) {
  const controller = new AbortController();
  task.controller = controller;
  let sink = null;
  let writeChain = Promise.resolve();
  let zipErr = null;
  try {
    const prepared = await prepare({ task, signal: controller.signal });
    if (task._cancel) throw abortError();
    const rawEntries = (prepared && prepared.entries) || [];
    if (!rawEntries.length) throw new Error('没有可打包的文件');
    const used = new Set();
    const items = rawEntries.map((entry) => {
      const name = uniqueName(String(entry.name || 'file').replace(/^\/+/, ''), used);
      const textBytes = entry.text !== undefined && entry.text !== null ? new TextEncoder().encode(String(entry.text)) : null;
      return {
        src: entry,
        ui: { name, loaded: 0, total: textBytes ? textBytes.length : (Number(entry.size) || 0), status: 'queued' },
      };
    });
    task.entries = items.map((item) => item.ui);
    recompute(task);
    const expected = items.reduce((sum, item) => sum + (item.ui.total || 0), 0);
    if (picked.mode === 'blob' && expected > BLOB_WARN_BYTES) {
      toast('打包内容超过 1.5GB，浏览器内存模式可能失败；建议用 Chrome / Edge 选择保存位置。', 4800);
    }
    task.status = 'running';
    emit();
    sink = picked.mode === 'fs' ? fsSink(picked.handle) : blobSink(task.filename);
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    let finished = false;
    const zip = new Zip((error, chunk, final) => {
      if (error) {
        zipErr = zipErr || error;
        if (!finished) { finished = true; resolveDone(); }
        return;
      }
      writeChain = writeChain.then(() => sink.write(chunk)).catch((err) => { zipErr = zipErr || err; });
      if (final) {
        writeChain = writeChain.then(() => sink.close()).catch((err) => { zipErr = zipErr || err; });
        writeChain.then(() => { if (!finished) { finished = true; resolveDone(); } });
      }
    });
    for (const item of items) {
      if (task._cancel) throw abortError();
      const src = item.src;
      const ui = item.ui;
      ui.status = 'running';
      emitSoon();
      let added = false;
      try {
        if (src.text !== undefined && src.text !== null) {
          const pass = new ZipPassThrough(ui.name);
          zip.add(pass);
          added = true;
          const bytes = new TextEncoder().encode(String(src.text));
          if (bytes.length) pass.push(bytes, false);
          pass.push(new Uint8Array(0), true);
          ui.loaded = bytes.length;
          ui.total = bytes.length;
          ui.status = 'done';
          await writeChain;
          if (zipErr) throw zipErr;
        } else {
          const url = src.url || '';
          if (!url) throw new Error(ui.name + '：缺少下载地址');
          // 必须在 zip.add(pass) 之前完成请求、校验与回退；一旦开始写入条目，失败就保持整包失败，不重试。
          const response = await fetchStartWithRetry(() => fetchWithDirectFallback({ directUrl: src.directUrl, proxyUrl: url, signal: controller.signal, onFallback: (info) => reportRecoveredFallback(info, task) }), controller.signal, ui.name);
          const headerLen = responseTotalBytes(response);
          if (headerLen > 0) ui.total = headerLen;
          const pass = new ZipPassThrough(ui.name);
          zip.add(pass);
          added = true;
          if (!response.body) {
            const buf = new Uint8Array(await response.arrayBuffer());
            if (buf.length) pass.push(buf, false);
            pass.push(new Uint8Array(0), true);
            ui.loaded = buf.length;
            if (!ui.total) ui.total = buf.length;
            ui.status = 'done';
          } else {
            // 长连接可能被边缘/网络在中途掐断（响应无 content-length 可校验）→ 用 Range 续传到读满。
            await streamResumable({
              url: url,
              firstResponse: response,
              signal: controller.signal,
              total: ui.total,
              onChunk: async (value) => {
                if (task._cancel) throw abortError();
                pass.push(value, false);
                ui.loaded += value.length;
                recompute(task);
                touchSpeed(task);
                emitSoon();
                await writeChain;
                if (zipErr) throw zipErr;
                if (task._cancel) throw abortError();
              },
              onTotal: (total2) => { if (total2 > 0) ui.total = total2; },
              onResume: (loaded2, total2) => { if (total2 > 0) ui.total = total2; emitSoon(); },
            });
            pass.push(new Uint8Array(0), true);
            ui.status = 'done';
            if (!ui.total) ui.total = ui.loaded;
          }
          await writeChain;
          if (zipErr) throw zipErr;
        }
      } catch (error) {
        const aborted = task._cancel || (error && error.name === 'AbortError');
        // 可选条目（如网易云封面）在写入 ZIP 之前失败时跳过，不拖垮整个压缩包；
        // 一旦已经开始写入某条目，就必须整体失败以保持 ZIP 结构完整。
        if (!aborted && src.optional && !added) {
          ui.status = 'skipped';
          ui.error = error && error.message ? error.message : String(error);
          recompute(task);
          emitSoon();
          continue;
        }
        ui.status = aborted ? 'cancelled' : 'error';
        ui.error = error && error.message ? error.message : String(error);
        throw error;
      }
      recompute(task);
      touchSpeed(task);
      emitSoon();
    }
    if (task._cancel) throw abortError();
    zip.end();
    await done;
    if (zipErr) throw zipErr;
    task.status = 'done';
    task.finishedAt = Date.now();
    task.speed = 0;
    task.progress = 1;
    for (const item of items) {
      if (item.ui.status === 'queued' || item.ui.status === 'running') item.ui.status = 'done';
      if (!item.ui.total) item.ui.total = item.ui.loaded;
    }
    toast('打包完成：' + task.filename, 2600);
  } catch (error) {
    if (sink) await sink.abort();
    if (task._cancel || (error && error.name === 'AbortError')) {
      for (const ui of task.entries) if (ui.status === 'running' || ui.status === 'queued') ui.status = 'cancelled';
      task.status = 'cancelled';
      task.error = '';
      task.finishedAt = Date.now();
      task.speed = 0;
      toast('已取消：' + task.title, 2200);
    } else {
      for (const ui of task.entries) if (ui.status === 'running') ui.status = 'error';
      task.status = 'error';
      task.error = error && error.message ? error.message : String(error);
      task.finishedAt = Date.now();
      task.speed = 0;
      recordTaskFailure(task, error);
      toast('打包失败：' + task.title, 3200);
    }
  } finally {
    task.controller = null;
    recompute(task);
    emit();
  }
}

// ---------- 任务面板 ----------

export function kindLabel(kind) {
  const map = { file: '单文件', zip: 'ZIP 打包', files: '批量文件', text: '文本文件' };
  return map[kind] || kind || '任务';
}

function statusMeta(task) {
  if (task.status === 'preparing') return task.kind === 'zip' ? ['准备打包', 'is-draft', 'Preparing'] : ['获取地址', 'is-draft', 'Preparing'];
  if (task.status === 'running') {
    if (task.converting) return ['转换中', '', 'Converting'];
    if (task.kind === 'zip') return ['打包中', '', 'Packing'];
    if (task.kind === 'text') return ['写入中', '', 'Writing'];
    return ['下载中', '', 'Downloading'];
  }
  if (task.status === 'handed-off') return ['已弹出保存', 'is-draft', 'Saved'];
  if (task.status === 'awaiting-native-choice') return [task._pendingNativeUrl ? '待确认下载' : '链接刷新中', 'is-draft', 'Confirm'];
  if (task.status === 'done') return ['已完成', '', 'Done'];
  if (task.status === 'error') return ['失败', 'is-alert', 'Failed'];
  if (task.status === 'cancelled') return ['已取消', 'is-draft', 'Cancelled'];
  return ['等待中', 'is-draft', 'Queued'];
}

function taskRowHtml(task) {
  const meta = statusMeta(task);
  const label = meta[0];
  const stateClass = meta[1];
  const en = meta[2];
  const isHanded = task.status === 'handed-off';
  const isNativeDone = task.saveMode === 'native' && task.status === 'done';
  const pct = isHanded ? 100 : Math.max(0, Math.min(100, Math.round((task.progress || 0) * 100)));
  const running = !task.finishedAt;
  const sizeText = task.total > 0 ? fmtSize(task.loaded) + ' / ' + fmtSize(task.total) : (task.loaded > 0 ? fmtSize(task.loaded) : '—');
  const facts = [kindLabel(task.kind)];
  if (task.entries.length > 1) facts.push(task.entries.filter((entry) => entry.status === 'done').length + ' / ' + task.entries.length + ' 个文件');
  if (!isHanded) facts.push('大小 ' + sizeText);
  if (task.saveMode === 'native') facts.push('浏览器保存');
  if (running && task.speed > 0) facts.push('速度 ' + fmtSpeed(task.speed));
  if (task.filename) facts.push(task.filename);
  const showEntries = task.entries.length > 1 || task.kind === 'zip' || task.kind === 'files';
  let entriesHtml = '';
  if (showEntries && task.entries.length) {
    const listHtml = '<ul class="bs-task-entries">' + task.entries.map((entry) => {
      const ep = entry.total > 0 ? Math.min(100, Math.round((entry.loaded / entry.total) * 100)) : (entry.status === 'done' ? 100 : 0);
      const stateText = entry.converting ? '转换中' : entry.status === 'done' ? '完成' : entry.status === 'handed-off' ? '已移交' : entry.status === 'skipped' ? '已跳过' : entry.status === 'running' ? String(ep).padStart(3, '0') + '%' : entry.status === 'error' ? '失败' : entry.status === 'cancelled' ? '已取消' : '等待';
      const barP = entry.converting ? 1 : (entry.total > 0 ? Math.min(1, entry.loaded / entry.total) : (entry.status === 'done' ? 1 : 0));
      const entryErr = entry.status === 'error' && entry.error ? '<span class="ef-field bs-entry-error">' + esc(entry.error) + '</span>' : '';
      return '<li class="bs-task-entry"><span class="bs-entry-name">' + esc(entry.name) + '</span><span class="ef-field bs-entry-meta">' + esc(stateText) + (entry.total ? ' / ' + esc(fmtSize(entry.total)) : '') + '</span>' + entryErr + '<i class="bs-entry-bar" style="--p:' + barP.toFixed(3) + '" aria-hidden="true"></i></li>';
    }).join('') + '</ul>';
    entriesHtml = task.finishedAt
      ? '<details class="bs-task-details" data-task-details="' + esc(task.id) + '"><summary>文件清单 <span class="ef-field">' + task.entries.filter((entry) => entry.status === 'done' || entry.status === 'handed-off').length + ' / ' + task.entries.length + ' 个' + (task.entries.some((entry) => entry.status === 'skipped') ? ' · 跳过 ' + task.entries.filter((entry) => entry.status === 'skipped').length : '') + '</span></summary>' + listHtml + '</details>'
      : listHtml;
  }
  const firstEntryErr = task.entries.find((e) => e.status === 'error' && e.error);
  const fullErr = task.error || (firstEntryErr && firstEntryErr.error) || '';
  const errorHtml = task.status === 'error' && fullErr ? '<p class="ef-notice" data-flag="失败">' + esc(fullErr) + '</p>' : '';
  let action = running
    ? '<button class="ef-btn small" type="button" data-cancel-task="' + esc(task.id) + '"' + (task._cancel ? ' disabled' : '') + '>' + (task._cancel ? '取消中' : '取消') + '</button>'
    : '';
  if (isNativeDone) {
    action = task._lastBlobUrl ? '<button class="ef-btn small" type="button" data-native-reopen="' + esc(task.id) + '">重新弹出浏览器下载</button>' : '';
  } else if (isHanded) {
    action = '<div class="bs-task-handoff-acts">' +
      '<button class="ef-btn small" type="button" data-native-retry="' + esc(task.id) + '">若未开始下载点此重试</button>' +
      '<button class="ef-btn small" type="button" data-task-copy-url="' + esc(task.id) + '">复制链接</button>' +
    '</div>';
  } else if (task.status === 'awaiting-native-choice' && task._pendingNativeUrl) {
    action = '<button class="ef-btn small go" type="button" data-native-pending="' + esc(task.id) + '">点击开始浏览器下载</button>';
  }
  const feedbackBtn = task.status === 'error'
    ? '<button class="ef-btn small" type="button" data-task-feedback="' + esc(task.id) + '">一键反馈</button>'
    : '';
  const progressLabel = isHanded ? '已弹出保存' : (isNativeDone ? '已完成，浏览器下载弹窗已触发' : (pct + '%'));
  return '<li data-task-id="' + esc(task.id) + '">' +
    '<div class="bs-task-body">' +
      '<div class="bs-task-title"><span class="ef-state ' + stateClass + '">' + label + '</span><b>' + esc(task.title) + '</b></div>' +
      '<div class="meta">' + facts.map((fact) => '<span>' + esc(fact) + '</span>').join('') + '</div>' +
      errorHtml +
      (isHanded
        ? '<p class="ef-field bs-handoff-note">已移交浏览器下载（原生模式无实时进度回传，请查看浏览器下载列表）。</p>'
        : '<div class="ef-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '" aria-label="' + esc(task.title) + ' 进度" style="--p: ' + (task.progress || 0).toFixed(3) + '">' +
          '<span class="ef-eyebrow">' + esc(en) + '</span><span class="ef-field">' + esc(progressLabel) + '</span><i></i>' +
          '</div>') +
      entriesHtml +
    '</div>' +
    '<div class="acts">' + action + feedbackBtn + '</div>' +
  '</li>';
}

// ---------- aria2 RPC 本机连接（实验） ----------

// 测试 aria2 RPC 连接：发 aria2.getVersion，超时 4s。返回 { version }，失败 reject Error。
export function testAria2Rpc({ url, secret = '', timeoutMs = 4000 } = {}) {
  const target = String(url || '').trim();
  if (!/^wss?:\/\//i.test(target) && !/^https?:\/\//i.test(target)) {
    return Promise.reject(new Error('RPC 地址需以 ws://、wss:// 或 http(s):// 开头'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws = null;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (ws && ws.readyState <= 1) ws.close(); } catch (e) { /* 忽略 */ }
      fn(val);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error('连接超时（4 秒无响应）。请确认 aria2c 已加 --enable-rpc 启动，且端口/密钥正确；若 https 页面拦截 ws://，请改用清单导出或 AriaNg。'));
    }, Math.max(500, Number(timeoutMs) || 4000));

    const request = buildAria2RpcRequest('bs-test-' + Date.now(), 'aria2.getVersion', [], secret);
    if (/^https?:\/\//i.test(target) && typeof fetch === 'function') {
      fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
        .then((res) => res.json())
        .then((data) => {
          if (data && data.error) finish(reject, new Error('aria2 拒绝请求：' + (data.error.message || '认证失败，请检查 rpc-secret')));
          else if (data && data.result) finish(resolve, { version: data.result.version || '' });
          else finish(reject, new Error('RPC 返回了无法识别的数据'));
        })
        .catch((err) => finish(reject, new Error('RPC HTTP 请求失败：' + (err && err.message ? err.message : String(err)))));
      return;
    }

    if (typeof WebSocket !== 'function') {
      finish(reject, new Error('当前浏览器不支持 WebSocket，无法直连 aria2；请改用清单导出或 AriaNg'));
      return;
    }
    try { ws = new WebSocket(target); } catch (error) {
      finish(reject, new Error('WebSocket 地址无效或被浏览器拦截：' + (error && error.message ? error.message : String(error))));
      return;
    }
    ws.onopen = () => { try { ws.send(JSON.stringify(request)); } catch (e) { finish(reject, e); } };
    ws.onerror = () => { finish(reject, new Error('无法连接 ' + target + '（可能被浏览器拦截混合内容 ws://，或本机 aria2 未开启 RPC）。建议改用 AriaNg 或导出清单，勿无 secret 开启 --rpc-allow-origin-all。')); };
    ws.onclose = () => { if (!settled) finish(reject, new Error('连接已关闭：请检查 aria2 RPC 密钥（rpc-secret）是否一致')); };
    ws.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (String(data.id) !== request.id) return;
        if (data.error) finish(reject, new Error('aria2 返回错误：' + (data.error.message || JSON.stringify(data.error)) + '（请检查 rpc-secret 是否匹配）'));
        else if (data.result) finish(resolve, { version: data.result.version || '' });
        else finish(reject, new Error('RPC 响应格式异常'));
      } catch (e) {
        finish(reject, new Error('解析 RPC 响应失败：' + (e && e.message ? e.message : String(e))));
      }
    };
  });
}

let aria2RpcVerifiedKey = '';
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('bs-aria2-rpc-state', (event) => {
    const detail = event && event.detail;
    if (detail && detail.ok) aria2RpcVerifiedKey = String(detail.url || '') + '|verified';
    else aria2RpcVerifiedKey = '';
  });
}

export function isAria2RpcVerified() {
  const cfg = getAria2RpcConfig();
  return Boolean(cfg.enabled && aria2RpcVerifiedKey === cfg.url + '|verified');
}

// 通过分批 system.multicall（每批 <=20）把任务推送到本机 aria2；需已通过连接测试。
function sendAria2RpcMessages(target, messages, timeoutMs = 30000) {
  const list = Array.isArray(messages) ? messages : [messages];
  const byId = new Map();
  list.forEach((m) => { if (m && m.id !== undefined) byId.set(String(m.id), m); });
  if (/^https?:\/\//i.test(target) && typeof fetch === 'function') {
    return fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(list.length === 1 ? list[0] : list) })
      .then((r) => r.json())
      .then((data) => {
        const arr = Array.isArray(data) ? data : [data];
        const out = new Map();
        arr.forEach((d) => { if (d && d.id !== undefined) out.set(String(d.id), d); });
        return out;
      });
  }
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') { reject(new Error('当前浏览器不支持 WebSocket')); return; }
    let ws = null;
    const pending = new Map();
    byId.forEach((m, k) => pending.set(k, m));
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (ws && ws.readyState <= 1) ws.close(); } catch (e) { /* 忽略 */ }
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('RPC 响应超时（已发送 ' + list.length + ' 批请求）')), timeoutMs);
    try { ws = new WebSocket(target); } catch (e) { finish(e); return; }
    ws.onopen = () => {
      list.forEach((m) => { try { ws.send(JSON.stringify(m)); } catch (e) { finish(e); } });
    };
    ws.onerror = () => finish(new Error('推送失败：WebSocket 连接被断开或被浏览器拦截'));
    ws.onclose = () => { if (!settled && pending.size > 0) finish(new Error('连接提前关闭，部分推送未收到确认')); };
    ws.onmessage = (ev) => {
      let data = null;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      const arr = Array.isArray(data) ? data : [data];
      for (const item of arr) {
        if (!item || item.id === undefined || item.id === null) continue; // 忽略 aria2 主动推送的通知帧
        const key = String(item.id);
        if (pending.has(key)) pending.delete(key);
        byId.set('__done_' + key, item);
      }
      if (pending.size === 0) {
        const out = new Map();
        byId.forEach((v, k) => { if (k.indexOf('__done_') === 0) out.set(k.slice(7), v); });
        finish(null, out);
      }
    };
  });
}

function parseMulticallResults(responseMap) {
  const gids = [];
  const errors = [];
  responseMap.forEach((resp) => {
    if (resp.error) { errors.push(String(resp.error.message || 'RPC 错误')); return; }
    // system.multicall 返回 result: [ [gid1], [gid2], ... ]，失败项为 { code, message }
    const items = Array.isArray(resp.result) ? resp.result : [];
    items.forEach((sub) => {
      if (Array.isArray(sub) && typeof sub[0] === 'string') gids.push(sub[0]);
      else if (sub && typeof sub === 'object' && sub.code !== undefined) {
        // 若 multicall 子调用因未鉴权失败（ Unauthorized ），给出明确提示
        const msg = sub.message || ('code ' + sub.code);
        errors.push('子任务被拒绝：' + msg + (/token|unauthor/i.test(String(msg)) ? '（请检查 rpc-secret 是否一致）' : ''));
      } else if (typeof sub === 'string') {
        gids.push(sub);
      }
    });
  });
  return { gids, errors };
}

function checkAria2TasksHealth(target, secret, gids, timeoutMs = 2500) {
  if (!gids.length) return Promise.resolve(null);
  const delay = new Promise((r) => setTimeout(r, timeoutMs));
  const sample = gids.slice(0, 30);
  return delay.then(() => {
    const reqs = sample.map((gid, i) => ({ jsonrpc: '2.0', id: 'chk-' + i, method: 'aria2.tellStatus', params: (secret ? ['token:' + secret] : []).concat([gid, ['gid', 'status', 'errorCode', 'errorMessage']]) }));
    return sendAria2RpcMessages(target, reqs, 8000).then((map) => {
      const badGids = [];
      let firstErr = '';
      map.forEach((resp) => {
        const st = resp && resp.result;
        if (st && (st.status === 'error' || Number(st.errorCode) > 0)) {
          badGids.push(String(st.gid || ''));
          if (!firstErr) firstErr = st.errorMessage || ('errorCode ' + st.errorCode);
        }
      });
      return { checked: sample.length, failedNow: badGids.length, firstErr, badGids };
    }).catch(() => null);
  });
}

function removeAria2Tasks(target, secret, gids) {
  if (!gids || !gids.length) return Promise.resolve();
  const reqs = gids.filter(Boolean).map((gid, i) => ({ jsonrpc: '2.0', id: 'rm-' + i, method: 'aria2.remove', params: (secret ? ['token:' + secret] : []).concat([gid]) }));
  if (!reqs.length) return Promise.resolve();
  return sendAria2RpcMessages(target, reqs, 8000).catch(() => null);
}

// 通过分批 system.multicall（每批 <=20）把任务推送到本机 aria2；兼容 WebSocket 与 HTTP RPC。
// 直链若 403/567 失败且提供 fallbackUrl（本站代理链接），自动移除失败任务并用代理链接补推。
export function pushTasksToAria2(tasks, configOverride) {
  const cfg = configOverride || getAria2RpcConfig();
  if (!cfg.enabled || (!configOverride && !isAria2RpcVerified())) {
    return Promise.reject(new Error('请先在「设置 → 直连本机 aria2 RPC（实验）」开启并点击「测试连接」通过后再推送；当前可先用清单导出。'));
  }
  const secret = cfg.secret || '';
  const list = (Array.isArray(tasks) ? tasks : []).filter((t) => t && t.url);
  const batches = buildAria2MulticallBatches(list, { secret, batchSize: 20 });
  if (!batches.length) return Promise.reject(new Error('没有可推送的有效任务'));
  const target = String(cfg.url || '').trim();
  return sendAria2RpcMessages(target, batches, 30000).then((responseMap) => {
    const { gids, errors } = parseMulticallResults(responseMap);
    if (!gids.length && errors.length) {
      throw new Error('aria2 拒绝了全部任务：' + errors.slice(0, 3).join('；'));
    }
    return checkAria2TasksHealth(target, secret, gids).then((health) => {
      const badGids = (health && health.badGids) || [];
      if (!badGids.length) {
        return { pushed: gids.length, requested: list.length, errors: errors.slice(0, 5), health, fallbackPushed: 0 };
      }
      // 找出失败任务中提供了本站代理备用链接（fallbackUrl）的任务，移除旧任务并用代理重推
      const retryItems = [];
      badGids.forEach((gid) => {
        // gids 顺序与 list 一一对应（按批次切片顺序），通过位置索引映射
        const idx = gids.indexOf(gid);
        if (idx >= 0) {
          const orig = list[idx];
          const fb = orig && (orig.fallbackUrl || orig.proxyFallbackUrl);
          if (fb) retryItems.push(Object.assign({}, orig, { url: fb, mirrorRewrite: false, proxyFallbackUsed: true }));
        }
      });
      if (!retryItems.length) {
        return { pushed: gids.length - badGids.length, requested: list.length, errors: errors.slice(0, 5), health, fallbackPushed: 0 };
      }
      return removeAria2Tasks(target, secret, badGids).then(() => {
        const retryBatches = buildAria2MulticallBatches(retryItems, { secret, batchSize: 20 });
        return sendAria2RpcMessages(target, retryBatches, 30000).then((r2Map) => {
          const r2 = parseMulticallResults(r2Map);
          return checkAria2TasksHealth(target, secret, r2.gids, 2000).then((h2) => ({
            pushed: (gids.length - badGids.length) + r2.gids.length,
            requested: list.length,
            errors: errors.concat(r2.errors).slice(0, 5),
            health: h2,
            fallbackPushed: retryItems.length,
          }));
        });
      });
    });
  });
}
// 本地保存文本（aria2 清单 .txt），复用安全 Blob 下载。
export function saveTextAsFile(text, filename, mime = 'text/plain;charset=utf-8') {
  triggerBlob([String(text || '')], filename, mime);
}

// 复制文本：优先 Clipboard API，失败退回隐藏 textarea + execCommand('copy')。
export async function copyTextToClipboard(text) {
  const value = String(text == null ? '' : text);
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try { await navigator.clipboard.writeText(value); return true; } catch (e) { /* 回退 */ }
  }
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  let ok = false;
  try { ta.select(); ok = document.execCommand('copy'); } catch (e) { ok = false; }
  ta.remove();
  return ok;
}

function buildAriaNgJson(tasks, options = {}) {
  const opts = options || {};
  const list = (Array.isArray(tasks) ? tasks : []).filter((t) => t && t.url).map((task) => {
    const raw = String(task.url).trim();
    const isProxy = raw.indexOf('/api/proxy') !== -1 || raw.indexOf('/api/dl') !== -1;
    const out = sanitizeAria2Out(task.out || task.name || task.filename, 'download');
    const dir = sanitizeAria2Dir(task.dir || '');
    // omitReferer 的任务（B 站去水印解析 TV 源）不能走 'https://music.163.com/' 兜底：Referer 留空，
    // 只保留 User-Agent（TV 源由后端下发 BiliTV UA）。
    const omitReferer = task.omitReferer === true;
    const referer = omitReferer ? '' : (task.referer || opts.referer || 'https://music.163.com/');
    const ua = String(task.userAgent || opts.userAgent || DESKTOP_UA);
    const optionsObj = {
      out: out,
      'max-connection-per-server': '4',
      split: '4',
      'user-agent': ua,
    };
    if (referer) optionsObj.referer = referer;
    if (dir) optionsObj.dir = dir;
    const header = [];
    if (referer) header.push('Referer: ' + referer);
    header.push('User-Agent: ' + ua);
    return {
      url: isProxy ? absoluteProxyUrl(raw) : raw,
      dir: dir || '',
      out: out,
      options: optionsObj,
      header: header,
    };
  });
  return JSON.stringify(list, null, 2);
}

// 下载工具任务面板：支持 aria2 清单 / 命令 / AriaNg JSON / 直链复制 / RPC 推送与 IDM 引导。
export function openToolModeDialog(options = {}) {
  if (typeof document === 'undefined') return null;
  let dialog = document.getElementById('tool-mode-dialog');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'tool-mode-dialog';
    dialog.className = 'ef-dialog bs-tool-dialog';
    dialog.innerHTML =
      '<div class="ef-panel cut-br">' +
        '<p class="ef-eyebrow slash">// Download Tool</p>' +
        '<h2 id="tool-dialog-title">下载工具任务面板</h2>' +
        '<div id="tool-dialog-body"></div>' +
        '<p class="ef-actions"><button class="ef-btn small" type="button" data-tool-close>关闭</button></p>' +
      '</div>';
    document.body.appendChild(dialog);
  }
  const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  setText('tool-dialog-title', options.title || '下载工具任务面板');
  const body = document.getElementById('tool-dialog-body');
  const tasks = (options.tasks || []).filter((t) => t && t.url).map((t) => {
    const item = Object.assign({}, t);
    if (!item.fallbackUrl && options.fallbackUrl) item.fallbackUrl = options.fallbackUrl;
    return item;
  });
  const hasProxy = tasks.some((t) => String(t.url).indexOf('/api/proxy') !== -1 || String(t.url).indexOf('/api/dl') !== -1);
  const isIdmOnly = options.kind === 'idm';
  const rpcReady = isAria2RpcVerified();

  const listItems = tasks.slice(0, 50).map((t, i) =>
    '<li><span class="ef-field">' + String(i + 1).padStart(2, '0') + '</span><b>' + esc(sanitizeAria2Out(t.out || t.name || t.filename, 'file')) + '</b>' + (t.dir ? '<span class="ef-field"> / ' + esc(sanitizeAria2Dir(t.dir)) + '</span>' : '') + '</li>'
  ).join('');

  if (body) {
    if (isIdmOnly && options.idmUrl) {
      body.innerHTML =
        '<p class="bs-tool-desc">' + esc(options.idmNote || 'IDM 方案通过官方 IDM Integration Module 扩展接管浏览器原生 attachment 下载。点击下面按钮将立即发起浏览器原生下载（由 IDM 弹窗接管或浏览器直接下载）。') + '</p>' +
        '<div class="bs-idm-card ef-notice" data-flag="IDM">' +
          '<p><strong>官方扩展集成检查与教程：</strong></p>' +
          '<p class="ef-field">1. 确保电脑已安装 IDM 软件，并在浏览器中启用官方「IDM Integration Module」扩展；<br/>2. 若点击下载后浏览器自己下载而不是弹出 IDM，请打开官方教程页检查扩展权限与“接管浏览器下载”设置。</p>' +
          '<p class="ef-actions">' +
            '<a class="ef-btn small" href="https://www.internetdownloadmanager.com/support/chrome_integration.html" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">官方集成检查教程（新窗口）</a>' +
            '<button class="ef-btn go" type="button" data-tool-action="idm-native">新窗口原生触发下载（由 IDM/浏览器接管）</button>' +
            '<button class="ef-btn small" type="button" data-tool-action="copy-link">复制链接</button>' +
          '</p>' +
        '</div>';
    } else {
      body.innerHTML =
        (options.intro ? '<p class="bs-tool-desc">' + esc(options.intro) + '</p>' : '<p class="bs-tool-desc">可将下面任务导出给 aria2 / IDM 下载。上游直链配对应 Referer；若使用 /api/proxy 链接则由本站签名转发。</p>') +
        '<p class="ef-notice" data-flag="时效提醒">直链有时效（通常约 2 小时，/api/proxy 链接也是 2 小时签名有效期），导出后请尽快在本地开始下载。' +
        (hasProxy ? '本批含 /api/proxy 代理链接，请避免跨设备延迟使用导致过期。' : '') + '</p>' +
        '<div class="bs-tool-summary ef-field">共 ' + tasks.length + ' 个下载任务' + (options.dir ? ' · 目录：' + esc(sanitizeAria2Dir(options.dir)) : '') + '</div>' +
        '<ul class="bs-tool-list">' + listItems + (tasks.length > 50 ? '<li class="ef-field">… 其余 ' + (tasks.length - 50) + ' 项将在导出时包含</li>' : '') + '</ul>' +
        '<div class="bs-tool-actions">' +
          '<p class="ef-actions">' +
            '<button class="ef-btn go small" type="button" data-tool-action="export-txt">导出 aria2 批量清单 (.txt)</button>' +
            '<button class="ef-btn small" type="button" data-tool-action="copy-cmd">复制 aria2 命令</button>' +
            '<button class="ef-btn small" type="button" data-tool-action="copy-aruang">复制 AriaNg 导入 JSON</button>' +
            (tasks.length === 1 ? '<button class="ef-btn small" type="button" data-tool-action="copy-link">复制直链（供 IDM/aria2 新建任务）</button>' : '') +
          '</p>' +
          '<div class="bs-tool-rpc-box">' +
            '<p class="ef-field"><b>直连本机 aria2 RPC（实验）：</b>' + (rpcReady ? '连接测试已通过，可直接推送' : '尚未通过连接测试（请先到 设置 → 直连本机 aria2 RPC（实验）开启并测试连接），暂可先用上方清单导出') + '</p>' +
            '<p class="ef-actions">' +
              '<button class="ef-btn small" type="button" data-tool-action="push-rpc"' + (rpcReady ? '' : ' disabled') + '>推送到本机 aria2（实验）</button>' +
              '<a class="ef-btn small" href="#settings" data-tool-go-settings>去测试 RPC 连接</a>' +
            '</p>' +
          '</div>' +
        '</div>' +
        (options.ffmpegCommand
          ? '<div class="bs-tool-ffmpeg ef-notice" data-flag="DASH 合并"><p><b>音视频分开保存合并说明：</b></p><p class="ef-field">DASH 音视频分开保存时需用 ffmpeg 合并（在下载目录执行）：</p><code class="bs-code-line">' + esc(options.ffmpegCommand) + '</code><p class="ef-actions"><button class="ef-btn small" type="button" data-tool-action="copy-ffmpeg">复制 ffmpeg 合并命令</button></p></div>'
          : '') +
        '<p class="ef-field bs-tool-status" id="tool-dialog-status" role="status" aria-live="polite"></p>';
    }
  }

  if (dialog._bsToolHandler) dialog.removeEventListener('click', dialog._bsToolHandler);
  const statusEl = () => document.getElementById('tool-dialog-status');
  const setStatus = (msg) => { const el = statusEl(); if (el) el.textContent = msg; };
  const handler = (event) => {
    const closeBtn = event.target && event.target.closest ? event.target.closest('[data-tool-close], [data-tool-go-settings]') : null;
    if (closeBtn) { closeCompatDialog(dialog); return; }
    const btn = event.target && event.target.closest ? event.target.closest('[data-tool-action]') : null;
    if (!btn || btn.disabled) return;
    const action = btn.getAttribute('data-tool-action');
    if (action === 'idm-native') {
      triggerNativeDownload(options.idmUrl, options.idmFilename);
      setStatus('已发起原生下载：若 IDM Integration Module 正常接管，将由 IDM 弹窗处理；否则浏览器会直接下载。');
      return;
    }
    if (action === 'export-txt') {
      const txt = buildAria2ListText(tasks, { dir: options.dir || '', referer: options.referer || '' });
      saveTextAsFile(txt, options.filename || 'kingdove-aria2-list.txt', 'text/plain;charset=utf-8');
      toast('已导出 aria2 清单，本地运行 aria2c -i 文件名.txt 即可批量下载', 3600);
      setStatus('已导出清单 .txt。本地命令：aria2c -i ' + (options.filename || 'list.txt'));
    } else if (action === 'copy-cmd') {
      const cmds = tasks.map((t) => buildAria2Command(Object.assign({ dir: options.dir || '', referer: options.referer || '' }, t))).join('\n');
      copyTextToClipboard(cmds).then((ok) => { setStatus(ok ? '已复制 aria2 命令到剪贴板' : '复制失败，请手动复制下方文本'); if (!ok) setStatus(cmds); });
    } else if (action === 'copy-aruang') {
      copyTextToClipboard(buildAriaNgJson(tasks, { dir: options.dir || '', referer: options.referer || '' })).then((ok) => {
        setStatus(ok ? '已复制 AriaNg 导入 JSON（在 AriaNg「新建任务」或导入任务列表中粘贴）' : '复制失败，请检查浏览器剪贴板权限');
      });
    } else if (action === 'copy-link') {
      const url = tasks[0] ? (String(tasks[0].url).indexOf('/') === 0 ? absoluteProxyUrl(tasks[0].url) : tasks[0].url) : options.idmUrl;
      copyTextToClipboard(url || '').then((ok) => setStatus(ok ? '已复制链接' : '复制失败'));
    } else if (action === 'copy-ffmpeg') {
      copyTextToClipboard(options.ffmpegCommand || '').then((ok) => setStatus(ok ? '已复制 ffmpeg 合并命令' : '复制失败'));
    } else if (action === 'push-rpc') {
      btn.disabled = true;
      setStatus('正在分批推送到本机 aria2…');
      pushTasksToAria2(tasks).then((res) => {
        if (res.fallbackPushed > 0 && (!res.health || !res.health.failedNow)) {          setStatus('推送成功：共 ' + res.pushed + ' 个任务正在下载。其中 ' + res.fallbackPushed + ' 条上游直链被防盗链拒绝，已自动改用本站中转链接补推。');        } else if (res.health && res.health.failedNow > 0) {          setStatus('推送了 ' + res.pushed + ' 条任务，但其中 ' + res.health.failedNow + ' 条开始下载即失败：' + (res.health.firstErr || '未知错误') + '（链接可能已过期，请重新解析后推送）', true);        } else if (res.errors && res.errors.length) {          setStatus('部分推送成功：已添加 ' + res.pushed + ' 条，失败 ' + res.errors.length + ' 条（' + res.errors.join('；') + '）', true);        } else {          setStatus('推送成功：' + (res.pushed || 0) + ' 个任务已加入 aria2 下载队列（可在 AriaNg / Motrix 查看下载进度）。');        }
      }).catch((error) => {
        setStatus('推送失败：' + (error && error.message ? error.message : String(error)) + '（未推送的部分请用清单导出）');
      }).then(() => {
        btn.disabled = !isAria2RpcVerified();
      });
    }
  };
  dialog._bsToolHandler = handler;
  dialog.addEventListener('click', handler);
  openCompatDialog(dialog);
  return dialog;
}

// 挂载任务面板。返回 render 便于外部手动刷新。
export function initTasksView({ list, empty, summary, actions, clearBtn, onChange }) {
  if (!list) return () => {};
  const render = () => {
    const openDetails = new Set($$('.bs-task-details[open]', list).map((node) => node.dataset.taskDetails));
    const active = activeCount();
    if (summary) summary.textContent = active + ' 进行中 / ' + tasks.length + ' 总计';
    if (empty) empty.hidden = tasks.length > 0;
    if (actions) actions.hidden = !tasks.some((task) => task.finishedAt);
    list.hidden = tasks.length === 0;
    list.innerHTML = tasks.map(taskRowHtml).join('');
    if (openDetails.size) {
      $$('.bs-task-details', list).forEach((node) => { if (openDetails.has(node.dataset.taskDetails)) node.open = true; });
    }
    if (onChange) onChange();
  };
  subscribeTasks(render);
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      for (let i = tasks.length - 1; i >= 0; i -= 1) if (tasks[i].finishedAt) tasks.splice(i, 1);
      emit();
    });
  }
  list.addEventListener('click', (event) => {
    const cancelBtn = event.target.closest('[data-cancel-task]');
    if (cancelBtn) { cancelTask(cancelBtn.dataset.cancelTask); return; }

    const retryBtn = event.target.closest('[data-native-retry]');
    if (retryBtn) {
      const task = tasks.find((item) => item.id === retryBtn.dataset.nativeRetry);
      if (task && task._nativeUrl) triggerNativeDownload(task._nativeUrl, task._nativeFilename || task.filename);
      return;
    }
    const copyBtn = event.target.closest('[data-task-copy-url]');
    if (copyBtn) {
      const task = tasks.find((item) => item.id === copyBtn.dataset.taskCopyUrl);
      if (task && task._nativeUrl) copyTextToClipboard(task._nativeUrl).then((ok) => toast(ok ? '已复制下载链接' : '复制失败', 1800));
      return;
    }
    const pendingBtn = event.target.closest('[data-native-pending]');
    if (pendingBtn) {
      const task = tasks.find((item) => item.id === pendingBtn.dataset.nativePending);
      if (task && task._pendingNativeUrl) {
        triggerNativeDownload(nativeTargetUrl({ url: task._pendingNativeUrl, directUrl: task.directUrl || task._directUrl }), task.filename);
        markTaskHandedOff(task, task._pendingNativeUrl, task.directUrl || task._directUrl);
        toast('已移交浏览器下载', 2400);
      }
      return;
    }
    const reopenBtn = event.target.closest('[data-native-reopen]');
    if (reopenBtn) {
      const task = tasks.find((item) => item.id === reopenBtn.dataset.nativeReopen);
      if (task && task._lastBlobUrl) {
        triggerNativeDownload(task._lastBlobUrl, task.filename);
        toast('已重新触发浏览器保存', 2200);
      } else {
        toast('临时下载缓存已释放，请重新发起下载', 2800);
      }
      return;
    }
    const feedbackBtn = event.target.closest('[data-task-feedback]');
    if (feedbackBtn) {
      const task = tasks.find((item) => item.id === feedbackBtn.dataset.taskFeedback);
      if (!task) return;
      const raw = task._rawError || {};
      const stage = raw.phase || 'download';
      feedbackBtn.disabled = true;
      if (typeof window !== 'undefined' && typeof window.__BS_OPEN_FEEDBACK__ === 'function') {
        try {
          window.__BS_OPEN_FEEDBACK__({ operationId: task.operationId || '', workId: task.workId || task.filename || '', title: task.title, errorMessage: task.error || '下载失败', stage, category: 'download_error' });
        } catch (err) { toast('打开反馈弹窗失败', 2000); }
        feedbackBtn.disabled = false;
        return;
      }
      loadModule('/assets/js/telemetry-ui.js').then((mod) => {
        if (mod && typeof mod.openFeedbackDialog === 'function') {
          mod.openFeedbackDialog({
            operationId: task.operationId || '',
            workId: task.workId || task.filename || '',
            title: task.title,
            errorMessage: task.error || '下载失败',
            stage,
            category: 'download_error',
          });
        } else {
          toast('反馈组件尚未就绪，请稍后再试', 2400);
        }
      }).catch(() => toast('反馈组件加载失败，请稍后重试', 2400)).then(() => { feedbackBtn.disabled = false; });
    }
  });
  render();
  return render;
}
