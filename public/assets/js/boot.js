// 前端错误采集与上报：全局脚本错误、未处理 Promise 拒绝、资源/模块加载失败、启动失败探测。
// 纯 ES5，必须在 head 中最先同步加载（在 polyfills.js 之后、其他脚本之前），保证能捕获模块解析错误。
// 采集内容仅用于排障：错误信息/堆栈 + 页面路径 + 匿名访客 ID + 最小化的设备环境摘要；
// 不采集 Cookie、本地存储内容、输入内容或账号信息；服务端不保存 IP（仅用于短时限流）。
(function (global) {
  'use strict';
  if (!global || global.__bsBootInstalled) return;
  global.__bsBootInstalled = true;

  var VERSION = '1.0.0';
  var ENDPOINT = '/api/client-error';
  var MAX_REPORTS = 8;
  var reportCount = 0;
  var seen = {};
  var disabled = false;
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
  // 资源/第三方脚本失败噪音过滤：只把同源脚本、样式和同源 JS 异常视为站内错误。
  // （例如 Cloudflare Web Analytics 自动注入到页面的 static.cloudflareinsights.com beacon 被广告拦截器挡住时不上报。）
  function isSameOriginUrl(url) {
    if (!url) return false;
    try {
      var resolved = new URL(String(url), global.location.href);
      return resolved.protocol === global.location.protocol && resolved.host === global.location.host;
    } catch (error) {
      // 无法解析时：以 // 开头的协议相对地址或带协议的绝对地址按跨域处理，其余相对路径按同源处理
      var text = String(url);
      if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(text)) return false;
      return text.charAt(0) === '/';
    }
  }
  function shortUrl(url) {
    try {
      var parsed = new URL(String(url), global.location.href);
      return parsed.pathname + (parsed.search || '');
    } catch (error) {
      return clean(url, 200);
    }
  }
  function send(payload) {
    var body = JSON.stringify(payload);
    var sent = false;
    try {
      if (navigator && typeof navigator.sendBeacon === 'function') {
        var blob = new Blob([body], { type: 'application/json' });
        sent = navigator.sendBeacon(ENDPOINT, blob) === true;
      }
    } catch (error) { sent = false; }
    if (sent) return;
    try {
      if (typeof global.fetch === 'function') {
        var task = global.fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: body,
          credentials: 'same-origin',
          keepalive: true
        });
        if (task && typeof task.catch === 'function') task.catch(function () {});
      }
    } catch (error) {}
  }
  function report(info) {
    try {
      if (disabled || !info) return;
      if (reportCount >= MAX_REPORTS) return;
      var kind = clean(info.kind || 'js', 20);
      var message = clean(info.message || '', 500);
      if (!message) message = '(无错误信息)';
      var source = clean(info.source || '', 300);
      if (/^(?:chrome|moz|safari|webkit)-extension:/i.test(source)) return;
      var line = toInt(info.line);
      var col = toInt(info.col);
      var key = kind + '|' + message + '|' + source + '|' + line;
      if (seen[key]) return;
      seen[key] = true;
      reportCount += 1;
      send({
        kind: kind,
        message: message,
        source: source,
        line: line,
        col: col,
        stack: cleanMultiline(info.stack || '', 3000),
        page: pagePath(),
        app: VERSION,
        mode: currentMode(),
        visitor: readVisitor(),
        device: deviceInfo(),
        ts: Date.now()
      });
    } catch (error) {}
  }

  function onError(event) {
    try {
      if (!event) return;
      if (event.message) {
        if (/ResizeObserver loop/i.test(String(event.message))) return;
        // 跨域第三方脚本抛出的异常同样忽略（本站脚本均为同源加载）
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
      // 只上报本站资源加载失败；第三方统计/广告脚本被拦截不算站点故障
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
      report({ kind: 'promise', message: message, stack: stack, source: '' });
    } catch (error) {}
  }
  function watchStartup() {
    try {
      if (disabled || global.__BS_BOOTED__) return;
      // 正在或已经请求 legacy 兼容包时，由兼容包加载回调负责判断，避免误报
      if (global.__bsLegacyRequested || global.__bsFallbackPending) return;
      report({ kind: 'startup', message: '页面主脚本未启动（__BS_BOOTED__ 未设置）' });
    } catch (error) {}
  }

  // 模块图加载/解析失败时的兜底：页面 load 后主脚本仍未启动，就注入 legacy IIFE 包再试一次。
  // 现代浏览器主脚本正常时会先设置 __BS_BOOTED__，不会触发；Chrome 61-62、旧 Safari 等
  // 支持 ES Module 却缺少 async generator / for await 的内核可借此恢复全部功能。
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
      report({ kind: 'manual', message: message, stack: error && error.stack ? error.stack : '' });
    },
    status: function () { return { disabled: disabled, sent: reportCount, polyfills: (global.__BS_POLYFILLS__ || []).slice() }; }
  };
})(typeof window !== 'undefined' ? window : this);
