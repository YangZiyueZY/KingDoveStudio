// 汽水音乐页：vid 解析、档位下载与全站配额显示。
// 音频直链由第三方外部接口提供，非本项目维护；本站只做转发与配额计数，不存储音频。
import { esc, apiJSON, setNotice, setBusy, toast, safeName, filenameFromProxy } from './common.js';
import { startFileTask, triggerNativeDownload } from './downloads.js';
import { getDownloadMode } from './settings.js';

// 输入框允许直接粘贴歌曲链接：优先取 vid= 参数，取不到就当作用户填的是纯 vid。
function extractVid(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return '';
  const param = /[?&#]vid=([^&#\s]+)/i.exec(text);
  if (param) {
    try { return decodeURIComponent(param[1]).trim(); } catch (error) { return param[1].trim(); }
  }
  const bare = /^vid=(.+)$/i.exec(text);
  if (bare) return bare[1].trim();
  return text;
}

function pad2(value) {
  const n = Number(value) || 0;
  return n < 10 ? '0' + n : String(n);
}

// 档位列表规范化：只保留带 proxyUrl 的档位，扩展名兜底 mp3。
function normalizeTiers(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i] && typeof list[i] === 'object' ? list[i] : {};
    const proxyUrl = String(item.proxyUrl || '');
    if (!proxyUrl) continue;
    const ext = String(item.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp3';
    const label = String(item.label || '') || ('档位 ' + (i + 1));
    out.push({ label: label, quality: String(item.quality || ''), ext: ext, proxyUrl: proxyUrl });
  }
  return out;
}

