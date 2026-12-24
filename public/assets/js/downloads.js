// 浏览器下载与 ZIP 打包任务队列。
// - 文件下载与打包都流式读取响应：默认 fetch(proxyUrl) 经 /api/proxy 代理，不依赖上游 CORS。
// - 条目带 directUrl 时（网易云音频）优先访问 302 直连地址，失败/超时/返回 HTML 自动回退代理；B 站仍只走代理。
// - 支持 File System Access API 时边下边写入选定文件/目录；不支持时回退到 Blob 下载。
// - ZIP 用 /assets/vendor/fflate.js 的 Zip + ZipPassThrough 流式写入（store 不压缩，音视频本身已压缩）。
import { Zip, ZipPassThrough } from '/assets/vendor/fflate.js';
import { $$, toast, esc, fmtSize, fmtSpeed, safeName } from './common.js';
import { streamAudioWithTags } from './audio-tags.js';

const MAX_TASKS = 40;
const BLOB_WARN_BYTES = 1.5 * 1024 ** 3;
const tasks = [];
const listeners = new Set();
let seq = 0;
let progressTimer = 0;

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

async function readResponseBlob(response, onProgress) {
  const total = Number(response.headers.get('content-length') || 0);
  const type = response.headers.get('content-type') || 'application/octet-stream';
  if (response.body) {
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length) {
        chunks.push(value);
        loaded += value.length;
        if (typeof onProgress === 'function') onProgress(loaded, total);
      }
    }
    return new Blob(chunks, { type });
  }
  const buf = new Uint8Array(await response.arrayBuffer());
  if (typeof onProgress === 'function') onProgress(buf.length, total || buf.length);
  return new Blob([buf], { type });
}

async function writeBodyToSink(body, write, { filename, tag, signal } = {}) {
  if (!body) return;
  if (tag) {
    for await (const value of streamAudioWithTags(body, { filename, tag, signal })) await write(value);
    return;
  }
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    await write(value);
  }
}

