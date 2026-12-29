// 用户侧「问题反馈与自检」模块：一键自检探针、诊断包复制、提交脱敏反馈与按编号查进度。
// 不依赖 index.html 固定 DOM；样式自注入一次，兼容 ef-panel / ef-btn / ef-dialog 主题变量。
import { redactUrlString } from '/assets/js/observe.js';

const STYLE_ID = 'bs-diag-ui-style';
const PANEL_ID = 'bs-diag-panel';
const DIALOG_ID = 'bs-feedback-dialog';
const NOTE_MAX = 1000;

function esc(value) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => map[ch]);
}
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = [
    '.bs-diag-panel { margin-top: 1rem; }',
    '.bs-diag-actions { display: flex; flex-wrap: wrap; gap: .5rem .75rem; align-items: center; margin: .6rem 0; }',
    '.bs-diag-probes { list-style: none; margin: .75rem 0; padding: 0; display: grid; gap: .4rem; }',
    '.bs-diag-probe { display: flex; flex-wrap: wrap; gap: .3rem .7rem; align-items: baseline; padding: .5rem .7rem; border: 1px solid var(--ef-rule, rgba(0,0,0,.15)); font-size: .86rem; }',
    '.bs-diag-probe b { min-width: 7em; }',
    '.bs-diag-probe.is-ok { border-left: 3px solid #1a9b5e; }',
    '.bs-diag-probe.is-fail { border-left: 3px solid #d92d20; }',
    '.bs-diag-probe.is-skip { opacity: .78; }',
    '.bs-diag-conclusion { padding: .7rem .9rem; background: var(--ef-tag-bg, rgba(0,0,0,.05)); font-size: .9rem; line-height: 1.6; margin: .6rem 0; white-space: pre-wrap; }',
    '.bs-diag-trace { max-height: 12rem; overflow: auto; background: var(--ef-tag-bg, rgba(0,0,0,.04)); padding: .5rem .6rem; font-family: var(--ef-font-mono, monospace); font-size: .76rem; line-height: 1.5; white-space: pre-wrap; word-break: break-all; }',
    '.bs-diag-field { display: grid; gap: .3rem; margin: .6rem 0; font-size: .86rem; }',
    '.bs-diag-field textarea, .bs-diag-field input { width: 100%; box-sizing: border-box; padding: .5rem .65rem; border: 1px solid var(--ef-rule, rgba(0,0,0,.2)); background: transparent; color: inherit; font: inherit; }',
    '.bs-diag-code { font-size: 1.05rem; font-weight: 700; letter-spacing: .04em; }',
    '.bs-diag-fb-row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin-top: .6rem; }',
  ].join('\n');
  (document.head || document.documentElement).appendChild(style);
}
function showDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.showModal === 'function' && !dialog.open) {
    try { dialog.showModal(); return; } catch (e) { /* 回退 */ }
  }
  dialog.setAttribute('open', '');
  try { dialog.open = true; } catch (e) {}
}
function hideDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.close === 'function') {
    try { dialog.close(); return; } catch (e) {}
  }
  dialog.removeAttribute('open');
  try { dialog.open = false; } catch (e) {}
}
async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* 回退 execCommand */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand && document.execCommand('copy');
    document.body.removeChild(ta);
    return !!ok;
  } catch (e) { return false; }
}
function fetchWithTimeout(url, opts, timeoutMs) {
  const options = opts || {};
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  if (controller) options.signal = controller.signal;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) { try { controller.abort(); } catch (e) {} }
      reject(new Error('请求超时'));
    }, timeoutMs || 8000);
  });
  const p = fetch(url, options).then((res) => res, (err) => {
    if (err && err.name === 'AbortError') throw new Error('请求超时或已取消');
    throw err;
  });
  return Promise.race([p, timeout]).then((r) => { clearTimeout(timer); return r; }, (e) => { clearTimeout(timer); throw e; });
}
function detectWebview() {
  const ua = String(navigator.userAgent || '');
  if (/MicroMessenger/i.test(ua)) return { webview: true, label: '微信内置浏览器' };
  if (/QQ\/|MQQBrowser|QQBrowser/i.test(ua)) return { webview: true, label: 'QQ 或 QQ 浏览器内核' };
  if (/UCBrowser|Quark/i.test(ua)) return { webview: true, label: 'UC / 夸克浏览器' };
  if (/\bwv\b/i.test(ua) && /Android/i.test(ua)) return { webview: true, label: 'Android WebView' };
  return { webview: false, label: '' };
}
function capabilitySnapshot() {
  const ua = String(navigator.userAgent || '');
  const uad = navigator.userAgentData || {};
  const wv = detectWebview();
  let sw = false; try { sw = typeof window.showSaveFilePicker === 'function'; } catch (e) {}
  let rs = false; try { rs = typeof window.ReadableStream === 'function'; } catch (e) {}
  let cu = false; try { cu = !!(window.URL && typeof URL.createObjectURL === 'function'); } catch (e) {}
  let dl = false; try { dl = 'download' in document.createElement('a'); } catch (e) {}
  let mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  try { if (uad.mobile) mobile = true; } catch (e) {}
  return {
    showSaveFilePicker: sw,
    readableStream: rs,
    blobUrl: cu,
    anchorDownload: dl,
    viewTransition: typeof document.startViewTransition === 'function',
    sendBeacon: typeof navigator.sendBeacon === 'function',
    mobile: mobile,
    platform: uad.platform || navigator.platform || '',
    webview: wv.webview,
    webviewLabel: wv.label,
    uaShort: redactUrlString(ua).slice(0, 200),
  };
}
function safeGetBreadcrumbs() {
  try {
    const raw = window.sessionStorage ? window.sessionStorage.getItem('bs_obs_ring') : '[]';
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.slice(-30) : [];
  } catch (e) { return []; }
}
async function probeMediaUrl(url, label) {
  const t0 = performance.now();
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers: { Range: 'bytes=0-1023' }, referrerPolicy: 'no-referrer', credentials: 'omit' }, 10000);
    const ms = Math.round(performance.now() - t0);
    try { if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch (e) {}
    const upstreamStatus = res.headers.get('x-upstream-status') || '';
    const upstreamHost = res.headers.get('x-upstream-host') || '';
    const ok = res.status === 200 || res.status === 206;
    let host = '';
    try { host = new URL(url, location.href).hostname; } catch (e) {}
    return { ok: ok, status: res.status, upstreamStatus: upstreamStatus, upstreamHost: upstreamHost, ms: ms, host: host, label: label };
  } catch (err) {
    return { ok: false, status: 0, upstreamStatus: '', upstreamHost: '', ms: Math.round(performance.now() - t0), error: (err && err.message) || '网络错误', label: label };
  }
}
function analyzeResults(probes, capabilities) {
  const ping = probes.find((p) => p.id === 'A');
  const direct = probes.find((p) => p.id === 'C' && !p.skipped);
  const proxy = probes.find((p) => p.id === 'D' && !p.skipped);
  const lines = [];
  if (capabilities.webview) {
    lines.push('【环境提示】当前运行在' + capabilities.webviewLabel + '内，部分内置浏览器会拦截下载或文件保存。建议点右上角用系统浏览器（Chrome / Safari / Edge）打开后再下载。');
  }
  if (ping && ping.status === 'fail') {
    lines.push('【归因：本站网络不通】无法连通本站服务接口，请检查当前网络、代理/VPN 或稍后重试。');
    return lines.join('\n');
  }
  const saveCapOk = capabilities.blobUrl || capabilities.showSaveFilePicker;
  if (!saveCapOk || !capabilities.readableStream) {
    lines.push('【归因：浏览器能力不足】当前浏览器缺少 Blob 保存或流式读取能力，可能无法正常下载或保存文件，建议换用新版 Chrome / Edge / Safari。');
  }
  if (proxy && proxy.status === 'ok') {
    if (direct && direct.status === 'fail') lines.push('【归因：直连受限但代理可用】上游直连 CDN 在你的网络下不可达（' + (direct.error || direct.statusCode) + '），但本站代理通道正常。请保持默认走「本站代理 / 转发下载」，关闭强制 302 直连。');
    else lines.push('【归因：链路正常】本站与代理链路探测正常' + (saveCapOk ? '，本地保存能力正常' : '') + '。若仍下载失败，可能是签名链接已过期或文件已下架，建议重新解析后再试。');
  } else if (proxy && proxy.status === 'fail') {
    const st = proxy.statusCode || 0;
    const upSt = Number(proxy.upstreamStatus || 0);
    const upCode = upSt || (st === 403 || st === 567 ? st : 0);
    if (upCode === 403 || st === 567 || upCode === 567) {
      lines.push('【归因：Worker 出口被上游防盗链拒绝】上游返回 403/567 防盗链拒绝（目标 ' + (proxy.upstreamHost || proxy.host || '') + '）。若链接已放置较久，请先重新解析排除签名过期；否则建议反馈给作者。');
    } else if (st === 403) {
      lines.push('【归因：代理鉴权或签名失效】代理返回 HTTP 403，请重新解析生成代理链接。');
    } else {
      lines.push('【归因：代理通道异常】本站代理首字节探测失败（HTTP ' + st + '）。若直连可用请改走直连，否则建议附诊断轨迹反馈。');
    }
  } else if (!proxy && ping && ping.status === 'ok') {
    lines.push('【归因：基础网络与本地能力自检】本站接口与本地保存基础能力检测正常。默认自检不会消耗媒体流量；如需进一步定位，请在具体下载失败卡片上点「反馈」带入链接探测，或把失败时的诊断摘要一起提交。');
  }
  return lines.join('\n');
}
async function runDiagnostics(options) {
  const opts = options || {};
  const capabilities = capabilitySnapshot();
  const results = [];
  const tA = performance.now();
  let pingRes = null;
  let pingErr = '';
  try {
    const r1 = await fetchWithTimeout('/api/diag/ping', { credentials: 'same-origin', cache: 'no-store' }, 6000);
    if (r1.status === 404 || r1.status === 405) throw new Error('ping 路由未启用');
    pingRes = r1;
  } catch (e1) {
    try { pingRes = await fetchWithTimeout('/api/config', { credentials: 'same-origin', cache: 'no-store' }, 6000); } catch (e2) { pingErr = (e2 && e2.message) || '网络不可达'; }
  }
  results.push(pingRes && pingRes.ok
    ? { id: 'A', status: 'ok', ms: Math.round(performance.now() - tA), detail: '本站接口可达（HTTP ' + pingRes.status + '）' }
    : { id: 'A', status: 'fail', ms: Math.round(performance.now() - tA), detail: '本站接口不可达：' + (pingErr || (pingRes ? 'HTTP ' + pingRes.status : '未知错误')) });
  const capOk = capabilities.blobUrl && capabilities.readableStream;
  results.push({
    id: 'E',
    status: capOk ? 'ok' : 'warn',
    ms: 0,
    detail: 'showSaveFilePicker=' + (capabilities.showSaveFilePicker ? 1 : 0) + ' · ReadableStream=' + (capabilities.readableStream ? 1 : 0) + ' · BlobURL=' + (capabilities.blobUrl ? 1 : 0) + ' · a[download]=' + (capabilities.anchorDownload ? 1 : 0) + ' · mobile=' + (capabilities.mobile ? 1 : 0) + ' · ' + (capabilities.platform || '') + (capabilities.webview ? '（' + capabilities.webviewLabel + '）' : ''),
  });
  const proxyUrl = opts.proxyUrl || '';
  const directUrl = opts.directUrl || '';
  if (opts.withMedia) {
    if (directUrl) {
      const dRes = await probeMediaUrl(directUrl, 'C');
      results.push({ id: 'C', status: dRes.ok ? 'ok' : 'fail', statusCode: dRes.status, ms: dRes.ms, error: dRes.error, host: dRes.host, detail: dRes.ok ? '直连首字节可达（HTTP ' + dRes.status + '）' : ('直连失败：' + (dRes.error || ('HTTP ' + dRes.status))) + ' [' + dRes.host + ']' });
    } else {
      results.push({ id: 'C', status: 'skip', skipped: true, ms: 0, detail: '未提供直连地址：跳过直连探测' });
    }
    if (proxyUrl) {
      const pRes = await probeMediaUrl(proxyUrl, 'D');
      results.push({
        id: 'D',
        status: pRes.ok ? 'ok' : 'fail',
        statusCode: pRes.status,
        upstreamStatus: pRes.upstreamStatus,
        upstreamHost: pRes.upstreamHost,
        host: pRes.host,
        ms: pRes.ms,
        error: pRes.error,
        detail: pRes.ok
          ? ('本站代理可用（HTTP ' + pRes.status + (pRes.upstreamStatus ? '，上游 ' + pRes.upstreamStatus : '') + '）')
          : ('本站代理失败：' + (pRes.error || ('HTTP ' + pRes.status)) + (pRes.upstreamStatus ? '，上游状态 ' + pRes.upstreamStatus : '') + (pRes.upstreamHost ? '，上游主机 ' + pRes.upstreamHost : '')),
      });
    }
  } else {
    results.push({ id: 'C/D', status: 'skip', skipped: true, ms: 0, detail: '未提供媒体链接：默认只跑本站与本地能力探针，不消耗上游接口额度' });
  }
  const conclusion = analyzeResults(results, capabilities);
  return { probes: results, capabilities: capabilities, conclusion: conclusion };
}
function safeHost(url) { try { return new URL(url, location.href).hostname; } catch (e) { return ''; } }
function cleanTitle(t) { return redactUrlString(t || '下载问题反馈').slice(0, 100); }