export function initSoda() {
  const root = document.getElementById('view-soda');
  if (!root) return { applyConfig() {}, refreshQuota() {} };

  const form = document.getElementById('soda-form');
  const input = document.getElementById('soda-input');
  const parseBtn = document.getElementById('soda-parse-btn');
  const notice = document.getElementById('soda-notice');
  const serviceNotice = document.getElementById('soda-service-notice');
  const quotaEl = document.getElementById('soda-quota');
  const quotaBtn = document.getElementById('soda-quota-refresh');
  const loading = document.getElementById('soda-loading');
  const empty = document.getElementById('soda-empty');
  const result = document.getElementById('soda-result');

  const state = {
    seq: 0,
    vid: '',
    tiers: [],
    quota: null,
    quotaAt: 0,
    quotaLoading: false,
    enabled: null,
    dailyLimit: 0,
  };

  // ---------- 配额行 ----------

  function quotaLine(quota) {
    const limit = Math.max(0, Number(quota.limit) || 0);
    const used = Math.max(0, Number(quota.used) || 0);
    const hasRemaining = quota.remaining !== undefined && quota.remaining !== null;
    const remaining = hasRemaining ? Math.max(0, Number(quota.remaining) || 0) : Math.max(0, limit - used);
    return '今日已用 <b>' + esc(used) + '</b> / <b>' + esc(limit) + '</b> 次（全站共享，北京时间 0 点重置） │ 剩余 <b>' + esc(remaining) + '</b> 次';
  }

  function renderQuota() {
    if (!quotaEl) return;
    const quota = state.quota;
    if (quota && Number(quota.limit) > 0) {
      let html = quotaLine(quota);
      if (quota.day) html += ' │ ' + esc(quota.day);
      if (quota.enabled === false) html += ' │ 当前已停用';
      quotaEl.innerHTML = html;
      return;
    }
    if (state.dailyLimit > 0) {
      quotaEl.innerHTML = '今日配额暂时读取不到 │ 每日上限 <b>' + esc(state.dailyLimit) + '</b> 次（全站共享，北京时间 0 点重置）';
      return;
    }
    quotaEl.textContent = '今日配额暂时读取不到；解析请求仍会由后端实时校验配额。';
  }

  async function refreshQuota(force) {
    if (state.quotaLoading) return;
    if (!force && state.quotaAt && Date.now() - state.quotaAt < 3000) return;
    state.quotaLoading = true;
    if (quotaBtn) setBusy(quotaBtn, true, '刷新中…');
    try {
      const data = await apiJSON('/api/soda/quota');
      state.quota = data && typeof data === 'object' ? data : null;
      state.quotaAt = Date.now();
    } catch (error) {
      // 配额读取失败只影响这一行文本，不阻塞解析：后端会在 /api/soda/url 里实时校验。
      state.quota = null;
      state.quotaAt = 0;
    } finally {
      state.quotaLoading = false;
      if (quotaBtn) setBusy(quotaBtn, false);
      renderQuota();
    }
  }

  function renderServiceNotice() {
    if (!serviceNotice) return;
    if (state.enabled === false) {
      setNotice(serviceNotice, '汽水音乐服务已在管理后台停用，解析请求会被后端拒绝（service_disabled）；需要使用时请让管理员在后台「服务设置」里开启。', '已停用');
      return;
    }
    setNotice(serviceNotice, '');
  }

  // ---------- 结果区 ----------

  function showLoading() {
    setNotice(notice, '');
    if (loading) {
      loading.hidden = false;
      const label = loading.querySelector('[data-loading-label]');
      if (label) label.textContent = '正在请求汽水音乐解析（第三方外部接口）…';
    }
    if (empty) empty.hidden = true;
    if (result) { result.hidden = true; result.innerHTML = ''; }
    root.setAttribute('aria-busy', 'true');
  }

  function showFailure(message) {
    if (loading) loading.hidden = true;
    if (result) { result.hidden = true; result.innerHTML = ''; }
    if (empty) { empty.textContent = message; empty.hidden = false; }
    root.setAttribute('aria-busy', 'false');
  }

  function showResult(html) {
    if (loading) loading.hidden = true;
    if (empty) empty.hidden = true;
    if (result) { result.innerHTML = html; result.hidden = false; }
    root.setAttribute('aria-busy', 'false');
  }

  function renderResult(vid, tiers) {
    const head = '<section class="ef-panel" aria-labelledby="soda-result-title">' +
      '<h2 id="soda-result-title"><span class="ef-pair"><span class="ef-eyebrow">Tiers</span><span>下载档位</span></span><span class="ef-field">' + esc(vid) + '</span></h2>';
    const foot = '<p class="ef-field bs-hint">下载走站内 <code>/api/proxy</code> 中转（签名链接，有时效）；直链由第三方外部接口提供，非本项目维护，不保证可用与稳定。每解析一次都会消耗一次配额。</p>' +
      '</section>';
    if (!tiers.length) {
      showResult(head + '<p class="ef-empty">外部接口没有返回可下载的档位：可能这首歌没有可用音源，或第三方接口临时不可用。可以稍后重新解析。</p>' + foot);
      return;
    }
    const rows = tiers.map(function (tier, index) {
      const facts = [];
      if (tier.quality) facts.push(tier.quality.toUpperCase());
      facts.push('.' + tier.ext);
      return '<li class="bs-vrow is-plain">' +
        '<span class="ef-field">' + pad2(index + 1) + '</span>' +
        '<div class="bs-vrow-main"><span class="bs-vrow-title">' + esc(tier.label) + '</span><span class="ef-field">' + esc(facts.join(' │ ')) + '</span></div>' +
        '<div class="bs-vrow-acts"><button class="ef-btn go small" type="button" data-soda-download="' + index + '">下载</button></div>' +
      '</li>';
    }).join('');
    showResult(head + '<ul class="bs-vlist">' + rows + '</ul>' + foot);
  }

  // ---------- 下载 ----------

  function tierFileName(tier) {
    const fromProxy = filenameFromProxy(tier.proxyUrl);
    if (fromProxy) return fromProxy;
    const parts = ['汽水音乐'];
    if (state.vid) parts.push(state.vid);
    if (tier.quality) parts.push(tier.quality);
    else if (tier.label) parts.push(tier.label);
    return safeName(parts.join('-'), 'soda', 80) + '.' + tier.ext;
  }

  function startTierDownload(tier) {
    if (!tier) return;
    const url = tier.proxyUrl;
    if (!url) {
      setNotice(notice, '这个档位没有可用的下载地址，请重新解析。', '下载');
      return;
    }
    const filename = tierFileName(tier);
    // 下载工具模式（IDM / aria2）不经过任务面板，直接交给浏览器原生下载。
    if (getDownloadMode() === 'tool') {
      triggerNativeDownload(url, filename);
      setNotice(notice, '下载工具模式下已交给浏览器原生下载：' + filename, '下载工具模式');
      toast('已发起下载：' + filename, 2600);
      return;
    }
    setNotice(notice, '');
    // 必须在点击事件里同步发起：任务队列会在用户手势栈里弹出「选择保存位置」。
    const task = startFileTask({
      title: '汽水音乐 · ' + (tier.label || tier.quality || state.vid),
      filename: filename,
      url: url,
      service: 'soda',
      workId: state.vid,
    });
    task.then(function (created) {
      if (!created) return;
      toast('已开始下载：' + filename, 2600);
    }, function (error) {
      const message = error && error.message ? error.message : String(error);
      // 任务队列失败时退回浏览器原生下载，至少让文件真的开始下载。
      triggerNativeDownload(url, filename);
      setNotice(notice, '任务队列下载失败，已改为浏览器原生下载：' + message, '下载');
    });
  }

  // ---------- 解析 ----------

  async function runParse(raw) {
    const vid = extractVid(raw);
    if (!vid) {
      setNotice(notice, '请先填入汽水音乐 vid（以 v 开头，例如 v10ad6g50000da5sbdfog65llf93093g）。', '提示');
      if (input) input.focus();
      return;
    }
    const seq = ++state.seq;
    setBusy(parseBtn, true, '解析中…');
    showLoading();
    try {
      const data = await apiJSON('/api/soda/url', { method: 'POST', body: { vid: vid } });
      if (seq !== state.seq) return;
      const payload = data && typeof data === 'object' ? data : {};
      state.vid = String(payload.vid || vid);
      state.tiers = normalizeTiers(payload.tiers);
      if (payload.quota) {
        state.quota = payload.quota;
        state.quotaAt = Date.now();
        renderQuota();
      }
      renderResult(state.vid, state.tiers);
      if (!payload.quota) refreshQuota(true);
    } catch (error) {
      if (seq !== state.seq) return;
      // 后端返回的 error.message 原样展示（配额用尽、vid 格式不对、外部接口鉴权失败等）。
      const message = error && error.message ? error.message : String(error);
      setNotice(notice, message, '解析失败');
      showFailure('解析失败：' + message);
      refreshQuota(true);
    } finally {
      if (seq === state.seq) {
        setBusy(parseBtn, false);
        if (loading) loading.hidden = true;
        root.setAttribute('aria-busy', 'false');
      }
    }
  }

  // ---------- 接线 ----------

  if (form) {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      runParse(input ? input.value : '');
    });
  }

  if (result) {
    result.addEventListener('click', function (event) {
      const target = event.target;
      const button = target && typeof target.closest === 'function' ? target.closest('[data-soda-download]') : null;
      if (!button) return;
      startTierDownload(state.tiers[Number(button.dataset.sodaDownload)]);
    });
  }

  if (quotaBtn) {
    quotaBtn.addEventListener('click', function () { refreshQuota(true); });
  }

  // 切到本页时顺手刷新配额（3 秒内不重复请求），避免长时间停留后看到旧数字。
  window.addEventListener('hashchange', function () {
    if (location.hash === '#soda' && !root.hidden) refreshQuota(false);
  });

  function applyConfig(cfg) {
    const soda = cfg && cfg.services ? cfg.services.soda : null;
    if (!soda || typeof soda !== 'object') {
      // /api/config 还没返回汽水音乐配置时按「未知」处理：不拦解析，后端仍会实时校验。
      state.enabled = null;
      state.dailyLimit = 0;
    } else {
      state.enabled = soda.enabled !== false;
      state.dailyLimit = Number(soda.dailyLimit) > 0 ? Number(soda.dailyLimit) : 0;
    }
    renderServiceNotice();
    renderQuota();
  }

  renderQuota();
  refreshQuota(true);

  return { applyConfig: applyConfig, refreshQuota: refreshQuota };
}
