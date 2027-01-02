// 前端错误采集与上报：全局脚本错误、未处理 Promise 拒绝、资源/模块加载失败、启动失败与 v2 结构化事件。
// 纯 ES5，必须在 head 中最先同步加载（在 polyfills.js 之后、其他脚本之前），保证能捕获模块解析错误。
// 采集内容仅用于排障：错误信息/堆栈 + 页面路径 + 匿名访客 ID + 最小化的设备环境摘要；
// 不采集 Cookie、本地存储内容、输入内容或账号信息；服务端不保存 IP（仅用于短时限流）。
(function (global) {
  'use strict';
  if (!global || global.__bsBootInstalled) return;
  global.__bsBootInstalled = true;

  var VERSION = clean(global.__BS_BUILD__ || '2.1.1', 40) || '2.1.1';
  var ENDPOINT = '/api/client-error';
  var WINDOW_MS = 60000;
  var MAX_PER_MIN = 24; // 普通错误每分钟配额，给 manual/feedback 预留余量
  var MAX_TOTAL_MIN = 30;
  var windowStart = Date.now();
  var windowCount = 0;
  var reportCount = 0;
  var seen = {};
  var pendingRepeats = {};
  var disabled = false;
  var trackerHooks = [];
  global.__BS_NOISE_COUNTS__ = global.__BS_NOISE_COUNTS__ || {};
  try { if (navigator && navigator.webdriver === true) disabled = true; } catch (error) {}
  try { if (global.location && global.location.protocol === 'file:') disabled = true; } catch (error) {}

  function clean(value, max) {
    var text = value === null || value === undefined ? '' : String(value);
    text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
    return text.length > max ? text.slice(0, max) : text;
  }
  function cleanMultiline(value, max) {
    var text = value === null || value === undefined ? '' : String(value);
    text = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
    return text.length > max ? text.slice(0, max) : text;
  }
  function toInt(value) {
    var n = Number(value);
    if (!isFinite(n) || n < 0) return 0;
    n = Math.floor(n);
    return n > 99999 ? 99999 : n;
  }
  function hasModules() {
    try { return typeof HTMLScriptElement !== 'undefined' && 'noModule' in HTMLScriptElement.prototype; } catch (error) { return false; }
  }
  function hasDynamicImport() {
    try { return typeof new Function('u', 'return import(u)') === 'function'; } catch (error) { return false; }
  }
  function supports(css) {
    try { return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports(css); } catch (error) { return false; }
  }
  function isMobileUa() {
    try { return /Android|iPhone|iPad|iPod|Mobile/i.test(String(navigator.userAgent || '')); } catch (error) { return false; }
  }
  function readVisitor() {
    try {
      var raw = String(localStorage.getItem('kd_vid') || '');
      if (/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i.test(raw)) return raw;
    } catch (error) {}
    return '';
  }
  function featureSummary() {
    var parts = [];
    parts.push('modules=' + (hasModules() ? 1 : 0));
    parts.push('dynImport=' + (hasDynamicImport() ? 1 : 0));
    parts.push('cssIs=' + (supports('selector(:is(*))') ? 1 : 0));
    parts.push('cssInset=' + (supports('inset: 0') ? 1 : 0));
    parts.push('cssClamp=' + (supports('width: clamp(1px, 2px, 3px)') ? 1 : 0));
    try { parts.push('sw=' + (typeof global.showSaveFilePicker === 'function' ? 1 : 0)); } catch (error) {}
    try { parts.push('rs=' + (typeof global.ReadableStream === 'function' ? 1 : 0)); } catch (error) {}
    try { parts.push('cu=' + (global.URL && typeof global.URL.createObjectURL === 'function' ? 1 : 0)); } catch (error) {}
    try { parts.push('dl=' + (document.createElement('a').hasAttribute('download') || 'download' in document.createElement('a') ? 1 : 0)); } catch (error) {}
    try { parts.push('vt=' + (typeof document.startViewTransition === 'function' ? 1 : 0)); } catch (error) {}
    try { parts.push('bc=' + (navigator && typeof navigator.sendBeacon === 'function' ? 1 : 0)); } catch (error) {}
    var mobile = isMobileUa();
    try { if (navigator.userAgentData && navigator.userAgentData.mobile) mobile = true; } catch (error) {}
    parts.push('mob=' + (mobile ? 1 : 0));
    try {
      var uap = navigator.userAgentData && navigator.userAgentData.platform;
      if (uap) parts.push('uap=' + clean(uap, 30).replace(/[^A-Za-z0-9_.-]/g, ''));
    } catch (error) {}
    try {
      var patched = global.__BS_POLYFILLS__;
      if (patched && patched.length) parts.push('polyfilled=' + patched.join(','));
    } catch (error) {}
    return clean(parts.join(';'), 500);
  }
  function deviceInfo() {
    var info = {};
    try { info.platform = clean(navigator.platform || '', 60); } catch (error) {}
    try { info.language = clean(navigator.language || '', 40); } catch (error) {}
    try { info.screen = clean(screen.width + 'x' + screen.height, 24); } catch (error) {}
    try { info.viewport = clean(global.innerWidth + 'x' + global.innerHeight, 24); } catch (error) {}
    try { info.dpr = clean(global.devicePixelRatio || 1, 12); } catch (error) {}
    try { if (navigator.hardwareConcurrency) info.cores = clean(navigator.hardwareConcurrency, 8); } catch (error) {}
    try { if (navigator.deviceMemory) info.memory = clean(navigator.deviceMemory, 8); } catch (error) {}
    try { info.online = navigator.onLine ? 1 : 0; } catch (error) {}
    info.features = featureSummary();
    return info;
  }
  function currentMode() {
    return hasModules() ? 'modern' : 'legacy';
  }
  function pagePath() {
    try { return clean(global.location.pathname + (global.location.hash || ''), 300); } catch (error) { return ''; }
  }
  // 脱敏：去掉 URL 的 query/hash，并抹掉 sig=、token=、SESSDATA= 等敏感键值。
  function redactUrls(text) {
    var out = text === null || text === undefined ? '' : String(text);
    out = out.replace(/https?:\/\/[^\s"'<>\\)]+/gi, function (url) {
      return url.split('?')[0].split('#')[0];
    });
    out = out.replace(/\b(sig|signature|token|access_token|auth|authorization|session|sessdata|music_u|cookie|key|expires|exp|w_rid)\s*=\s*[^\s;&,]+/gi, '$1=[redacted]');
    return out;
  }
  // FNV-1a 32 位同步短 hash：不阻塞上报，也不依赖异步 crypto。
  function hashText(text) {
    var h = 2166136261;
    var s = String(text);
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8);
  }
  function shortUrl(url) {
    try {
      var parsed = new URL(String(url), global.location.href);
      return parsed.pathname;
    } catch (error) {
      return redactUrls(clean(url, 200)).split('?')[0].split('#')[0];
    }
  }
  function isSameOriginUrl(url) {
    if (!url) return false;
    try {
      var resolved = new URL(String(url), global.location.href);
      return resolved.protocol === global.location.protocol && resolved.host === global.location.host;
    } catch (error) {
      var text = String(url);
      if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(text)) return false;
      return text.charAt(0) === '/';
    }
  }
  function bumpSendFails() {
    global.__BS_SEND_FAILS__ = (Number(global.__BS_SEND_FAILS__) || 0) + 1;
  }
  function send(payload) {
    try {
      var body = JSON.stringify(payload);
      var sent = false;
      try {
        if (navigator && typeof navigator.sendBeacon === 'function') {
          var blob = new Blob([body], { type: 'application/json' });
          sent = navigator.sendBeacon(ENDPOINT, blob) === true;
        }
      } catch (error) { sent = false; }
      if (sent) return true;
      if (typeof global.fetch === 'function') {
        try {
          var task = global.fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: body,
            credentials: 'same-origin',
            keepalive: true
          });
          if (task && typeof task.then === 'function') {
            task.then(function (res) {
              if (!res || !(res.status >= 200 && res.status < 300)) bumpSendFails();
            }, function () { bumpSendFails(); });
          }
        } catch (error) { bumpSendFails(); }
      } else {
        bumpSendFails();
      }
      return false;
    } catch (error) {
      bumpSendFails();
      return false;
    }
  }

  function rollWindow(now) {
    if (now - windowStart >= WINDOW_MS || now < windowStart) {
      windowStart = now;
      windowCount = 0;
      // 顺带清理过期 dedup 记录，避免长期挂页内存增长
      for (var k in seen) {
        if (Object.prototype.hasOwnProperty.call(seen, k) && now - seen[k].ts >= WINDOW_MS) {
          delete seen[k];
          delete pendingRepeats[k];
        }
      }
    }
  }
  function allowRate(isHighPriority, now) {
    rollWindow(now);
    if (windowCount >= MAX_TOTAL_MIN) return false;
    if (!isHighPriority && windowCount >= MAX_PER_MIN) return false;
    return true;
  }
  function takeDedup(key, now) {
    var entry = seen[key];
    if (entry && now - entry.ts < WINDOW_MS) {
      entry.count += 1;
      pendingRepeats[key] = (pendingRepeats[key] || 0) + 1;
      return 0;
    }
    var prevRepeats = pendingRepeats[key] || 0;
    delete pendingRepeats[key];
    seen[key] = { ts: now, count: 1 };
    return prevRepeats;
  }
  function report(info) {
    try {
      if (disabled || !info) return false;
      var now = Date.now();
      var kind = clean(info.kind || 'js', 20);
      var isHigh = kind === 'manual' || info.category === 'telemetry' || info.priority === 'high';
      if (!allowRate(isHigh, now)) return false;
      var message = clean(redactUrls(info.message || ''), 500);
      if (!message) message = '(无错误信息)';
      var source = clean(redactUrls(info.source || ''), 300);
      if (/^(?:chrome|moz|safari|webkit)-extension:/i.test(source)) return false;
      var line = toInt(info.line);
      var col = toInt(info.col);
      var key = 'v1|' + kind + '|' + message + '|' + source + '|' + line;
      var repeats = takeDedup(key, now);
      if (!repeats && seen[key].count > 1) return false;
      windowCount += 1;
      reportCount += 1;
      var payload = {
        kind: kind,
        message: message,
        source: source,
        line: line,
        col: col,
        stack: cleanMultiline(redactUrls(info.stack || ''), 3000),
        page: pagePath(),
        app: VERSION,
        mode: currentMode(),
        visitor: readVisitor(),
        device: deviceInfo(),
        ts: now
      };
      if (repeats > 0) payload.repeat_count = repeats;
      send(payload);
      return true;
    } catch (error) { return false; }
  }

  var CATEGORY_KIND = {
    exception: 'js',
    api_error: 'manual',
    download_error: 'manual',
    resource_error: 'resource',
    capability_error: 'manual',
    telemetry: 'manual'
  };
  function pick(obj, camel, snake, fallback) {
    if (!obj) return fallback;
    if (obj[camel] !== undefined && obj[camel] !== null) return obj[camel];
    if (obj[snake] !== undefined && obj[snake] !== null) return obj[snake];
    return fallback;
  }
  function sendEvent(evt) {
    try {
      if (disabled || !evt || typeof evt !== 'object') return false;
      var now = Date.now();
      var category = clean(evt.category || 'exception', 40);
      var isHigh = category === 'telemetry' || evt.kind === 'manual' || evt.priority === 'high';
      if (!allowRate(isHigh, now)) return false;
      var message = clean(redactUrls(evt.message || '(无错误信息)'), 500);
      var dedupKey = clean(evt.dedup_key || evt.dedupKey || '', 80);
      if (!dedupKey) dedupKey = hashText(category + '|' + (evt.stage || '') + '|' + (pick(evt, 'bizCode', 'biz_code', '')) + '|' + message);
      var key = 'v2|' + dedupKey;
      var repeats = takeDedup(key, now);
      // 窗口内重复命中只累加计数不重复发送；60s 窗口过期后同 key 可再次上报。
      if (seen[key].count > 1) return false;
      windowCount += 1;
      reportCount += 1;
      var kind = clean(evt.kind || CATEGORY_KIND[category] || 'manual', 20);
      var payload = {
        schema_v: 2,
        kind: kind,
        category: category,
        severity: clean(evt.severity || 'error', 16),
        outcome: clean(evt.outcome || 'failed_unrecovered', 32),
        message: message,
        dedup_key: dedupKey,
        repeat_count: Math.min(100000, toInt(repeats)),
        first_ts: (Number(pick(evt, 'firstTs', 'first_ts', now)) > 1e11 ? Math.floor(Number(pick(evt, 'firstTs', 'first_ts', now))) : now),
        ts: now
      };
      var source = clean(redactUrls(evt.source || ''), 300);
      if (source) payload.source = source;
      if (evt.line !== undefined || evt.col !== undefined) { payload.line = toInt(evt.line); payload.col = toInt(evt.col); }
      if (evt.stack) payload.stack = cleanMultiline(redactUrls(evt.stack), 3000);
      payload.page = clean(evt.page || pagePath(), 300);
      payload.app = clean(evt.app || VERSION, 40);
      payload.mode = clean(evt.mode || currentMode(), 20);
      payload.visitor = clean(evt.visitor || readVisitor(), 64);
      payload.device = evt.device && typeof evt.device === 'object' ? evt.device : deviceInfo();
      var strFields = [['operation_id', 'operationId'], ['trace_id', 'traceId'], ['session_id', 'sessionId'], ['stage', 'stage'], ['service', 'service'], ['action', 'action'], ['save_mode', 'saveMode'], ['channel', 'channel'], ['edge_colo', 'edgeColo'], ['country', 'country']];
      for (var i = 0; i < strFields.length; i++) {
        var v = pick(evt, strFields[i][1], strFields[i][0], '');
        if (v !== '' && v !== undefined && v !== null) payload[strFields[i][0]] = clean(v, 120);
      }
      var host = pick(evt, 'targetHost', 'target_host', '');
      if (host) payload.target_host = clean(host, 120);
      var fhost = pick(evt, 'finalHost', 'final_host', '');
      if (fhost) payload.final_host = clean(fhost, 120);
      var httpStatus = pick(evt, 'httpStatus', 'http_status', 0);
      if (Number(httpStatus) > 0) payload.http_status = toInt(httpStatus);
      var biz = pick(evt, 'bizCode', 'biz_code', '');
      if (biz !== '' && biz !== null && biz !== undefined) payload.biz_code = clean(biz, 80);
      var upstream = pick(evt, 'upstreamHttp', 'upstream_http', 0);
      if (Number(upstream) > 0) payload.upstream_http = toInt(upstream);
      if (evt.app_build || evt.appBuild) payload.app_build = clean(evt.app_build || evt.appBuild, 60);
      if (evt.context !== undefined && evt.context !== null) {
        try {
          var ctxStr = redactUrls(JSON.stringify(evt.context));
          payload.context = ctxStr.length >= 2000 ? { summary: ctxStr.slice(0, 1800) } : JSON.parse(ctxStr);
        } catch (error) {}
      }
      send(payload);
      for (var j = 0; j < trackerHooks.length; j++) {
        try { trackerHooks[j](payload); } catch (error) {}
      }
      return true;
    } catch (error) { return false; }
  }
  function sendBatch(events) {
    try {
      if (disabled || !events || !events.length) return false;
      var now = Date.now();
      rollWindow(now);
      var batch = [];
      for (var i = 0; i < events.length && batch.length < 20; i++) {
        var evt = events[i];
        if (!evt || typeof evt !== 'object') continue;
        if (windowCount >= MAX_TOTAL_MIN) break;
        windowCount += 1;
        reportCount += 1;
        var copy = {};
        for (var k in evt) if (Object.prototype.hasOwnProperty.call(evt, k)) copy[k] = evt[k];
        copy.schema_v = 2;
        if (!copy.message) copy.message = '(批量事件)';
        copy.message = clean(redactUrls(copy.message), 500);
        if (!copy.page) copy.page = pagePath();
        if (!copy.app) copy.app = VERSION;
        if (!copy.visitor) copy.visitor = readVisitor();
        if (!copy.device) copy.device = deviceInfo();
        if (!copy.dedup_key) copy.dedup_key = hashText(copy.category + '|' + copy.stage + '|' + copy.message);
        if (!copy.ts) copy.ts = now;
        batch.push(copy);
      }
      if (!batch.length) return false;
      send({ events: batch });
      return true;
    } catch (error) { return false; }
  }

  // 窄匹配 ViewTransition 浏览器噪声：只过滤明确文案且无本站脚本栈的异常，禁止一刀切过滤 Abort。
  function isViewTransitionNoise(message, stack) {
    if (!/Transition was aborted because of invalid state|ViewTransition opt-in disabled|Skipping view transition/i.test(String(message || ''))) return false;
    var st = String(stack || '');
    return !st || st.indexOf('/assets/') < 0;
  }
  function recordNoise(name) {
    global.__BS_NOISE_COUNTS__ = global.__BS_NOISE_COUNTS__ || {};
    global.__BS_NOISE_COUNTS__[name] = (Number(global.__BS_NOISE_COUNTS__[name]) || 0) + 1;
  }
  function onError(event) {
    try {
      if (!event) return;
      if (event.message) {
        if (/ResizeObserver loop/i.test(String(event.message))) return;
        if (String(event.message) === 'Script error.' && !event.filename && (!event.error || !event.error.stack)) {
          global.__BS_NOISE_COUNTS__ = global.__BS_NOISE_COUNTS__ || {};
          global.__BS_NOISE_COUNTS__.crossOriginScriptError = (global.__BS_NOISE_COUNTS__.crossOriginScriptError || 0) + 1;
          return;
        }
        if (event.filename && !isSameOriginUrl(event.filename)) return;
        var error = event.error;
        report({
          kind: 'js',
          message: event.message,
          source: event.filename || '',
          line: event.lineno,
          col: event.colno,
          stack: error && error.stack ? error.stack : ''
        });
        return;
      }
      var target = event.target;
      if (!target || target === global || !target.tagName) return;
      var tag = String(target.tagName).toLowerCase();
      if (tag !== 'script' && tag !== 'link') return;
      var url = target.src || target.href || '';
      if (!url) return;
      if (!isSameOriginUrl(url)) return;
      var path = shortUrl(url);
      if (tag === 'script' && target.type === 'module') {
        report({ kind: 'module', message: '模块脚本加载失败: ' + path, source: url });
      } else {
        report({ kind: 'resource', message: '资源加载失败: ' + tag + ' ' + path, source: url });
      }
    } catch (error) {}
  }
  function onRejection(event) {
    try {
      var reason = event && event.reason;
      var message = reason && reason.message ? reason.message : String(reason);
      var stack = reason && reason.stack ? reason.stack : '';
      if (isViewTransitionNoise(message, stack)) { recordNoise('viewTransition'); return; }
      report({ kind: 'promise', message: message, stack: stack, source: '' });
    } catch (error) {}
  }
  function watchStartup() {
    try {
      if (disabled || global.__BS_BOOTED__) return;
      if (global.__bsLegacyRequested || global.__bsFallbackPending) return;
      report({ kind: 'startup', message: '页面主脚本未启动（__BS_BOOTED__ 未设置）' });
    } catch (error) {}
  }

  global.__bsFallbackLegacy = function (url) {
    try {
      if (!url) return;
      var check = function () {
        setTimeout(function () {
          try {
            if (global.__BS_BOOTED__ || global.__bsLegacyRequested) return;
            global.__bsLegacyRequested = true;
            global.__bsFallbackPending = true;
            var tag = document.createElement('script');
            tag.src = String(url);
            tag.onload = function () {
              global.__bsFallbackPending = false;
              setTimeout(function () {
                try {
                  if (global.__BS_BOOTED__) return;
                  report({ kind: 'startup', message: 'legacy 兼容包执行后主脚本仍未启动' });
                } catch (error) {}
              }, 800);
            };
            tag.onerror = function () {
              global.__bsFallbackPending = false;
              report({ kind: 'startup', message: 'legacy 兼容包加载失败', source: String(url) });
            };
            (document.body || document.documentElement).appendChild(tag);
          } catch (error) {}
        }, 300);
      };
      if (document.readyState === 'complete') check();
      else global.addEventListener('load', check);
    } catch (error) {}
  };

  try {
    global.addEventListener('error', onError, true);
    global.addEventListener('unhandledrejection', onRejection);
  } catch (error) {}
  try {
    if (document.readyState === 'complete') setTimeout(watchStartup, 800);
    else global.addEventListener('load', function () { setTimeout(watchStartup, 1500); });
  } catch (error) {}

  global.BSReport = {
    report: report,
    error: function (error, context) {
      var message = error && error.message ? error.message : String(error);
      if (context) message = context + ': ' + message;
      message = redactUrls(message);
      var category = context && context.category ? context.category : 'exception';
      return report({
        kind: 'manual',
        category: category,
        priority: 'high',
        message: message,
        stack: error && error.stack ? redactUrls(error.stack) : ''
      });
    },
    sendEvent: sendEvent,
    sendBatch: sendBatch,
    redact: redactUrls,
    hash: hashText,
    status: function () { return { disabled: disabled, sent: reportCount, windowCount: windowCount, noise: global.__BS_NOISE_COUNTS__, polyfills: (global.__BS_POLYFILLS__ || []).slice() }; }
  };
  global.BSReport._registerTracker = function (fn) {
    if (typeof fn === 'function' && trackerHooks.indexOf(fn) < 0) trackerHooks.push(fn);
  };
})(typeof window !== 'undefined' ? window : this);