export function buildDiagnosticPackage(prefill, extra) {
  const opts = prefill || {};
  const extraInfo = extra || {};
  let bsStatus = null;
  try { bsStatus = window.BSReport && typeof window.BSReport.status === 'function' ? window.BSReport.status() : null; } catch (e) {}
  const trace = (extraInfo.trace && extraInfo.trace.length ? extraInfo.trace : safeGetBreadcrumbs()).slice(-30);
  return {
    schema_v: 1,
    exportedAt: new Date().toISOString(),
    appBuild: window.__BS_BUILD__ || '',
    page: location.pathname + location.hash,
    title: cleanTitle(opts.title),
    errorMessage: redactUrlString(opts.errorMessage || '').slice(0, 500),
    operationId: opts.operationId || opts.operation_id || '',
    workId: opts.workId || opts.work_id || '',
    category: opts.category || 'download_error',
    note: extraInfo.note ? String(extraInfo.note).slice(0, NOTE_MAX) : '',
    ua: capabilitySnapshot().uaShort,
    env: { capabilities: capabilitySnapshot(), viewport: window.innerWidth + 'x' + window.innerHeight, telemetry: bsStatus },
    trace: trace,
  };
}

export function openFeedbackDialog(prefill) {
  ensureStyle();
  const opts = prefill || {};
  let dialog = document.getElementById(DIALOG_ID);
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = DIALOG_ID;
    dialog.className = 'ef-dialog bs-diag-dialog';
    dialog.setAttribute('aria-labelledby', 'bs-fb-title');
    document.body.appendChild(dialog);
  }
  const seedPkg = buildDiagnosticPackage(opts);
  const traceLines = seedPkg.trace.slice(-8).map((b) => {
    const time = b.ts ? new Date(Number(b.ts)).toLocaleTimeString() : '';
    return esc(time + '  [' + (b.stage || '-') + '] ' + (b.outcome || '-') + (b.httpStatus ? ' HTTP ' + b.httpStatus : '') + (b.bizCode ? ' code=' + b.bizCode : '') + (b.targetHost ? ' @' + b.targetHost : '') + (b.message ? ' — ' + redactUrlString(b.message).slice(0, 120) : ''));
  }).join('\n');
  dialog.innerHTML = '' +
    '<div class="ef-panel cut-br">' +
      '<header class="dialog-head"><p class="ef-eyebrow slash">Feedback / Diagnostics</p><h2 id="bs-fb-title">' + esc(opts.title ? cleanTitle(opts.title) : '提交问题反馈') + '</h2></header>' +
      '<p class="ef-field">以下信息已自动脱敏（去除链接参数、签名与文件名），提交后作者可凭编号在后台定位链路。</p>' +
      '<div class="bs-diag-field">' +
        '<span>阶段：<b>' + esc(seedPkg.trace.length ? seedPkg.trace[seedPkg.trace.length - 1].stage : (opts.stage || '-')) + '</b>' +
        (seedPkg.errorMessage ? ' · 错误：' + esc(seedPkg.errorMessage) : '') + '</span>' +
        (seedPkg.operationId ? '<span class="ef-field">链路 ID：<code>' + esc(seedPkg.operationId) + '</code></span>' : '') +
      '</div>' +
      '<div class="bs-diag-field"><span>最近轨迹摘要</span><div class="bs-diag-trace">' + (traceLines || '（暂无历史轨迹，将附带本次错误与设备摘要）') + '</div></div>' +
      '<label class="bs-diag-field"><span>补充说明（可选，最多 1000 字）</span>' +
        '<textarea id="bs-fb-note" rows="3" maxlength="1000" placeholder="例如：点下载后进度卡在 0%；请勿填写 Cookie、密码、完整带签名链接等敏感信息"></textarea></label>' +
      '<p class="ef-notice" id="bs-fb-status" data-flag="提示" role="status" hidden></p>' +
      '<div id="bs-fb-result" hidden>' +
        '<p>提交成功，反馈编号：<span class="bs-diag-code" id="bs-fb-code"></span></p>' +
        '<p class="ef-field">你可以凭此编号在社区 / 群里联系作者查询处理进度，或直接在下方查询：</p>' +
        '<div class="bs-diag-fb-row"><input id="bs-fb-query-code" type="text" placeholder="输入 FB 编号查询进度" style="flex:1 1 12rem;padding:.4rem .6rem"><button class="ef-btn small" type="button" id="bs-fb-query-btn">查询进度</button></div>' +
        '<p class="ef-field" id="bs-fb-query-result"></p>' +
      '</div>' +
      '<div class="ef-actions" style="flex-wrap:wrap">' +
        '<button class="ef-btn go" type="button" id="bs-fb-submit">确认发送</button>' +
        '<button class="ef-btn" type="button" id="bs-fb-copy-summary" hidden>复制反馈编号+摘要</button>' +
        '<button class="ef-btn small" type="button" id="bs-fb-copy-json">复制完整诊断包 JSON</button>' +
        '<button class="ef-btn small" type="button" id="bs-fb-close">关闭</button>' +
      '</div>' +
    '</div>';

  const statusEl = dialog.querySelector('#bs-fb-status');
  const noteEl = dialog.querySelector('#bs-fb-note');
  const submitBtn = dialog.querySelector('#bs-fb-submit');
  function notice(text, flag) {
    statusEl.hidden = false;
    statusEl.setAttribute('data-flag', flag || '提示');
    statusEl.textContent = text;
  }
  dialog.querySelector('#bs-fb-close').addEventListener('click', () => hideDialog(dialog));
  dialog.querySelector('#bs-fb-copy-json').addEventListener('click', async () => {
    const pkg = buildDiagnosticPackage(opts, { note: noteEl.value });
    const ok = await copyText(JSON.stringify(pkg, null, 2));
    notice(ok ? '已复制完整诊断包 JSON（已脱敏），可粘贴给作者。' : '浏览器阻止了剪贴板写入，请换用 HTTPS 或手动复制上方摘要。', ok ? '成功' : '注意');
  });
  dialog.querySelector('#bs-fb-query-btn').addEventListener('click', async () => {
    const codeEl = dialog.querySelector('#bs-fb-query-code');
    const resultEl = dialog.querySelector('#bs-fb-query-result');
    const code = (codeEl.value || '').trim();
    if (!code) { resultEl.textContent = '请输入反馈编号。'; return; }
    try {
      const res = await fetchWithTimeout('/api/feedback/status?code=' + encodeURIComponent(code), { credentials: 'same-origin' }, 8000);
      const json = await res.json();
      const data = (json && json.ok && json.data) || json || {};
      if (!res.ok || json.ok === false) {
        resultEl.textContent = '查询失败：' + ((json && json.error && json.error.message) || ('HTTP ' + res.status));
      } else {
        const stMap = { new: '未处理', triaged: '跟进中', resolved: '已解决', ignored: '已忽略' };
        resultEl.textContent = '状态：' + (stMap[data.status] || data.status || '未知') + (data.public_reply || data.publicReply ? ' · 作者回复：' + (data.public_reply || data.publicReply) : '');
      }
    } catch (err) {
      resultEl.textContent = '查询失败：' + ((err && err.message) || '网络错误');
    }
  });
  let lastCode = '';
  dialog.querySelector('#bs-fb-copy-summary').addEventListener('click', async () => {
    const pkg = buildDiagnosticPackage(opts, { note: noteEl.value });
    const text = '反馈编号：' + lastCode + '\n标题：' + pkg.title + '\n错误：' + (pkg.errorMessage || '-') + '\n阶段：' + (pkg.trace.length ? pkg.trace[pkg.trace.length - 1].stage : '-') + '\n链路 ID：' + (pkg.operationId || '-') + '\n说明：' + (pkg.note || '-') + '\n浏览器：' + pkg.ua;
    const ok = await copyText(text);
    notice(ok ? '已复制反馈编号与摘要，可直接粘贴到社区或群里。' : '复制失败，请手动选中编号复制。', ok ? '成功' : '注意');
  });
  submitBtn.addEventListener('click', async () => {
    const note = String(noteEl.value || '').slice(0, NOTE_MAX);
    submitBtn.disabled = true;
    submitBtn.setAttribute('aria-busy', 'true');
    notice('正在提交反馈…');
    const pkg = buildDiagnosticPackage(opts, { note: note });
    const body = {
      category: opts.category && opts.category.indexOf('download') >= 0 ? 'download' : (opts.category === 'api_error' || opts.category === 'parse' ? 'parse' : 'other'),
      note: note,
      title: pkg.title,
      errorMessage: pkg.errorMessage,
      operationId: pkg.operationId || undefined,
      workId: pkg.workId || undefined,
      page: pkg.page,
      trace: pkg.trace,
      env: (() => {
        const c = capabilitySnapshot();
        return {
          showSaveFilePicker: c.showSaveFilePicker,
          blobSupported: c.blobUrl,
          streamSupported: c.readableStream,
          isMobile: c.mobile,
          viewport: window.innerWidth + 'x' + window.innerHeight,
          uaPlatform: c.platform,
          capabilities: 'sw=' + (c.showSaveFilePicker ? 1 : 0) + ';rs=' + (c.readableStream ? 1 : 0) + ';cu=' + (c.blobUrl ? 1 : 0) + ';dl=' + (c.anchorDownload ? 1 : 0) + (c.webview ? ';webview=1' : ''),
        };
      })(),
    };
    try {
      const res = await fetchWithTimeout('/api/feedback', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, 10000);
      let json = null;
      try { json = await res.json(); } catch (e) {}
      if (!res.ok || (json && json.ok === false)) {
        const msg = (json && json.error && json.error.message) || ('HTTP ' + res.status);
        throw new Error(msg);
      }
      const data = (json && json.data) || json || {};
      lastCode = data.feedback_code || data.feedbackCode || data.code || '';
      dialog.querySelector('#bs-fb-code').textContent = lastCode || '(请稍后查询)';
      dialog.querySelector('#bs-fb-result').hidden = false;
      dialog.querySelector('#bs-fb-copy-summary').hidden = false;
      submitBtn.hidden = true;
      notice('反馈已发送成功！请保存下方反馈编号。', '成功');
    } catch (err) {
      notice('发送失败（' + ((err && err.message) || '网络异常') + '）。你可以点下方「复制完整诊断包 JSON」保存后离线发给作者。', '出错');
    } finally {
      submitBtn.disabled = false;
      submitBtn.removeAttribute('aria-busy');
    }
  });
  showDialog(dialog);
  return dialog;
}

