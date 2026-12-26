// 兼容垫片：为 Chromium 55–74 等旧版 Android WebView 补齐运行期缺失的标准 API。
// 纯 ES5 语法，必须在所有模块脚本之前同步加载；现代浏览器上已存在的 API 一律不覆盖。
// 每补齐一项都会把名字记入 window.__BS_POLYFILLS__，供错误上报记录设备缺少的能力。
(function (global) {
  'use strict';
  var patched = [];
  function define(obj, key, value) {
    if (!obj) return false;
    try {
      Object.defineProperty(obj, key, { value: value, configurable: true, writable: true });
    } catch (error) {
      try { obj[key] = value; } catch (error2) { return false; }
    }
    return true;
  }
  function mark(name, obj, key, value) {
    if (define(obj, key, value)) patched.push(name);
  }
  var hasOwn = Object.prototype.hasOwnProperty;
  var slice = Array.prototype.slice;

  // ---------- Promise ----------
  if (typeof Promise === 'function' && typeof Promise.prototype.then === 'function') {
    if (!Promise.prototype['finally']) {
      mark('promise.finally', Promise.prototype, 'finally', function (onFinally) {
        var P = this.constructor || Promise;
        var cb = typeof onFinally === 'function' ? onFinally : function () {};
        return this.then(
          function (value) { return P.resolve(cb()).then(function () { return value; }); },
          function (reason) { return P.resolve(cb()).then(function () { throw reason; }); }
        );
      });
    }
    if (!Promise.allSettled) {
      mark('promise.allSettled', Promise, 'allSettled', function (iterable) {
        var items = [];
        var source = iterable && typeof iterable[Symbol.iterator] === 'function' ? iterable : iterable || [];
        for (var it = source[Symbol.iterator](), step = it.next(); !step.done; step = it.next()) items.push(step.value);
        return Promise.all(items.map(function (item) {
          return Promise.resolve(item).then(
            function (value) { return { status: 'fulfilled', value: value }; },
            function (reason) { return { status: 'rejected', reason: reason }; }
          );
        }));
      });
    }
  }

  // ---------- String ----------
  if (!String.prototype.padStart) {
    mark('string.padStart', String.prototype, 'padStart', function (length, pad) {
      var value = String(this);
      var filler = pad === undefined ? ' ' : String(pad);
      var target = Number(length) || 0;
      if (value.length >= target || !filler) return value;
      var out = '';
      while (out.length < target - value.length) out += filler;
      return out.slice(0, target - value.length) + value;
    });
  }
  if (!String.prototype.padEnd) {
    mark('string.padEnd', String.prototype, 'padEnd', function (length, pad) {
      var value = String(this);
      var filler = pad === undefined ? ' ' : String(pad);
      var target = Number(length) || 0;
      if (value.length >= target || !filler) return value;
      var out = value;
      while (out.length < target) out += filler;
      return out.slice(0, target);
    });
  }
  if (!String.prototype.trimStart) {
    mark('string.trimStart', String.prototype, 'trimStart', function () { return String(this).replace(/^[\s\uFEFF\xA0]+/, ''); });
  }
  if (!String.prototype.trimEnd) {
    mark('string.trimEnd', String.prototype, 'trimEnd', function () { return String(this).replace(/[\s\uFEFF\xA0]+$/, ''); });
  }
  if (!String.prototype.at) {
    mark('string.at', String.prototype, 'at', function (index) {
      var value = String(this);
      var n = Math.trunc(Number(index)) || 0;
      if (n < 0) n += value.length;
      return n < 0 || n >= value.length ? undefined : value.charAt(n);
    });
  }
  if (!String.prototype.replaceAll) {
    mark('string.replaceAll', String.prototype, 'replaceAll', function (search, replacement) {
      var value = String(this);
      if (search instanceof RegExp) {
        if (!search.global) throw new TypeError('replaceAll must be called with a global RegExp');
        return value.replace(search, replacement);
      }
      var needle = String(search);
      if (!needle) return value;
      if (typeof replacement === 'function') {
        return value.split(needle).map(function (part, index, all) { return index < all.length - 1 ? part + replacement(needle, index * (needle.length + 1), value) : part; }).join('');
      }
      return value.split(needle).join(String(replacement));
    });
  }
  if (!String.prototype.matchAll) {
    // 标准实现返回迭代器；这里返回带 index/input 的匹配数组，本站在此之前只用于展开遍历。
    mark('string.matchAll', String.prototype, 'matchAll', function (regexp) {
      var re = regexp instanceof RegExp ? new RegExp(regexp.source, regexp.flags.indexOf('g') >= 0 ? regexp.flags : regexp.flags + 'g') : new RegExp(regexp, 'g');
      var value = String(this);
      var out = [];
      var m = re.exec(value);
      var guard = 0;
      while (m && guard < 100000) {
        guard += 1;
        out.push(m);
        if (m[0] === '') re.lastIndex += 1;
        m = re.exec(value);
      }
      return out;
    });
  }

  // ---------- Array ----------
  if (!Array.prototype.at) {
    mark('array.at', Array.prototype, 'at', function (index) {
      var n = Math.trunc(Number(index)) || 0;
      if (n < 0) n += this.length;
      return n < 0 || n >= this.length ? undefined : this[n];
    });
  }
  if (!Array.prototype.flat) {
    mark('array.flat', Array.prototype, 'flat', function (depth) {
      var d = depth === undefined ? 1 : Math.trunc(Number(depth)) || 0;
      var out = [];
      function walk(list, level) {
        for (var i = 0; i < list.length; i += 1) {
          var item = list[i];
          if (level > 0 && Array.isArray(item)) walk(item, level - 1);
          else out.push(item);
        }
      }
      walk(this, d);
      return out;
    });
  }
  if (!Array.prototype.flatMap) {
    mark('array.flatMap', Array.prototype, 'flatMap', function (fn, thisArg) {
      var out = [];
      for (var i = 0; i < this.length; i += 1) {
        var mapped = fn.call(thisArg, this[i], i, this);
        if (Array.isArray(mapped)) { for (var j = 0; j < mapped.length; j += 1) out.push(mapped[j]); }
        else out.push(mapped);
      }
      return out;
    });
  }

  // ---------- Object ----------
  if (!Object.fromEntries) {
    mark('object.fromEntries', Object, 'fromEntries', function (iterable) {
      var out = {};
      if (!iterable) return out;
      for (var it = iterable[Symbol.iterator](), step = it.next(); !step.done; step = it.next()) {
        var pair = step.value;
        if (pair && pair.length >= 2) out[pair[0]] = pair[1];
      }
      return out;
    });
  }
  if (!Object.hasOwn) {
    mark('object.hasOwn', Object, 'hasOwn', function (obj, key) { return obj != null && hasOwn.call(Object(obj), key); });
  }

  // ---------- DOM ----------
  function fragmentOf(args) {
    var frag = document.createDocumentFragment();
    for (var i = 0; i < args.length; i += 1) {
      var arg = args[i];
      if (arg && arg.nodeType) frag.appendChild(arg);
      else frag.appendChild(document.createTextNode(String(arg)));
    }
    return frag;
  }
  if (typeof Element !== 'undefined') {
    if (!Element.prototype.append) {
      mark('element.append', Element.prototype, 'append', function () { this.appendChild(fragmentOf(slice.call(arguments))); });
    }
    if (!Element.prototype.prepend) {
      mark('element.prepend', Element.prototype, 'prepend', function () { this.insertBefore(fragmentOf(slice.call(arguments)), this.firstChild); });
    }
    if (!Element.prototype.replaceChildren) {
      mark('element.replaceChildren', Element.prototype, 'replaceChildren', function () {
        while (this.firstChild) this.removeChild(this.firstChild);
        if (arguments.length) this.appendChild(fragmentOf(slice.call(arguments)));
      });
    }
    if (!Element.prototype.getAnimations) {
      // 旧浏览器没有 Web Animations 查询接口；返回空数组让过渡等待逻辑直接结束。
      mark('element.getAnimations', Element.prototype, 'getAnimations', function () { return []; });
    }
  }
  if (typeof AbortController === 'undefined') {
    mark('abortController', global, 'AbortController', (function () {
      function AbortController() {
        var listeners = [];
        var signal = {
          aborted: false,
          onabort: null,
          addEventListener: function (type, fn) { if (type === 'abort' && typeof fn === 'function' && listeners.indexOf(fn) < 0) listeners.push(fn); },
          removeEventListener: function (type, fn) { var i = listeners.indexOf(fn); if (type === 'abort' && i >= 0) listeners.splice(i, 1); },
          dispatchEvent: function (event) {
            var ev = event || { type: 'abort', target: signal };
            for (var i = 0; i < listeners.length; i += 1) { try { listeners[i].call(signal, ev); } catch (error) {} }
            return true;
          }
        };
        this.signal = signal;
        this.abort = function () {
          if (signal.aborted) return;
          signal.aborted = true;
          var ev = { type: 'abort', target: signal };
          signal.dispatchEvent(ev);
          if (typeof signal.onabort === 'function') { try { signal.onabort(ev); } catch (error) {} }
        };
      }
      return AbortController;
    })());
  }

  global.__BS_POLYFILLS__ = patched;
})(typeof window !== 'undefined' ? window : this);