function newTask(patch) {
  return {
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
    ...patch,
  };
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

async function responseError(response) {
  try {
    const payload = await response.json();
    if (payload && payload.error && payload.error.message) return payload.error.message;
  } catch (error) {
    /* 不是 JSON：退回 HTTP 状态 */
  }
  return 'HTTP ' + response.status;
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
export async function fetchWithDirectFallback({ directUrl = '', proxyUrl, signal, timeoutMs = DIRECT_FIRST_TIMEOUT_MS } = {}) {
  const direct = typeof directUrl === 'string' ? directUrl : '';
  const proxy = proxyUrl;
  if (direct && direct !== proxy) {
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
    }
    if (response) {
      clearTimeout(timer);
      const type = String(response.headers.get('content-type') || '').toLowerCase();
      if (response.ok && type.indexOf('text/html') < 0) {
        // 直连成功：保留外部 signal 与 controller 的联动，流式读取期间用户取消仍能中断请求。
        return response;
      }
      await cancelBody(response);
      unlink();
    }
  }
  return fetch(proxy, { credentials: 'same-origin', signal });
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
function recompute(task) {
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
  if (knownTotal > 0) task.total = knownTotal;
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

// 返回 null 表示用户在保存对话框里取消；其余情况（含不支持 API）回退到 Blob。
async function pickFile(filename) {
  const picker = typeof window.showSaveFilePicker === 'function' ? window.showSaveFilePicker.bind(window) : null;
  if (!picker) return { mode: 'blob', filename };
  try {
    const options = { suggestedName: filename };
    const types = acceptFor(filename);
    if (types) options.types = types;
    const handle = await picker(options);
    return { mode: 'fs', handle, filename: handle.name || filename };
  } catch (error) {
    if (error && error.name === 'AbortError') return null;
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
    return { mode: 'blob' };
  }
}

function fsSink(handle) {
  const ready = handle.createWritable();
  ready.catch(() => {});
  return {
    mode: 'fs',
    async write(chunk) {
      const writable = await ready;
      await writable.write(chunk);
    },
    async close() {
      const writable = await ready;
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

function triggerBlob(chunks, filename) {
  const blob = new Blob(chunks, { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName(filename, 'download');
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function blobSink(filename) {
  const chunks = [];
  return {
    mode: 'blob',
    async write(chunk) {
      chunks.push(chunk);
    },
    async close() {
      triggerBlob(chunks, filename);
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
  if (!task._cancel) task.error = error && error.message ? error.message : String(error || '未知错误');
  task.finishedAt = Date.now();
  task.speed = 0;
  task.controller = null;
  emit();
}

export function cancelTask(id) {
  const task = tasks.find((item) => item.id === id);
  if (!task || task.finishedAt) return;
  task._cancel = true;
  if (task.controller) task.controller.abort();
  emit();
}

// ---------- 单文件下载 ----------

export async function startFileTask({ title, filename, url, directUrl = '', size = 0, tag = null, transform = null }) {
  if (!url) {
    toast('没有可用的下载地址', 2400);
    return null;
  }
  const picked = await pickFile(filename);
  if (!picked) return null;
  const name = picked.filename || filename;
  const task = newTask({
    kind: 'file',
    title: title || name,
    filename: name,
    saveMode: picked.mode,
    entries: [{ name, loaded: 0, total: Number(size) || 0, status: 'queued' }],
  });
  pushTask(task);
  if (picked.mode === 'blob' && Number(size) > BLOB_WARN_BYTES) {
    toast('文件超过 1.5GB，浏览器内存模式可能失败；建议用 Chrome / Edge 选择保存位置。', 4800);
  }
  if (typeof transform === 'function') {
    runTransformedFileTask(task, url, picked, tag, transform, directUrl).catch((error) => failTask(task, error));
  } else {
    runFileTask(task, url, picked, tag, directUrl).catch((error) => failTask(task, error));
  }
  return task;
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
    const response = await fetchWithDirectFallback({ directUrl, proxyUrl: url, signal: controller.signal });
    if (!response.ok) throw new Error('下载失败：' + await responseError(response));
    const headerLen = Number(response.headers.get('content-length') || 0);
    if (headerLen > 0) entry.total = headerLen;
    // 拿到成功响应后才创建目标文件；此前失败不会留下空文件，也不会提前占用保存位置。
    sink = picked.mode === 'fs' ? fsSink(picked.handle) : blobSink(task.filename);
    const writeChunk = async (value) => {
      if (task._cancel) throw abortError();
      if (!value || !value.length) return;
      await sink.write(value);
      entry.loaded += value.length;
      recompute(task);
      touchSpeed(task);
      emitSoon();
    };
    const options = { filename: task.filename, tag, signal: controller.signal };
    if (response.body) {
      if (tag) {
        for await (const value of streamAudioWithTags(response.body, options)) await writeChunk(value);
      } else {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await writeChunk(value);
        }
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (tag) {
        const body = new Response(buf).body;
        if (body) {
          for await (const value of streamAudioWithTags(body, options)) await writeChunk(value);
        } else if (buf.length) {
          await sink.write(buf);
          entry.loaded += buf.length;
          recompute(task);
          emitSoon();
        }
      } else if (buf.length) {
        await sink.write(buf);
        entry.loaded += buf.length;
        recompute(task);
        touchSpeed(task);
        emitSoon();
      }
    }
    if (task._cancel) throw abortError();
    await sink.close();
    if (!entry.total || entry.loaded > entry.total) entry.total = entry.loaded;
    entry.loaded = entry.total;
    entry.status = 'done';
    task.status = 'done';
    task.finishedAt = Date.now();
    task.speed = 0;
    task.progress = 1;
    toast('已下载：' + task.filename, 2400);
  } catch (error) {
    if (sink) await sink.abort();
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
      task.status = 'error';
      task.error = entry.error;
      task.finishedAt = Date.now();
      task.speed = 0;
      toast('下载失败：' + task.title, 3000);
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
    const response = await fetchWithDirectFallback({ directUrl, proxyUrl: url, signal: controller.signal });
    if (!response.ok) throw new Error('下载失败：' + await responseError(response));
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
    } finally {
      task.converting = false;
      emitSoon();
    }
    if (task._cancel) throw abortError();
    const outBlob = converted instanceof Blob ? converted : new Blob([converted]);
    if (!outBlob.size) throw new Error('转换后的文件为空');
    entry.loaded = 0;
    entry.total = outBlob.size;
    recompute(task);
    emitSoon();
    // 源文件已完整取回且转换成功，即将写入时才创建目标文件。
    sink = picked.mode === 'fs' ? fsSink(picked.handle) : blobSink(task.filename);
    const writeChunk = async (value) => {
      if (task._cancel) throw abortError();
      if (!value || !value.length) return;
      await sink.write(value);
      entry.loaded += value.length;
      recompute(task);
      touchSpeed(task);
      emitSoon();
    };
    const body = typeof outBlob.stream === 'function' ? outBlob.stream() : new Response(outBlob).body;
    await writeBodyToSink(body, writeChunk, { filename: task.filename, tag, signal: controller.signal });
    if (task._cancel) throw abortError();
    await sink.close();
    if (!entry.total || entry.loaded > entry.total) entry.total = entry.loaded;
    entry.loaded = entry.total;
    entry.status = 'done';
    task.status = 'done';
    task.finishedAt = Date.now();
    task.speed = 0;
    task.progress = 1;
    toast('已下载：' + task.filename, 2400);
  } catch (error) {
    if (sink) await sink.abort();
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
      task.status = 'error';
      task.error = entry.error;
      task.finishedAt = Date.now();
      task.speed = 0;
      toast('下载失败：' + task.title, 3000);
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

// ---------- 多文件下载（先选目录，不支持时逐个 Blob 下载） ----------

export async function startFilesTask({ title, prepare }) {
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
          const response = await fetchWithDirectFallback({ directUrl: file.directUrl, proxyUrl: file.url, signal: controller.signal });
          if (!response.ok) throw new Error(ui.name + '：' + await responseError(response));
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
            converted = await file.transform(sourceBlob, { filename: ui.name, tag: file.tag, signal: controller.signal });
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
          const response = await fetchWithDirectFallback({ directUrl: file.directUrl, proxyUrl: file.url, signal: controller.signal });
          if (!response.ok) throw new Error(ui.name + '：' + await responseError(response));
          sink = await openSink(ui.name);
          const headerLen = Number(response.headers.get('content-length') || 0);
          if (headerLen > 0) ui.total = headerLen;
          const options = { filename: file.name, tag: file.tag, signal: controller.signal };
          if (response.body) {
            if (file.tag) {
              for await (const value of streamAudioWithTags(response.body, options)) await writeChunk(value);
            } else {
              const reader = response.body.getReader();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                await writeChunk(value);
              }
            }
          } else {
            const buf = new Uint8Array(await response.arrayBuffer());
            if (file.tag) {
              const tagBody = new Response(buf).body;
              if (tagBody) {
                for await (const value of streamAudioWithTags(tagBody, options)) await writeChunk(value);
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
  const picked = await pickFile(filename);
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
          const response = await fetchWithDirectFallback({ directUrl: src.directUrl, proxyUrl: url, signal: controller.signal });
          if (!response.ok) throw new Error(ui.name + '：' + await responseError(response));
          const headerLen = Number(response.headers.get('content-length') || 0);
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
            const reader = response.body.getReader();
            for (;;) {
              const { done: end, value } = await reader.read();
              if (end) break;
              if (task._cancel) throw abortError();
              if (value && value.length) {
                pass.push(value, false);
                ui.loaded += value.length;
                recompute(task);
                touchSpeed(task);
                emitSoon();
                await writeChain;
                if (zipErr) throw zipErr;
                if (task._cancel) throw abortError();
              }
            }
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
  const pct = Math.max(0, Math.min(100, Math.round((task.progress || 0) * 100)));
  const running = !task.finishedAt;
  const sizeText = task.total > 0 ? fmtSize(task.loaded) + ' / ' + fmtSize(task.total) : (task.loaded > 0 ? fmtSize(task.loaded) : '—');
  const facts = [kindLabel(task.kind)];
  if (task.entries.length > 1) facts.push(task.entries.filter((entry) => entry.status === 'done').length + ' / ' + task.entries.length + ' 个文件');
  facts.push('大小 ' + sizeText);
  if (running && task.speed > 0) facts.push('速度 ' + fmtSpeed(task.speed));
  if (task.filename) facts.push(task.filename);
  const showEntries = task.entries.length > 1 || task.kind === 'zip' || task.kind === 'files';
  let entriesHtml = '';
  if (showEntries && task.entries.length) {
    const listHtml = '<ul class="bs-task-entries">' + task.entries.map((entry) => {
      const ep = entry.total > 0 ? Math.min(100, Math.round((entry.loaded / entry.total) * 100)) : (entry.status === 'done' ? 100 : 0);
      const stateText = entry.converting ? '转换中' : entry.status === 'done' ? '完成' : entry.status === 'skipped' ? '已跳过' : entry.status === 'running' ? String(ep).padStart(3, '0') + '%' : entry.status === 'error' ? '失败' : entry.status === 'cancelled' ? '已取消' : '等待';
      const barP = entry.converting ? 1 : (entry.total > 0 ? Math.min(1, entry.loaded / entry.total) : (entry.status === 'done' ? 1 : 0));
      return '<li class="bs-task-entry"><span class="bs-entry-name">' + esc(entry.name) + '</span><span class="ef-field bs-entry-meta">' + esc(stateText) + (entry.total ? ' / ' + esc(fmtSize(entry.total)) : '') + '</span><i class="bs-entry-bar" style="--p:' + barP.toFixed(3) + '" aria-hidden="true"></i></li>';
    }).join('') + '</ul>';
    // 已结束的任务把文件清单折叠起来，列表更清爽；进行中的任务直接展开显示每个条目的进度。
    entriesHtml = task.finishedAt
      ? '<details class="bs-task-details" data-task-details="' + esc(task.id) + '"><summary>文件清单 <span class="ef-field">' + task.entries.filter((entry) => entry.status === 'done').length + ' / ' + task.entries.length + ' 个' + (task.entries.some((entry) => entry.status === 'skipped') ? ' · 跳过 ' + task.entries.filter((entry) => entry.status === 'skipped').length : '') + '</span></summary>' + listHtml + '</details>'
      : listHtml;
  }
  const errorHtml = task.status === 'error' && task.error ? '<p class="ef-notice" data-flag="失败">' + esc(task.error) + '</p>' : '';
  const action = running
    ? '<button class="ef-btn small" type="button" data-cancel-task="' + esc(task.id) + '"' + (task._cancel ? ' disabled' : '') + '>' + (task._cancel ? '取消中' : '取消') + '</button>'
    : '';
  return '<li data-task-id="' + esc(task.id) + '">' +
    '<div class="bs-task-body">' +
      '<div class="bs-task-title"><span class="ef-state ' + stateClass + '">' + label + '</span><b>' + esc(task.title) + '</b></div>' +
      '<div class="meta">' + facts.map((fact) => '<span>' + esc(fact) + '</span>').join('') + '</div>' +
      errorHtml +
      '<div class="ef-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '" aria-label="' + esc(task.title) + ' 进度" style="--p: ' + (task.progress || 0).toFixed(3) + '">' +
        '<span class="ef-eyebrow">' + esc(en) + '</span><span class="ef-field">' + String(pct).padStart(3, '0') + '%</span><i></i>' +
      '</div>' +
      entriesHtml +
    '</div>' +
    '<div class="acts">' + action + '</div>' +
  '</li>';
}

// 挂载任务面板。返回 render 便于外部手动刷新。
export function initTasksView({ list, empty, summary, actions, clearBtn, onChange }) {
  if (!list) return () => {};
  const render = () => {
    // 保留用户展开的「文件清单」，避免进度刷新时折叠状态被重置。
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
    const button = event.target.closest('[data-cancel-task]');
    if (!button) return;
    cancelTask(button.dataset.cancelTask);
  });
  render();
  return render;
}