export function mountDiagnostics(options) {
  return mountFeedbackUI(options);
}

export function mountFeedbackUI(options) {
  ensureStyle();
  const opts = options || {};
  let panel = document.getElementById(PANEL_ID);
  if (panel) return panel;
  panel = document.createElement('section');
  panel.id = PANEL_ID;
  panel.className = 'ef-panel bs-diag-panel';
  panel.setAttribute('aria-labelledby', 'bs-diag-title');
  panel.innerHTML = '<h2 id="bs-diag-title"><span class="ef-pair"><span class="ef-eyebrow slash">Diagnostics</span><span>问题反馈与自检</span></span></h2>' +
    '<p class="ef-field">下载失败或保存异常时，可先运行轻量自检定位网络 / 浏览器 / 代理原因（默认不拉取媒体文件、不消耗解析额度）。</p>' +
    '<div class="bs-diag-actions">' +
      '<button class="ef-btn go" type="button" id="bs-diag-run">一键下载自检</button>' +
      '<button class="ef-btn" type="button" id="bs-diag-feedback">提交问题反馈（附诊断轨迹）</button>' +
    '</div>' +
    '<label class="bs-diag-field" style="font-size:.8rem;color:var(--ef-ink-2)"><span>可选：粘贴本次解析出的链接用于深度探测（留空则只检测本站与本地能力）</span>' +
      '<input id="bs-diag-url" type="url" inputmode="url" placeholder="粘贴本站 /api/proxy 链接或测试直链（可选）" autocomplete="off"></label>' +
    '<ul class="bs-diag-probes" id="bs-diag-results" hidden></ul>' +
    '<div class="bs-diag-conclusion" id="bs-diag-conclusion" hidden></div>' +
    '<p class="ef-field" id="bs-diag-status" role="status" hidden></p>';

  const settingsHost = document.getElementById('view-settings');
  if (settingsHost) settingsHost.appendChild(panel);
  else {
    const footer = document.querySelector('footer');
    if (footer && footer.parentNode) footer.parentNode.insertBefore(panel, footer);
    else document.body.appendChild(panel);
  }

  let lastDiag = null;
  const runBtn = panel.querySelector('#bs-diag-run');
  const listEl = panel.querySelector('#bs-diag-results');
  const conclEl = panel.querySelector('#bs-diag-conclusion');
  const stEl = panel.querySelector('#bs-diag-status');
  runBtn.addEventListener('click', async () => {
    const rawUrl = (panel.querySelector('#bs-diag-url').value || '').trim();
    let proxyUrl = opts.proxyUrl || '';
    let directUrl = opts.directUrl || '';
    if (rawUrl) {
      try {
        const u = new URL(rawUrl, location.href);
        if (u.pathname.indexOf('/api/proxy') >= 0) proxyUrl = u.href;
        else directUrl = u.href;
      } catch (e) {
        stEl.hidden = false;
        stEl.textContent = '链接格式不正确，请检查或留空后重试。';
        return;
      }
    }
    runBtn.disabled = true;
    runBtn.setAttribute('aria-busy', 'true');
    stEl.hidden = false;
    stEl.textContent = '正在依次运行自检探针（最多约 20 秒）…';
    listEl.hidden = false;
    listEl.innerHTML = '<li class="bs-diag-probe is-skip">正在探测本站可达性与本地能力…</li>';
    try {
      lastDiag = await runDiagnostics({ proxyUrl: proxyUrl, directUrl: directUrl, withMedia: !!(proxyUrl || directUrl) });
      listEl.innerHTML = lastDiag.probes.map((p) => {
        const icon = p.status === 'ok' ? '✔ 通过' : (p.status === 'skip' ? '— 跳过' : '✖ 未通过');
        const cls = p.status === 'ok' ? 'is-ok' : (p.status === 'skip' ? 'is-skip' : 'is-fail');
        return '<li class="bs-diag-probe ' + cls + '"><b>' + icon + '</b><span>' + esc(p.detail) + '</span>' + (p.ms !== undefined && p.status !== 'skip' ? '<span class="ef-field">' + esc(p.ms) + ' ms</span>' : '') + '</li>';
      }).join('');
      conclEl.hidden = false;
      conclEl.textContent = lastDiag.conclusion;
      stEl.hidden = true;
    } catch (err) {
      stEl.textContent = '自检执行异常：' + ((err && err.message) || '未知错误');
    } finally {
      runBtn.disabled = false;
      runBtn.removeAttribute('aria-busy');
    }
  });
  panel.querySelector('#bs-diag-feedback').addEventListener('click', () => {
    openFeedbackDialog({
      title: '下载自检反馈',
      category: 'download_error',
      errorMessage: lastDiag ? lastDiag.conclusion.slice(0, 200) : '',
    });
  });
  return panel;
}

export function initDiagnosticsFeedback(options) {
  const opts = options || {};
  const panel = mountFeedbackUI(opts);
  if (opts.openButtonSelector) {
    const btns = document.querySelectorAll(opts.openButtonSelector);
    Array.prototype.forEach.call(btns, (btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        openFeedbackDialog(typeof opts.getPrefill === 'function' ? opts.getPrefill() : {});
      });
    });
  }
  return panel;
}

export function runSelfCheck(options) {
  return runDiagnostics(options);
}
