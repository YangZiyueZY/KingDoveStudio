// B 站台：解析（视频 / 番剧 / 合集 / 收藏夹 / UP 投稿）、清晰度、本页播放、MP4 / DASH 下载、
// 加入打包、搜索（视频 / 番剧）、字幕与弹幕（可选）。
import {
  $, $$, esc, apiJSON, toast, safeName, fmtCount, fmtSec, fmtSize, fmtDate, fmtDateTime,
  coverHtml, bindCovers, filenameFromProxy, setNotice, setBusy,
  biliQualityLabel, biliQualityShort, scrollToEl, openLinkDialog, loadModule,
} from './common.js';
import {
  startFileTask, startTextFileTask, startZipTask, subscribeTasks,
  triggerNativeDownload, openToolModeDialog, showNativeLimitPrompt,
} from './downloads.js';
import { addPackItem } from './pack.js';
import { getDownloadMode, getToolKind, applyDownloadModeUI } from './settings.js';
import { createOperation } from './observe.js';

function abortError() {
  try {
    return new DOMException('已取消', 'AbortError');
  } catch (error) {
    const err = new Error('已取消');
    err.name = 'AbortError';
    return err;
  }
}

// 空值合并的等价实现（Chrome 80 才支持）：只跳过 null / undefined，0 与空字符串照常返回。
function firstDefined() {
  for (let i = 0; i < arguments.length; i += 1) {
    const value = arguments[i];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

// 全量等待的最小实现（Chrome 76 才支持）：逐项返回 { status, value | reason }，永不拒绝。
function allSettled(items) {
  return Promise.all(Array.from(items || []).map((item) => Promise.resolve(item).then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => ({ status: 'rejected', reason }),
  )));
}

function normalizePlay(raw) {
  const p = raw || {};
  const dash = p.dash || {};
  const normStream = (s) => ({
    id: Number(firstDefined(s.id, s.qn, 0)),
    baseUrl: s.baseUrl || s.base_url || s.url || '',
    backupUrls: (Array.isArray(s.backupUrls) ? s.backupUrls : (Array.isArray(s.backup_urls) ? s.backup_urls : [])).slice(0, 8),
    proxyUrl: s.proxyUrl || s.proxy_url || '',
    directUrl: s.directUrl || s.direct_url || '',
    bandwidth: Number(s.bandwidth || 0),
    codecs: s.codecs || '',
    width: Number(s.width || 0),
    height: Number(s.height || 0),
    frameRate: s.frameRate || s.frame_rate || '',
    mimeType: s.mimeType || s.mime_type || '',
    qualityShort: s.qualityShort || s.quality_short || '',
    size: Number(s.size || 0),
  });
  const qualities = (Array.isArray(p.qualities) ? p.qualities : []).map((q) => ({
    qn: Number(firstDefined(q.qn, q.id, 0)),
    label: q.label || q.qualityLabel || q.quality_label || biliQualityLabel(firstDefined(q.qn, q.id)),
    short: q.short || q.qualityShort || q.quality_short || biliQualityShort(firstDefined(q.qn, q.id)),
    available: q.available !== false,
    vip: Boolean(q.vip),
  }));
  return {
    qn: Number(firstDefined(p.qn, p.quality, 0)),
    qualityLabel: p.qualityLabel || p.quality_label || '',
    qualities,
    dash: {
      video: (Array.isArray(dash.video) ? dash.video : []).map(normStream),
      audio: (Array.isArray(dash.audio) ? dash.audio : []).map(normStream),
      dolby: (Array.isArray(dash.dolby) ? dash.dolby : []).map(normStream),
      flac: (Array.isArray(dash.flac) ? dash.flac : []).map(normStream),
    },
    durl: (Array.isArray(p.durl) ? p.durl : []).map((d) => ({
      order: Number(d.order || 0),
      url: d.url || '',
      proxyUrl: d.proxyUrl || d.proxy_url || '',
      directUrl: d.directUrl || d.direct_url || '',
      size: Number(d.size || 0),
      length: Number(d.length || 0),
    })),
    loggedIn: Boolean(firstDefined(p.loggedIn, p.logged_in)),
    format: p.format || '',
    // 去水印解析（TV 源）：后端只在 TV 分支下发这两个字段；Web 分支没有，缺省按普通解析处理。
    channel: p.channel === 'tv' ? 'tv' : 'web',
    userAgent: p.userAgent || p.user_agent || '',
  };
}

// ---------- 去水印解析（TV 源）辅助：与后端保持同一套判定规则 ----------

// 「直链」面板标注用，与 src/lib/proxy.ts 的 isAllowedProxyHost(host, 'bilibili') 白名单一致。
const BILI_PROXY_HOSTS = [
  'bilivideo.com', 'bilivideo.cn', 'hdslb.com', 'biliimg.com', 'akamaized.net',
  'bilibili.com', 'biliapi.net', 'biliapi.com', 'szbdyd.com', 'b23.tv',
  'mountaintoys.cn', 'acgvideo.com',
];

// 与 src/lib/bili-tv.ts 的 isProxyableTvUrl 同规则：http(s) + host 命中白名单 + 端口 ∈ {无, 80, 443}。
// TV 直链常是 http://IP:8000/... 或 host:4480，本站 /api/proxy 不认，只能交给下载工具（aria2 / IDM 手动任务）。
function isProxyableBiliUrl(url) {
  const text = String(url || '').trim();
  if (!text) return false;
  let parsed = null;
  try { parsed = new URL(text); } catch (error) { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const port = parsed.port || '';
  if (port !== '' && port !== '80' && port !== '443') return false;
  const host = parsed.hostname.toLowerCase();
  return BILI_PROXY_HOSTS.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}

function isTvPlay(play) {
  return Boolean(play && play.channel === 'tv');
}

// 一条 DASH 流的全部候选直链：baseUrl → backupUrls，去重且只留 http(s)。
function streamCandidates(stream) {
  const list = [];
  const push = (value) => {
    const text = String(value || '').trim();
    if (/^https?:\/\//i.test(text) && list.indexOf(text) < 0) list.push(text);
  };
  if (stream) {
    push(stream.baseUrl);
    (stream.backupUrls || []).forEach(push);
  }
  return list;
}

// TV 源首选候选：A 类（可代理）优先，其次按 baseUrl → backupUrls 顺序（对齐后端 pickTvDirectUrl）。
function pickTvPreferredUrl(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  for (const item of list) if (isProxyableBiliUrl(item)) return item;
  return list.length ? list[0] : '';
}

// 「转发下载 DASH」按钮文案：TV 源没有任何 A 类可代理候选时换成禁用提示。
const TV_DASH_TITLE = '通过代理转发下载 DASH 音视频轨，在浏览器内打成 ZIP';
const TV_DASH_BLOCK_TITLE = '该视频仅支持下载工具模式：TV 源直链都不在可代理白名单内（或端口不是 80/443）';
// TV 源没有任何 A 类（可代理）候选时的统一提示（前半句固定为「该视频仅支持下载工具模式」）。
// 默认 / 兼容模式下「转发下载 DASH」是 ZIP 打包（直链不可代理 → ZIP 里只剩空链接），必须禁用；
// 下载工具模式下它本身就是导出 aria2 清单的入口，保持可用，只换提示文案。
const TV_DASH_BLOCK_NOTICE = '该视频仅支持下载工具模式：去水印解析（TV 源）返回的直链均不可经本站 /api/proxy 读流（host 不在白名单或端口不是 80/443），「转发下载 DASH」的 ZIP 打包已禁用；请切换到下载工具模式导出 aria2 清单。';
// 「转发下载 MP4」标题：TV 源与普通解析的高清档一样走浏览器内重封装（下载视频轨 + 音频轨 → MP4）。
const TV_MP4_TITLE = '去水印解析（TV 源）：下载视频轨与音频轨后在浏览器内合并为 MP4（不重新编码），最高 1080P';
const WEB_MP4_TITLE = '720P 以下直接下载；1080P 及以上在浏览器内合并 DASH 为 MP4（不重新编码）';
const TV_DASH_TOOL_NOTICE = '该视频仅支持下载工具模式：去水印解析（TV 源）返回的直链均不可经本站 /api/proxy 读流（host 不在白名单或端口不是 80/443），ZIP 打包不可用；点「转发下载 DASH」导出 aria2 清单即可（已按 TV 源省略 Referer、使用 BiliTV User-Agent）。';

// 整条 play 里是否存在 A 类可代理候选（视频 / 音频流各自的 baseUrl → backupUrls）。
// 判定规则与 src/lib/bili-tv.ts 的 isProxyableTvUrl 一致；全部不命中时 ZIP 里只会出现空链接。
function tvHasProxyableCandidate(play) {
  const dash = (play && play.dash) || {};
  const groups = [dash.video, dash.audio, dash.dolby, dash.flac];
  for (let i = 0; i < groups.length; i += 1) {
    const streams = groups[i] || [];
    for (let j = 0; j < streams.length; j += 1) {
      const stream = streams[j];
      if (!stream) continue;
      if (stream.proxyUrl) return true;
      if (streamCandidates(stream).some(isProxyableBiliUrl)) return true;
    }
  }
  return false;
}

// 打包条目（dashEntries 产出）上的候选直链；老条目 / MP4 条目只有 upstreamUrl，退化成单候选。
function entryCandidates(entry) {
  if (entry && Array.isArray(entry.candidates) && entry.candidates.length) return entry.candidates;
  return streamCandidates({ baseUrl: entry && entry.upstreamUrl, backupUrls: [] });
}

function isSiteProxyUrl(url) {
  const text = String(url || '');
  return text.indexOf('/api/proxy') !== -1 || text.indexOf('/api/dl') !== -1;
}

function descBlock(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  if (value.length > 110) {
    return '<details class="bs-desc-box"><summary>简介（' + value.length + ' 字）</summary><p class="bs-desc">' + esc(value) + '</p></details>';
  }
  return '<p class="bs-desc">' + esc(value) + '</p>';
}

// 同一清晰度在 DASH 里可能有 avc1 / hvc1 / av01 多个编码：只挑一个可播放的流，优先 avc1，其次同档带宽最高。
function pickOneCodec(pool) {
  if (!pool.length) return null;
  const avc = pool.filter((s) => /avc1/i.test(s.codecs || ''));
  const candidates = avc.length ? avc : pool;
  return candidates.reduce((best, item) => (!best || item.bandwidth > best.bandwidth ? item : best), null);
}

function pickVideoStream(play, qn) {
  const list = (play && play.dash && play.dash.video) || [];
  if (!list.length) return null;
  const target = Number(qn) || 0;
  const exact = list.filter((s) => s.id === target);
  if (exact.length) return pickOneCodec(exact);
  const lower = list.filter((s) => s.id <= target);
  if (lower.length) {
    const bestId = Math.max(...lower.map((s) => s.id));
    return pickOneCodec(lower.filter((s) => s.id === bestId));
  }
  const bestId = Math.max(...list.map((s) => s.id));
  return pickOneCodec(list.filter((s) => s.id === bestId));
}

function pickAudioStream(play, allowDirect) {
  const dash = (play && play.dash) || {};
  // Web 仍要求 proxyUrl；TV 源（去水印解析）可能只有上游直链，allowDirect 时一并接受。
  const pool = [...(dash.audio || []), ...(dash.flac || []), ...(dash.dolby || [])].filter((s) => s && (s.proxyUrl || (allowDirect && s.baseUrl)));
  if (!pool.length) return null;
  return pool.reduce((best, item) => (!best || item.bandwidth > best.bandwidth ? item : best), null);
}

function pickAacAudioStream(play) {
  const list = ((play && play.dash && play.dash.audio) || []).filter((s) => s && s.proxyUrl && /mp4a|aac/i.test(s.codecs || ''));
  if (!list.length) return null;
  return list.reduce((best, item) => (!best || item.bandwidth > best.bandwidth ? item : best), null);
}

function dashEntries(play, title, qn) {
  const tv = isTvPlay(play);
  const video = pickVideoStream(play, qn);
  // Web 分支逐字保留「必须有 proxyUrl」；TV 分支允许只有上游直链（不可代理时交给下载工具）。
  if (!video || !(tv ? (video.proxyUrl || video.baseUrl) : video.proxyUrl)) return null;
  const audio = pickAudioStream(play, tv);
  const base = safeName(title, 'bilibili', 80);
  const videoShort = video.qualityShort || biliQualityShort(video.id);
  const videoName = filenameFromProxy(video.proxyUrl) || (base + '_' + videoShort + '.m4s');
  const entries = [{
    name: videoName,
    url: video.proxyUrl || '',
    directUrl: video.directUrl || '',
    upstreamUrl: video.baseUrl || '',
    candidates: streamCandidates(video),
    size: 0,
  }];
  let audioName = '';
  if (audio) {
    audioName = filenameFromProxy(audio.proxyUrl) || (base + '_audio.m4a');
    entries.push({
      name: audioName,
      url: audio.proxyUrl || '',
      directUrl: audio.directUrl || '',
      upstreamUrl: audio.baseUrl || '',
      candidates: streamCandidates(audio),
      size: 0,
    });
  }
  const quality = (play.qualities || []).find((q) => Number(q.qn) === Number(video.id));
  const qLabel = (quality && quality.label) || biliQualityLabel(video.id);
  const ffmpeg = audioName
    ? 'ffmpeg -i "' + videoName + '" -i "' + audioName + '" -c copy "' + base + '.mp4"'
    : 'ffmpeg -i "' + videoName + '" -c copy "' + base + '.mp4"';
  return {
    entries,
    quality: qLabel + (tv ? '（DASH · 去水印解析 TV 源）' : '（DASH）'),
    note: 'DASH 音视频分离流；ffmpeg 合并命令：' + ffmpeg,
    command: ffmpeg,
    kind: 'dash',
    // 源标记与 TV UA 随任务一起走：aria2 任务按源区分 Referer / UA / 镜像改写。
    channel: tv ? 'tv' : 'web',
    userAgent: (play && play.userAgent) || '',
  };
}

function mp4Entries(play, title) {
  const durl = (play.durl || []).filter((d) => d.proxyUrl);
  if (!durl.length) return null;
  const base = safeName(title, 'bilibili', 80);
  const quality = play.qualityLabel || biliQualityLabel(play.qn);
  const qTag = String(quality || 'mp4').replace(/\s+/g, '');
  const entries = durl.map((d, index) => ({
    name: filenameFromProxy(d.proxyUrl) || (base + '_' + qTag + (durl.length > 1 ? '_part' + (index + 1) : '') + '.mp4'),
    url: d.proxyUrl,
    directUrl: d.directUrl || '',
    upstreamUrl: d.url || '',
    size: d.size || 0,
  }));
  return {
    entries,
    quality,
    note: durl.length > 1 ? 'B 站返回 ' + durl.length + ' 个 MP4 分段（durl），按顺序保存。' : '单文件 MP4（durl）',
    kind: 'mp4',
    channel: isTvPlay(play) ? 'tv' : 'web',
    userAgent: (play && play.userAgent) || '',
  };
}

// 把一个视频条目组装成打包清单条目：媒体文件放进独立目录，并在该目录内附 说明.txt（ffmpeg 命令相对本目录）。
function buildVideoPack(built, title, sourceUrl) {
  const folder = safeName(title, 'bilibili', 70);
  const names = built.entries.map((entry) => entry.name);
  const folderNote = [
    '标题：' + title,
    '来源：' + (sourceUrl || ''),
    '清晰度：' + built.quality,
    '本目录文件：' + names.join('、'),
    built.note,
    built.command ? '请在本目录内执行上面的 ffmpeg 命令（命令中的文件名相对本目录）。' : '',
    '添加时间：' + fmtDateTime(new Date()),
  ].filter(Boolean).join('\n');
  const entries = built.entries.map((entry) => Object.assign({}, entry, { name: folder + '/' + entry.name }));
  entries.push({ name: folder + '/说明.txt', text: folderNote });
  const rootNote = [
    '来源：' + (sourceUrl || ''),
    '清晰度：' + built.quality,
    '目录：' + folder + '/（该目录内有 说明.txt）',
    built.command ? '合并方式：进入 ' + folder + '/ 后执行 ' + built.command : built.note,
    '添加时间：' + fmtDateTime(new Date()),
  ].join('\n');
  return { entries, note: rootNote };
}

function highestAvailableQn(play) {
  const list = (play && play.qualities) || [];
  const available = list.filter((q) => q.available !== false && q.qn);
  if (available.length) return Math.max(...available.map((q) => Number(q.qn)));
  const video = (play && play.dash && play.dash.video) || [];
  if (video.length) return Math.max(...video.map((s) => Number(s.id)));
  return 0;
}

export function initBilibili() {
  const root = document.getElementById('view-bilibili');
  if (!root) return { applyConfig() {} };

  const form = document.getElementById('bi-form');
  const parsePanel = document.getElementById('bi-parse-panel');
  const input = document.getElementById('bi-input');
  const parseBtn = document.getElementById('bi-parse-btn');
  const notice = document.getElementById('bi-notice');
  const defaultQnEl = document.getElementById('bi-default-qn');
  const loading = document.getElementById('bi-loading');
  const empty = document.getElementById('bi-empty');
  const result = document.getElementById('bi-result');
  const qualityNote = document.getElementById('bi-quality-note');
  const playerPanel = document.getElementById('bi-player-panel');
  const video = document.getElementById('bi-video');
  const playerEmpty = document.getElementById('bi-player-empty');
  const playerMode = document.getElementById('bi-player-mode');
  const playerLink = document.getElementById('bi-player-link');
  const extraPanel = document.getElementById('bi-extra-panel');
  const extraSub = document.getElementById('bi-extra-sub');
  const subNotice = document.getElementById('bi-sub-notice');
  const subList = document.getElementById('bi-sub-list');
  const dmNotice = document.getElementById('bi-dm-notice');
  const dmList = document.getElementById('bi-dm-list');
  const searchForm = document.getElementById('bi-search-form');
  const searchInput = document.getElementById('bi-search-input');
  const searchBtn = document.getElementById('bi-search-btn');
  const orderSelect = document.getElementById('bi-order');
  const searchNotice = document.getElementById('bi-search-notice');
  const searchPanel = document.getElementById('bi-search-panel');
  const searchSummary = document.getElementById('bi-search-summary');
  const searchList = document.getElementById('bi-search-list');
  const searchEmpty = document.getElementById('bi-search-empty');
  const searchMore = document.getElementById('bi-search-more');

  const state = {
    kind: '',
    detail: null,
    fileTitle: '',
    bvid: '',
    aid: 0,
    cid: 0,
    epId: 0,
    page: 1,
    qn: 80,
    qnTouched: false,
    // 解析源：'web' 普通解析（默认）；'tv' 去水印解析（TV 源，仅非番剧、显式点按钮切换）。
    channel: 'web',
    // 后端 /api/config 的 services.bilibili.unwatermark：false 时隐藏「去水印解析」入口。
    unwatermark: true,
    play: null,
    playQn: 0,
    // 最近一次 playinfo 是否失败（失败后点「重试」chip 必须重新请求，不能走本地切档）。
    playError: false,
    // TV 源没有任何 A 类可代理候选：已提示「该视频仅支持下载工具模式」（并禁用 ZIP 打包）。
    tvNoProxyable: false,
    playSeq: 0,
    parseSeq: 0,
    searchSeq: 0,
    collection: null,
    selected: new Set(),
    search: null,
    subtitles: null,
    danmakuXml: '',
  };

  function showLoading(label) {
    loading.hidden = false;
    const labelEl = loading.querySelector('[data-loading-label]');
    if (labelEl) labelEl.textContent = label;
    empty.hidden = true;
    result.hidden = true;
    result.innerHTML = '';
    root.setAttribute('aria-busy', 'true');
  }

  // 结果落在视口下方时（窄屏）滚到结果顶部；桌面结果本身可见，不滚动。
  function revealBlock(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    if (rect.top > vh - 200) scrollToEl(el, 'start');
  }

  function showFailure(message) {
    loading.hidden = true;
    result.hidden = true;
    result.innerHTML = '';
    empty.textContent = message;
    empty.hidden = false;
    root.setAttribute('aria-busy', 'false');
  }

  function resetPlayer() {
    try { video.pause(); } catch (error) { /* 忽略 */ }
    video.removeAttribute('src');
    try { video.load(); } catch (error) { /* 忽略 */ }
    video.hidden = true;
    playerPanel.hidden = true;
    playerEmpty.hidden = false;
    playerMode.textContent = '未开始';
  }

  function resetExtras() {
    state.subtitles = null;
    state.danmakuXml = '';
    subList.innerHTML = '';
    dmList.innerHTML = '';
    setNotice(subNotice, '');
    setNotice(dmNotice, '');
    extraPanel.hidden = true;
    if (extraSub) extraSub.textContent = '可选';
  }

  function fetchPlayinfoRaw({ bvid, cid, qn, epId, kind, title, format, channel }, signal) {
    const params = new URLSearchParams();
    // TV 源（去水印解析）：只有显式切到 tv 才带 channel=aid 等参数，Web 请求逐字保持原样。
    // channel 显式传入时优先（合集打包等没有当前条目 aid 的场景必须固定走 web）。
    const tv = (channel || state.channel) === 'tv' && kind !== 'bangumi';
    params.set('kind', kind === 'bangumi' ? 'bangumi' : 'video');
    if (bvid) params.set('bvid', bvid);
    if (cid) params.set('cid', String(cid));
    if (epId && kind === 'bangumi') params.set('ep_id', String(epId));
    // TV 端最高只给到 80（1080P）：请求档位夹到 ≤80。
    params.set('qn', String(tv ? Math.min(Number(qn) || 80, 80) : (qn || 80)));
    params.set('format', format || 'dash');
    if (title) params.set('title', title);
    if (tv) {
      params.set('channel', 'tv');
      if (state.aid) params.set('aid', String(state.aid));
    }
    return apiJSON('/api/bilibili/playinfo?' + params.toString(), { signal });
  }

  function qualitySectionHtml() {
    const tv = state.channel === 'tv';
    const showUnwatermark = state.unwatermark !== false && state.kind !== 'bangumi';
    const channelRow = (showUnwatermark || tv)
      ? '<p class="ef-actions bs-channel-row">' +
          (showUnwatermark
            ? '<button class="ef-btn small" type="button" data-bi-channel="' + (tv ? 'web' : 'tv') + '"' +
              ' title="' + (tv ? '切回普通解析（Web 源）' : '改用 TV 端接口解析，画质更高且无 VVIP 水印；不支持番剧、只能 DASH 下载') + '">' +
              (tv ? '恢复普通解析' : '去水印解析') + '</button>'
            : '') +
          '<span class="ef-field" id="bi-channel-now">当前来源：' + (tv ? '去水印解析（TV 源）' : '普通解析（Web 源）') + '</span>' +
        '</p>'
      : '';
    return '<div class="bs-section"><h3 class="bs-subhead"><span class="ef-pair"><span class="ef-eyebrow">Quality</span><span>清晰度</span></span><span class="ef-field" id="bi-quality-now">读取中…</span></h3>' +
      '<div class="bs-quality-grid" id="bi-quality-grid" role="group" aria-label="选择清晰度"><button class="ef-chip bs-qchip" type="button" disabled><span class="bs-qchip-short">读取中</span></button></div>' +
      '<p class="ef-field bs-hint">清晰度档位与是否可用取决于视频本身与当前可用权限；选择后用于本页播放、下载与加入打包。</p>' +
      channelRow +
    '</div>';
  }

  function setupDetailState(detail) {
    if (detail.kind === 'bangumi') {
      const episodes = Array.isArray(detail.episodes) ? detail.episodes : [];
      const ep = detail.episode || episodes[0] || {};
      state.bvid = detail.bvid || ep.bvid || '';
      state.aid = Number(detail.aid || ep.aid || 0);
      state.cid = Number(detail.cid || ep.cid || 0);
      state.epId = Number(detail.ep_id || ep.ep_id || 0);
      state.page = 1;
      const epTitle = ep.title || '';
      const longTitle = ep.long_title || '';
      state.fileTitle = (detail.title || '番剧') + (epTitle ? ' · ' + epTitle : '') + (longTitle ? ' ' + longTitle : '');
    } else {
      const pages = Array.isArray(detail.pages) ? detail.pages : [];
      const pageNo = Number(detail.page) || 1;
      const cur = pages.find((p) => Number(p.page) === pageNo) || pages[0] || {};
      state.bvid = detail.bvid || '';
      state.aid = Number(detail.aid || 0);
      state.cid = Number(detail.cid || cur.cid || 0);
      state.epId = 0;
      state.page = Number(cur.page || pageNo);
      state.fileTitle = detail.title || detail.bvid || '视频';
    }
  }

  function partsHtml(pages) {
    return '<div class="bs-section"><h3 class="bs-subhead"><span class="ef-pair"><span class="ef-eyebrow">Parts</span><span>分 P</span></span><span class="ef-field">共 ' + pages.length + ' P</span></h3>' +
      '<ul class="bs-part-list">' + pages.map((p) =>
        '<li><button class="bs-part" type="button" data-bi-page="' + esc(p.page) + '" aria-current="' + (Number(p.page) === Number(state.page) ? 'true' : 'false') + '">' +
          '<span class="ef-field">P' + esc(p.page) + '</span>' +
          '<span class="bs-part-name">' + esc(p.part || ('P' + p.page)) + '</span>' +
          '<span class="ef-field">' + esc(fmtSec(p.duration)) + '</span>' +
        '</button></li>').join('') +
      '</ul></div>';
  }

  function episodesHtml(episodes) {
    const groups = [];
    episodes.forEach((ep) => {
      const label = typeof ep.section === 'string' ? ep.section : '';
      const last = groups[groups.length - 1];
      if (last && last.label === label) last.items.push(ep);
      else groups.push({ label, items: [ep] });
    });
    const listHtml = (items) => '<ul class="bs-part-list">' + items.map((ep) =>
      '<li><button class="bs-part bs-ep" type="button" data-bi-ep="' + esc(ep.ep_id) + '" aria-current="' + (Number(ep.ep_id) === Number(state.epId) ? 'true' : 'false') + '">' +
        '<span class="ef-field">' + esc(ep.title || '剧集') + '</span>' +
        '<span class="bs-part-name">' + esc(ep.long_title || ep.title || '') + (ep.badge ? ' <span class="ef-state">' + esc(ep.badge) + '</span>' : '') + '</span>' +
        '<span class="ef-field">' + esc(fmtSec(ep.duration)) + '</span>' +
      '</button></li>').join('') + '</ul>';
    return '<div class="bs-section"><h3 class="bs-subhead"><span class="ef-pair"><span class="ef-eyebrow">Episodes</span><span>剧集</span></span><span class="ef-field">共 ' + episodes.length + ' 集</span></h3>' +
      groups.map((group) => (group.label ? '<p class="ef-field bs-ep-group">' + esc(group.label) + '</p>' : '') + listHtml(group.items)).join('') +
    '</div>';
  }

  function productActionsHtml(detail) {
    const ownerMid = detail.owner && detail.owner.mid;
    const tv = state.channel === 'tv';
    return '<p class="ef-actions">' +
      '<button class="ef-btn go" type="button" data-bi-action="play"' + (tv ? ' disabled title="去水印解析（TV 源）不提供页内播放，请改用「转发下载 DASH」或下载工具模式"' : '') + '>本页播放</button>' +
      '<button class="ef-btn" type="button" data-bi-action="mp4" title="' + (tv ? TV_MP4_TITLE : WEB_MP4_TITLE) + '">转发下载 MP4</button>' +
      '<button class="ef-btn" type="button" data-bi-action="dash" title="' + TV_DASH_TITLE + '">转发下载 DASH</button>' +
      '<button class="ef-btn" type="button" data-bi-action="pack">加入打包</button>' +
      '<button class="ef-btn small" type="button" data-bi-action="direct" title="查看 MP4 / DASH 上游直链，可复制或直接打开">直链</button>' +
      (ownerMid ? '<button class="ef-btn small" type="button" data-bi-action="space" data-mid="' + esc(ownerMid) + '">UP 投稿</button>' : '') +
      (detail.url ? '<a class="ef-btn small" href="' + esc(detail.url) + '" target="_blank" rel="noopener noreferrer">B 站原页</a>' : '') +
    '</p>' +
    (tv
      ? '<p class="ef-field bs-hint">当前为「去水印解析（TV 源）」：只返回 DASH 音视频分离流，页内播放与 MP4 已停用。请用「转发下载 DASH」（可代理的候选经本站 /api/proxy 读流并打 ZIP）或切到下载工具模式导出 aria2 清单（已按 TV 源省略 Referer、使用 BiliTV User-Agent）。</p>'
      : '<p class="ef-field bs-hint">B 站单文件 MP4 最高 720P；选中 1080P 及以上时，默认模式会在浏览器内把 DASH 音视频轨合并为 MP4（不重新编码）。浏览器兼容模式仅支持单文件/单分段 MP4 原生下载，不支持 DASH 合并与 ZIP 打包；下载工具模式可导出音视频流清单（附 Referer 与 ffmpeg 合并命令）。</p>');
  }

  function renderDetailView(detail) {
    // 详情视图整块重绘：按钮回到默认态，TV 源守卫的提示标记随之作废。
    state.tvNoProxyable = false;
    if (detail.kind === 'bangumi') {
      const episodes = Array.isArray(detail.episodes) ? detail.episodes : [];
      const stat = detail.stat || {};
      const facts = [];
      if (detail.rating) facts.push('评分 ' + detail.rating);
      facts.push('集数 ' + (detail.ep_count || episodes.length));
      facts.push('播放 ' + fmtCount(stat.views));
      facts.push('追番 ' + fmtCount(stat.favorites));
      facts.push('弹幕 ' + fmtCount(stat.danmakus));
      if (detail.season_type_name) facts.push(detail.season_type_name);
      const html = '<section class="ef-panel bs-detail" aria-labelledby="bi-detail-title">' +
        '<h2 id="bi-detail-title"><span class="ef-pair"><span class="ef-eyebrow">Bangumi</span><span>番剧</span></span><span class="ef-field" id="bi-detail-field">EP ' + esc(state.epId) + '</span></h2>' +
        '<div class="bs-detail-head">' +
          coverHtml(detail.cover, 'bs-cover-lg') +
          '<div class="bs-detail-info">' +
            '<h3 class="bs-detail-title">' + esc(detail.title || '未命名番剧') + '</h3>' +
            '<ul class="ef-facts ef-field">' + facts.map((fact) => '<li>' + esc(fact) + '</li>').join('') + '</ul>' +
            descBlock(detail.evaluate) +
            productActionsHtml(detail) +
          '</div>' +
        '</div>' +
        (episodes.length ? episodesHtml(episodes) : '') +
        qualitySectionHtml() +
      '</section>';
      result.innerHTML = html;
    } else {
      const stat = detail.stat || {};
      const owner = detail.owner || {};
      const pages = Array.isArray(detail.pages) ? detail.pages : [];
      const facts = [];
      facts.push('UP ' + (owner.name || '未知'));
      facts.push('播放 ' + fmtCount(stat.view));
      facts.push('弹幕 ' + fmtCount(stat.danmaku));
      facts.push('点赞 ' + fmtCount(stat.like));
      facts.push('时长 ' + fmtSec(detail.duration));
      if (detail.pubdate) facts.push('发布 ' + fmtDate(detail.pubdate));
      const html = '<section class="ef-panel bs-detail" aria-labelledby="bi-detail-title">' +
        '<h2 id="bi-detail-title"><span class="ef-pair"><span class="ef-eyebrow">Video</span><span>视频</span></span><span class="ef-field">' + esc(detail.bvid || '') + '</span></h2>' +
        '<div class="bs-detail-head">' +
          coverHtml(detail.cover, 'bs-cover-lg') +
          '<div class="bs-detail-info">' +
            '<h3 class="bs-detail-title">' + esc(detail.title || '未命名视频') + '</h3>' +
            '<ul class="ef-facts ef-field">' + facts.map((fact) => '<li>' + esc(fact) + '</li>').join('') + '</ul>' +
            descBlock(detail.desc) +
            productActionsHtml(detail) +
          '</div>' +
        '</div>' +
        (pages.length > 1 ? partsHtml(pages) : '') +
        qualitySectionHtml() +
      '</section>';
      result.innerHTML = html;
    }
    result.hidden = false;
    empty.hidden = true;
    bindCovers(result);
    applyDownloadModeUI();
  }

  function renderQualityError() {
    state.playError = true;
    const grid = document.getElementById('bi-quality-grid');
    const now = document.getElementById('bi-quality-now');
    if (grid) {
      grid.innerHTML = '<button class="ef-chip bs-qchip" type="button" data-bi-qn="' + esc(state.qn) + '" aria-pressed="true"><span class="bs-qchip-short">重试</span><span class="bs-qchip-sub">获取播放地址</span></button>';
    }
    if (now) now.textContent = '获取失败';
  }

  function renderQuality(play) {
    state.playError = false;
    const grid = document.getElementById('bi-quality-grid');
    const now = document.getElementById('bi-quality-now');
    if (!grid) { applyTvDashGuard(play); return; }
    let list = play.qualities || [];
    if (!list.length) {
      const fallbackQn = play.qn || state.qn;
      list = [{ qn: fallbackQn, label: play.qualityLabel || biliQualityLabel(fallbackQn), short: biliQualityShort(fallbackQn), available: true, vip: false }];
    }
    grid.innerHTML = list.map((q) => {
      const selected = Number(q.qn) === Number(state.qn);
      const short = q.short || biliQualityShort(q.qn);
      const label = q.label || biliQualityLabel(q.qn);
      return '<button class="ef-chip bs-qchip" type="button" data-bi-qn="' + esc(q.qn) + '" aria-pressed="' + (selected ? 'true' : 'false') + '"' + (q.available ? '' : ' disabled title="当前不可用"') + '>' +
        '<span class="bs-qchip-short">' + esc(short) + '</span><span class="bs-qchip-sub">' + esc(label) + (q.vip ? ' · VIP' : '') + '</span>' +
      '</button>';
    }).join('');
    const actual = list.find((q) => Number(q.qn) === Number(play.qn));
    if (now) {
      now.textContent = '返回 ' + (play.qualityLabel || (actual && actual.label) || biliQualityLabel(play.qn)) +
        (isTvPlay(play) ? ' · 来源：去水印解析（TV 源）' : '');
    }
    applyTvDashGuard(play);
  }

  function setChipPressed(qn) {
    $$('#bi-quality-grid [data-bi-qn]').forEach((chip) => {
      chip.setAttribute('aria-pressed', String(Number(chip.dataset.biQn) === Number(qn)));
    });
  }

  function setQualityBusy(busy) {
    const grid = document.getElementById('bi-quality-grid');
    if (grid) grid.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  // 去水印解析（TV 源）守卫：整条 play 没有任何 A 类可代理候选时，「转发下载 DASH」的 ZIP 里
  // 只会出现空链接 —— 提示「该视频仅支持下载工具模式」并禁用 ZIP 打包。
  // 下载工具模式下这个按钮就是导出 aria2 清单的入口（TV 源唯一可用路径），不能禁用，只换提示。
  function applyTvDashGuard(play) {
    const dashBtn = $('[data-bi-action="dash"]', result);
    if (!dashBtn) return;
    const mp4Btn = $('[data-bi-action="mp4"]', result);
    const tvNoProxy = isTvPlay(play) && !tvHasProxyableCandidate(play);
    const wasNoProxy = state.tvNoProxyable === true;
    const toolMode = getDownloadMode() === 'tool';
    const blocked = tvNoProxy && !toolMode;
    state.tvNoProxyable = tvNoProxy;
    dashBtn.disabled = blocked;
    dashBtn.title = tvNoProxy ? TV_DASH_BLOCK_TITLE : TV_DASH_TITLE;
    if (mp4Btn) {
      mp4Btn.disabled = blocked;
      mp4Btn.title = blocked ? TV_DASH_BLOCK_TITLE : (isTvPlay(play) ? TV_MP4_TITLE : WEB_MP4_TITLE);
    }
    if (tvNoProxy) setNotice(qualityNote, blocked ? TV_DASH_BLOCK_NOTICE : TV_DASH_TOOL_NOTICE, '去水印解析');
    else if (wasNoProxy) setNotice(qualityNote, '', '');
  }

  // 清晰度本地切换：首次解析 / 重试 / 换格式 / 切 channel 取到的那份 play 已带回全部档位
  // （每条 dash.video 流自带 proxyUrl），点 chip 只改 state.qn 并本地重选流，不再请求
  // /api/bilibili/playinfo。拿不到可用 play（未解析 / 上次失败 / channel 不符 / 没有该档位流）
  // 时返回 false，由调用方回落到请求。
  function switchQualityLocally(qn) {
    const play = state.play;
    if (!play || state.playError) return false;
    if (play.channel !== state.channel) return false;
    const video = pickVideoStream(play, qn);
    if (!video) return false;
    state.playQn = qn;
    const actualId = Number(video.id);
    const actual = (play.qualities || []).find((q) => Number(q.qn) === actualId);
    const now = document.getElementById('bi-quality-now');
    if (now) {
      now.textContent = '所选 ' + ((actual && actual.label) || biliQualityLabel(actualId)) +
        (isTvPlay(play) ? ' · 来源：去水印解析（TV 源）' : '');
    }
    // TV 源「仅支持下载工具模式」提示要保留；其余临时提示（上次失败原因等）随档位切换清掉（与旧行为一致）。
    if (!state.tvNoProxyable) setNotice(qualityNote, '');
    return true;
  }

  // 点清晰度 chip：本地能切就本地切，否则（首次解析 / 重试 / 换格式 / 切 channel）才请求 playinfo。
  function selectQuality(qn) {
    state.qn = qn;
    state.qnTouched = true;
    if (defaultQnEl) defaultQnEl.textContent = '所选 ' + biliQualityLabel(qn);
    setChipPressed(qn);
    if (switchQualityLocally(qn)) return;
    loadPlayinfo({ format: 'dash' });
  }

  async function loadPlayinfo({ format = 'dash', qn = state.qn } = {}) {
    if (!state.cid) {
      setNotice(qualityNote, '当前条目没有可用的 cid，无法获取播放地址。', '清晰度');
      renderQualityError();
      return null;
    }
    const mySeq = ++state.playSeq;
    setNotice(qualityNote, '');
    setQualityBusy(true);
    try {
      const raw = await fetchPlayinfoRaw({ bvid: state.bvid, cid: state.cid, qn, epId: state.epId, kind: state.kind === 'bangumi' ? 'bangumi' : 'video', title: state.fileTitle, format }, null);
      if (mySeq !== state.playSeq) return null;
      const play = normalizePlay(raw);
      if (format === 'dash') {
        state.play = play;
        state.playQn = qn;
        renderQuality(play);
      }
      return play;
    } catch (error) {
      if (mySeq !== state.playSeq) return null;
      setNotice(qualityNote, '获取播放地址失败：' + (error && error.message ? error.message : String(error)), '清晰度');
      renderQualityError();
      return null;
    } finally {
      if (mySeq === state.playSeq) setQualityBusy(false);
    }
  }

  // 「去水印解析」入口：显式切换解析源（TV / Web）→ 重置播放态 → 重新取 DASH。
  function setChannel(next) {
    const target = next === 'tv' ? 'tv' : 'web';
    if (target === state.channel) return;
    if (target === 'tv') {
      if (state.kind === 'bangumi') {
        setNotice(qualityNote, '去水印解析暂不支持番剧，请继续使用普通解析。', '去水印解析');
        return;
      }
      if (!state.aid) {
        setNotice(qualityNote, '当前条目缺少 aid，无法使用去水印解析，请继续使用普通解析。', '去水印解析');
        return;
      }
      // TV 端最高只给到 80（1080P），档位一起夹住，避免清晰度按钮选不中。
      if (Number(state.qn) > 80) {
        state.qn = 80;
        if (defaultQnEl) defaultQnEl.textContent = (state.qnTouched ? '所选 ' : '默认 ') + biliQualityLabel(state.qn);
      }
    }
    state.channel = target;
    state.play = null;
    state.playQn = 0;
    ++state.playSeq;
    resetPlayer();
    resetExtras();
    setNotice(qualityNote, '');
    if (state.detail) renderDetailView(state.detail);
    loadPlayinfo({ format: 'dash' });
  }

  // 「去水印解析」入口显隐：后端 unwatermark 关闭时移除入口（已切到 TV 源时保留「恢复普通解析」以便退出）。
  function syncChannelEntry() {
    if (!result) return;
    $$('.bs-channel-row', result).forEach((row) => {
      const btn = row.querySelector('[data-bi-channel]');
      if (!btn) return;
      if (state.unwatermark === false && btn.dataset.biChannel !== 'web') btn.remove();
      else if (state.channel !== 'tv') row.hidden = state.unwatermark === false;
    });
  }

  function updateCollectionUi() {
    const countEl = document.getElementById('bi-selected-count');
    if (!countEl || !state.collection) return;
    const total = state.collection.items.length;
    countEl.textContent = '已选 ' + state.selected.size + ' / ' + total + ' 个';
    const zipBtn = $('[data-bi-bulk="zip"]', result);
    if (zipBtn) { zipBtn.disabled = state.selected.size === 0; zipBtn.title = getDownloadMode() === 'native' ? '兼容模式：打包为 ZIP 后弹出浏览器保存（大批量注意内存占用）' : ''; }
    const allBtn = $('[data-bi-bulk="select-all"]', result);
    if (allBtn) allBtn.textContent = total > 0 && state.selected.size === total ? '取消全选' : '全选';
  }

  function renderCollectionView() {
    const coll = state.collection;
    if (!coll) return;
    const label = coll.kind === 'season' ? '合集' : (coll.kind === 'series' ? '系列' : (coll.kind === 'fav' ? '收藏夹' : (coll.kind === 'space' ? 'UP 投稿' : '合集')));
    const en = coll.kind === 'fav' ? 'Favorites' : (coll.kind === 'space' ? 'Uploads' : (coll.kind === 'series' ? 'Series' : 'Collection'));
    const facts = ['共 ' + fmtCount(coll.total) + ' 个视频', '已载入 ' + coll.items.length + ' 个', '第 ' + coll.page + ' 页'];
    if (coll.meta && coll.meta.mid) facts.push('UP ' + coll.meta.mid);
    const more = coll.items.length < coll.total && ['season', 'fav', 'space'].includes(coll.kind);
    const idValue = (coll.meta && (coll.meta.season_id || coll.meta.media_id || coll.meta.series_id || coll.meta.mid)) || '';
    const rows = coll.items.map((item) => {
      const bvid = item.bvid || '';
      const checked = state.selected.has(bvid);
      const author = item.author || (item.upper && item.upper.name) || '';
      const bits = [];
      if (author) bits.push(author);
      if (item.duration) bits.push(fmtSec(item.duration));
      if (item.play) bits.push('播放 ' + fmtCount(item.play));
      if (item.pubdate) bits.push(fmtDate(item.pubdate));
      return '<li class="bs-vrow" data-bvid="' + esc(bvid) + '">' +
        '<label class="bs-check-wrap"><input class="bs-check" type="checkbox" data-bi-check="' + esc(bvid) + '"' + (checked ? ' checked' : '') + ' aria-label="选择 ' + esc(item.title || bvid) + '" /></label>' +
        coverHtml(item.cover, 'bs-cover-thumb') +
        '<div class="bs-vrow-main"><span class="bs-vrow-title">' + esc(item.title || bvid) + '</span><span class="ef-field">' + esc(bits.join(' / ')) + '</span></div>' +
        '<div class="bs-vrow-acts"><button class="ef-btn small" type="button" data-bi-open="' + esc(bvid) + '">查看</button></div>' +
      '</li>';
    }).join('');
    const html = '<section class="ef-panel bs-coll" aria-labelledby="bi-coll-title">' +
      '<h2 id="bi-coll-title"><span class="ef-pair"><span class="ef-eyebrow">' + en + '</span><span>' + label + '</span></span><span class="ef-field">' + (idValue ? 'ID ' + esc(idValue) : esc(coll.kind)) + '</span></h2>' +
      '<div class="bs-coll-head">' +
        coverHtml(coll.cover, 'bs-cover-lg') +
        '<div class="bs-coll-info">' +
          '<h3 class="bs-coll-name">' + esc(coll.title) + '</h3>' +
          '<ul class="ef-facts ef-field">' + facts.map((fact) => '<li>' + esc(fact) + '</li>').join('') + '</ul>' +
          descBlock(coll.description) +
          '<p class="ef-actions">' +
            '<button class="ef-btn go" type="button" data-bi-bulk="zip" disabled>ZIP 打包选中</button>' +
            '<button class="ef-btn small" type="button" data-bi-bulk="select-all">全选</button>' +
            '<span class="ef-field bs-selected" id="bi-selected-count" role="status">已选 ' + state.selected.size + ' / ' + coll.items.length + ' 个</span>' +
          '</p>' +
        '</div>' +
      '</div>' +
      (coll.items.length ? '<ul class="bs-vlist">' + rows + '</ul>' : '<p class="ef-empty">这个' + label + '里没有可显示的视频。</p>') +
      (more ? '<p class="ef-actions bs-more-row"><button class="ef-btn small" type="button" data-bi-more="1">加载下一页（已载入 ' + coll.items.length + ' / ' + coll.total + '）</button></p>' : '') +
    '</section>';
    result.innerHTML = html;
    result.hidden = false;
    empty.hidden = true;
    bindCovers(result);
    updateCollectionUi();
    applyDownloadModeUI();
  }

  function renderCollection(detail) {
    const items = Array.isArray(detail.items) ? detail.items.slice() : [];
    const kind = detail.kind || 'season';
    state.collection = {
      kind,
      title: detail.title || (kind === 'fav' ? '收藏夹' : (kind === 'space' ? 'UP 主投稿' : '合集')),
      cover: detail.cover || '',
      description: detail.description || '',
      total: Number(detail.total || items.length),
      page: Number(detail.page || 1),
      items,
      meta: { season_id: detail.season_id, mid: detail.mid, media_id: detail.media_id, series_id: detail.series_id },
      url: detail.url || '',
    };
    state.selected = new Set();
    renderCollectionView();
  }

  async function selectPage(pageNo) {
    const detail = state.detail;
    if (!detail || detail.kind !== 'video') return;
    const page = (detail.pages || []).find((p) => Number(p.page) === Number(pageNo));
    if (!page) return;
    state.page = Number(page.page);
    state.cid = Number(page.cid || 0);
    state.fileTitle = (detail.title || state.bvid) + (detail.pages.length > 1 ? ' · P' + page.page + ' ' + (page.part || '') : '');
    state.play = null;
    state.playQn = 0;
    $$('.bs-part[data-bi-page]', result).forEach((el) => el.setAttribute('aria-current', String(Number(el.dataset.biPage) === state.page)));
    resetPlayer();
    resetExtras();
    const grid = document.getElementById('bi-quality-grid');
    if (grid) grid.innerHTML = '<button class="ef-chip bs-qchip" type="button" disabled><span class="bs-qchip-short">读取中</span></button>';
    await loadPlayinfo({ format: 'dash' });
  }

  async function selectEpisode(epId) {
    const detail = state.detail;
    if (!detail || detail.kind !== 'bangumi') return;
    const ep = (detail.episodes || []).find((e) => Number(e.ep_id) === Number(epId));
    if (!ep) return;
    state.epId = Number(ep.ep_id);
    state.bvid = ep.bvid || detail.bvid || '';
    state.aid = Number(ep.aid || detail.aid || 0);
    state.cid = Number(ep.cid || 0);
    state.fileTitle = (detail.title || '番剧') + (ep.title ? ' · ' + ep.title : '') + (ep.long_title ? ' ' + ep.long_title : '');
    state.play = null;
    state.playQn = 0;
    $$('.bs-ep[data-bi-ep]', result).forEach((el) => el.setAttribute('aria-current', String(Number(el.dataset.biEp) === state.epId)));
    const field = document.getElementById('bi-detail-field');
    if (field) field.textContent = 'EP ' + state.epId;
    resetPlayer();
    resetExtras();
    const grid = document.getElementById('bi-quality-grid');
    if (grid) grid.innerHTML = '<button class="ef-chip bs-qchip" type="button" disabled><span class="bs-qchip-short">读取中</span></button>';
    await loadPlayinfo({ format: 'dash' });
  }

  async function loadUpSpace(mid, button) {
    if (!mid) return;
    if (button) setBusy(button, true, '加载中…');
    setNotice(qualityNote, '');
    try {
      const params = new URLSearchParams({ kind: 'space', mid: String(mid), page: '1' });
      const data = await apiJSON('/api/bilibili/collections?' + params.toString());
      resetPlayer();
      resetExtras();
      state.detail = data;
      state.kind = 'space';
      // 合集视图没有「当前 aid」，去水印解析入口不适用于这里，切回普通解析。
      state.channel = 'web';
      state.play = null;
      state.playQn = 0;
      renderCollection(data);
      revealBlock(result);
    } catch (error) {
      setNotice(qualityNote, '加载 UP 主投稿失败：' + (error && error.message ? error.message : String(error)), '加载失败');
    } finally {
      if (button) setBusy(button, false);
    }
  }

  function openSource(source) {
    if (!source) return;
    input.value = source;
    runParse(source);
    scrollToEl(parsePanel, 'start');
  }

  async function runParse(source) {
    const value = String(source || '').trim();
    if (!value) {
      setNotice(notice, '请输入 B 站链接、BV 号或 av 号。', '提示');
      input.focus();
      return;
    }
    const seq = ++state.parseSeq;
    ++state.playSeq;
    setNotice(notice, '');
    setNotice(qualityNote, '');
    setBusy(parseBtn, true, '解析中…');
    showLoading('正在解析 B 站链接…');
    try {
      // 合集 / 系列 / UP 主投稿也可以直接走 collections 接口（不依赖 resolve 是否识别这些链接）。
      const seriesMatch = /space\.bilibili\.com\/(\d+)\/lists\/(\d+)/i.exec(value);
      const spaceMatch = seriesMatch ? null : (/space\.bilibili\.com\/(\d+)\/video(?:[/?#]|$)/i.exec(value) || /space\.bilibili\.com\/(\d+)\/?(?:[?#]|$)/i.exec(value));
      let detail;
      if (seriesMatch) {
        const params = new URLSearchParams({ kind: 'series', mid: seriesMatch[1], series_id: seriesMatch[2] });
        detail = await apiJSON('/api/bilibili/collections?' + params.toString());
      } else if (spaceMatch) {
        const params = new URLSearchParams({ kind: 'space', mid: spaceMatch[1], page: '1' });
        detail = await apiJSON('/api/bilibili/collections?' + params.toString());
      } else {
        detail = await apiJSON('/api/bilibili/resolve', { method: 'POST', body: { source: value } });
      }
      if (seq !== state.parseSeq) return;
      loading.hidden = true;
      root.setAttribute('aria-busy', 'false');
      resetPlayer();
      resetExtras();
      state.detail = detail;
      state.kind = (detail && detail.kind) || 'video';
      // 新条目回到普通解析（去水印解析是逐条目的显式选择）。
      state.channel = 'web';
      state.play = null;
      state.playQn = 0;
      if (state.kind === 'video' || state.kind === 'bangumi') {
        setupDetailState(detail);
        renderDetailView(detail);
        revealBlock(result);
        if (state.cid) await loadPlayinfo({ format: 'dash' });
        else { setNotice(qualityNote, '该条目没有可用的 cid，无法获取清晰度。', '清晰度'); renderQualityError(); }
      } else {
        renderCollection(detail);
        revealBlock(result);
      }
    } catch (error) {
      if (seq !== state.parseSeq) return;
      const message = error && error.message ? error.message : String(error);
      setNotice(notice, message, '解析失败');
      showFailure('解析失败：' + message);
    } finally {
      if (seq === state.parseSeq) {
        setBusy(parseBtn, false);
        loading.hidden = true;
        root.setAttribute('aria-busy', 'false');
      }
    }
  }

  async function ensureDash(signal) {
    if (state.play && state.playQn === state.qn) return state.play;
    const raw = await fetchPlayinfoRaw({ bvid: state.bvid, cid: state.cid, qn: state.qn, epId: state.epId, kind: state.kind === 'bangumi' ? 'bangumi' : 'video', title: state.fileTitle, format: 'dash' }, signal || null);
    const play = normalizePlay(raw);
    state.play = play;
    state.playQn = state.qn;
    renderQuality(play);
    return play;
  }

  // 请求 MP4（durl）：当前档位没有 MP4 时依次降档重试（B 站对部分视频只给低档 MP4）。
  async function fetchMp4Play(qn, title, signal, overrides = {}) {
    // 去水印解析（TV 源）只返回 DASH（后端对 format=mp4 直接 400），不再发 MP4 请求。
    if (state.channel === 'tv') return null;
    const bvid = overrides.bvid !== undefined ? overrides.bvid : state.bvid;
    const cid = overrides.cid !== undefined ? overrides.cid : state.cid;
    const epId = overrides.epId !== undefined ? overrides.epId : state.epId;
    const kind = overrides.kind || state.kind;
    const candidates = [];
    for (const value of [qn, 80, 64, 32, 16]) {
      const num = Number(value);
      if (Number.isFinite(num) && num > 0 && !candidates.includes(num)) candidates.push(num);
    }
    let lastError = null;
    for (const attempt of candidates) {
      try {
        const raw = await fetchPlayinfoRaw({
          bvid,
          cid,
          qn: attempt,
          epId,
          kind: kind === 'bangumi' ? 'bangumi' : 'video',
          title,
          format: 'mp4',
        }, signal || null);
        const play = normalizePlay(raw);
        if ((play.durl || []).some((d) => d.proxyUrl)) return play;
      } catch (error) {
        if (error && error.name === 'AbortError') throw error;
        lastError = error;
      }
    }
    if (lastError) throw lastError;
    return null;
  }

  async function playInPage(button) {
    if (state.channel === 'tv') {
      setNotice(qualityNote, '去水印解析（TV 源）不提供页内播放（TV 端只返回 DASH 音视频分离流）。请改用「转发下载 DASH」或切换到下载工具模式导出 aria2 清单。', '去水印解析');
      return;
    }
    setBusy(button, true, '获取中…');
    setNotice(qualityNote, '');
    try {
      const play = await fetchMp4Play(state.qn, state.fileTitle, null);
      const durl = play ? (play.durl || []).filter((d) => d.proxyUrl) : [];
      if (!play || !durl.length) {
        setNotice(qualityNote, '该视频暂时没有可用的 MP4 播放流（高清档位通常只提供 DASH）；可改用「转发下载 DASH」或「加入打包」。', '无法播放');
        return;
      }
      playerPanel.hidden = false;
      playerEmpty.hidden = true;
      video.hidden = false;
      playerMode.textContent = 'MP4 · ' + (play.qualityLabel || biliQualityLabel(play.qn || state.qn));
      if (playerLink) playerLink.href = state.detail && state.detail.url ? state.detail.url : '#';
      video.src = durl[0].proxyUrl;
      try { video.load(); } catch (error) { /* 忽略 */ }
      try { await video.play(); } catch (error) { /* 自动播放被拦截，用户可手动点播放 */ }
      const rect = playerPanel.getBoundingClientRect();
      const vh = window.innerHeight || 800;
      if (rect.top >= vh - 60 || rect.bottom <= 60) scrollToEl(playerPanel, 'nearest');
    } catch (error) {
      setNotice(qualityNote, '播放失败：' + (error && error.message ? error.message : String(error)), '播放失败');
    } finally {
      setBusy(button, false);
    }
  }

  async function fetchMediaBlob(url, onProgress) {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 120); } catch (error) { /* 忽略 */ }
      throw new Error('下载音视频轨失败（HTTP ' + res.status + '）' + (detail ? '：' + detail : ''));
    }
    const total = Number(res.headers.get('content-length') || 0);
    const type = res.headers.get('content-type') || 'application/octet-stream';
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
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
    const buf = await res.arrayBuffer();
    if (typeof onProgress === 'function') onProgress(buf.byteLength, total);
    return new Blob([buf], { type });
  }

  async function downloadMp4Remux(button) {
    const title = state.fileTitle;
    const requestedQn = Number(state.qn) || 0;
    setBusy(button, true, '准备合并…');
    setNotice(qualityNote, '');
    let lastLabelAt = 0;
    const stage = (label, ratio) => {
      const now = Date.now();
      if (now - lastLabelAt < 120 && ratio < 1) return;
      lastLabelAt = now;
      const pct = typeof ratio === 'number' && ratio >= 0 && ratio <= 1 ? ' ' + Math.round(ratio * 100) + '%' : '';
      setBusy(button, true, label + pct);
    };
    try {
      const raw = await fetchPlayinfoRaw({ bvid: state.bvid, cid: state.cid, qn: requestedQn, epId: state.epId, kind: state.kind === 'bangumi' ? 'bangumi' : 'video', title, format: 'dash' }, null);
      const play = normalizePlay(raw);
      const video = pickVideoStream(play, requestedQn);
      const audio = pickAacAudioStream(play);
      if (!video || !video.proxyUrl || !audio || !audio.proxyUrl) {
        throw new Error(state.channel === 'tv'
          ? '当前清晰度没有可经本站代理的视频轨 / AAC 音频轨（去水印解析的该视频只剩直链，请改用下载工具模式导出 aria2 清单）'
          : '当前清晰度没有可合并的视频轨和 AAC 音频轨');
      }
      if (!/avc1/i.test(String(video.codecs || ''))) throw new Error('当前清晰度只有 HEVC/AV1 视频轨，浏览器合并 MP4 的兼容性不足；请改用「转发下载 DASH」或换一个清晰度');
      const actualQn = Number(video.id) || requestedQn;
      const quality = ((play.qualities || []).find((q) => Number(q.qn) === actualQn) || {}).label || biliQualityLabel(actualQn);
      stage('下载视频轨', 0);
      const videoBlob = await fetchMediaBlob(video.proxyUrl, (loaded, total) => stage('下载视频轨', total > 0 ? loaded / total : undefined));
      stage('下载音频轨', 0);
      const audioBlob = await fetchMediaBlob(audio.proxyUrl, (loaded, total) => stage('下载音频轨', total > 0 ? loaded / total : undefined));
      const totalBytes = videoBlob.size + audioBlob.size;
      const memoryGb = typeof navigator !== 'undefined' ? Number(navigator.deviceMemory) || 0 : 0;
      const limitBytes = (memoryGb > 0 && memoryGb < 4 ? 200 : 400) * 1024 * 1024;
      if (totalBytes > limitBytes) throw new Error('音视频轨合计 ' + fmtSize(totalBytes) + '，超过浏览器合并建议上限；请改用「转发下载 DASH」或「加入打包」');
      stage('合并 MP4', 0);
      const { remuxToMp4 } = await loadModule('/assets/js/mp4-remux.js');
      let mp4;
      try {
        mp4 = await remuxToMp4({ videoBlob, audioBlob, onProgress: (ratio, label) => stage(label || '合并 MP4', ratio) });
      } catch (remuxError) {
        const wrapped = new Error('MP4 重封装合并失败：' + (remuxError && remuxError.message ? remuxError.message : String(remuxError)));
        wrapped.code = 'remux_error';
        wrapped.phase = 'remux';
        throw wrapped;
      }
      stage('保存 MP4', 1);
      const base = safeName(title, 'bilibili', 70);
      const short = ((play.qualities || []).find((q) => Number(q.qn) === actualQn) || {}).short || biliQualityShort(actualQn) || 'video';
      const filename = base + '_' + short + '.mp4';
      const objectUrl = URL.createObjectURL(mp4);
      const task = await startFileTask({ title: 'B 站 MP4 · ' + title, filename, url: objectUrl, size: mp4.size });
      if (task) {
        const revoke = () => URL.revokeObjectURL(objectUrl);
        const off = subscribeTasks((all) => {
          const current = all.find((item) => item.id === task.id);
          if (!current || !current.finishedAt) return;
          off();
          if (current.saveMode === 'native') setTimeout(revoke, 60000);
          else revoke();
        });
        setTimeout(revoke, 10 * 60 * 1000);
        setNotice(qualityNote, '已在浏览器内合并为 MP4（' + quality + '，H.264 + AAC，未重新编码）；可在下载任务里查看保存进度。', '完成');
      } else {
        URL.revokeObjectURL(objectUrl);
      }
    } catch (error) {
      setNotice(qualityNote, '合并 MP4 失败：' + (error && error.message ? error.message : String(error)) + '；可改用「转发下载 DASH」或「加入打包」。', '合并失败');
    } finally {
      setBusy(button, false);
    }
  }

  function isBiliDashModeRequested() {
    return Number(state.qn) > 64;
  }

  function buildBiliAriaTasksFromBuilt(built, folder) {
    const cleanDir = safeName(folder || state.fileTitle || 'B站视频', 'B站视频', 70);
    // 去水印解析（TV 源）：上游只认 BiliTV UA、不认 Referer，直链 host 与签名绑定（不能改写镜像）。
    // 任务显式带 omitReferer / userAgent / mirrorRewrite:false，url 用首选候选（A 类可代理优先，其次 baseUrl）。
    if (built && built.channel === 'tv') {
      const tvUa = String(built.userAgent || '');
      return (built.entries || []).map((entry) => {
        const url = pickTvPreferredUrl(entryCandidates(entry)) || entry.upstreamUrl || entry.url || '';
        return {
          url,
          fallbackUrl: entry.url && entry.url !== url ? entry.url : '',
          out: entry.name,
          dir: cleanDir,
          omitReferer: true,
          userAgent: tvUa,
          mirrorRewrite: false,
          isProxy: isSiteProxyUrl(url),
        };
      });
    }
    const referer = 'https://www.bilibili.com/';
    return (built && built.entries || []).map((entry, i) => {
      const upstream = entry.upstreamUrl || '';
      const useUpstream = /^https?:\/\//i.test(upstream);
      return {
        url: useUpstream ? upstream : entry.url,
        fallbackUrl: entry.url && entry.url !== upstream ? entry.url : '',
        out: entry.name,
        dir: cleanDir,
        referer,
        isProxy: !useUpstream,
      };
    });
  }

  // 弹出 DASH / 多流场景在兼容模式下的引导：切回默认合并 或 转下载工具模式
  function promptBiliDashModeSwitch(message) {
    showNativeLimitPrompt({
      title: '高清视频需要多流合并',
      message: message || '当前清晰度是 B 站 DASH 音视频分离流，浏览器兼容模式不能自动合并为单个 MP4。可切回默认模式合并下载，或切换到下载工具模式导出流给 aria2。',
      showTool: true,
    });
  }

function rewriteBiliMirror(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const h = u.hostname.toLowerCase();
    if (h.endsWith('.bilivideo.com') && h.indexOf('cosov') < 0 && h.indexOf('mcdn') < 0) return u.toString();
    u.protocol = 'https:';
    u.hostname = 'upos-sz-mirrorcos.bilivideo.com';
    return u.toString();
  } catch (e) { return String(rawUrl || ''); }
}
  // tool 模式下导出视频流（+音频流）的 aria2 清单 / 命令
  async function exportBiliToolMode(kindWanted) {
    const qn = state.qn;
    const title = state.fileTitle || 'B站视频';
    const toolKind = getToolKind();
    // 先检查缓存或现拉播放流
    let play = null;
    let built = null;
    if (kindWanted === 'dash') {
      play = await ensureDash(null);
      built = dashEntries(play, title, qn);
      if (!built) {
        const mp4Play = await fetchMp4Play(qn, title, null, { bvid: state.bvid, cid: state.cid, epId: state.epId, kind: state.kind });
        if (mp4Play) { play = mp4Play; built = mp4Entries(mp4Play, title); }
      }
    } else {
      const mp4Play = await fetchMp4Play(qn, title, null, { bvid: state.bvid, cid: state.cid, epId: state.epId, kind: state.kind });
      if (mp4Play) { play = mp4Play; built = mp4Entries(mp4Play, title); }
      if (!built) {
        // DASH 回退：高清没有 durl 时导出 DASH 流并附 ffmpeg 合并命令
        play = await ensureDash(null);
        built = dashEntries(play, title, qn);
      }
    }
    if (!built) throw new Error('没有可用的视频流');
    const tv = built.channel === 'tv';
    // 去水印解析（TV 源）不走 IDM：IDM 接管时无法按任务设置 User-Agent（TV 源要 BiliTV UA），
    // 且 IDM 只取第一条链接（缺音频轨）。改走 aria2 面板并提示。
    if (toolKind === 'idm' && !tv) {
      const first = built.entries[0];
      // IDM 通过浏览器扩展接管时会自动携带本站 Referer，而 B 站 CDN 只认 bilibili.com Referer（带本站 Referer 会 403）。
      // 因此 IDM 接管默认必须使用本站签名 proxyUrl（Worker 服务端强制注入 Referer/Range/attachment，实测多线程 206 正常）。
      openToolModeDialog({
        kind: 'idm',
        title: 'IDM 下载 B 站视频 · ' + title,
        idmUrl: first.url,
        idmFilename: first.name,
        idmNote: '为什么 B 站 IDM 默认用本站代理链接？IDM 接管浏览器下载时会自动带上本站 Referer，而 B 站 CDN 防盗链会拒绝非 B 站 Referer（直接 403）。本站代理链接由服务器自动补全 B 站防盗链请求头并返回标准附件文件名，IDM 接管后多线程下载稳定可用。若想让 IDM 直连国内满速 CDN，请用下方「复制直连加速链接」后在 IDM 中手动新建任务并把「引用页(Referer)」改为 https://www.bilibili.com/ 。',
        biliDirectUrl: first.upstreamUrl || '',
      });
      setTimeout(() => {
        const body = document.getElementById('tool-dialog-body');
        if (body && !document.getElementById('bi-idm-proxy-row')) {
          const proxyAbs = new URL(first.url, location.origin).href;
          const directMirror = first.upstreamUrl ? rewriteBiliMirror(first.upstreamUrl) : '';
          const div = document.createElement('div');
          div.id = 'bi-idm-proxy-row';
          div.className = 'ef-notice';
          div.setAttribute('data-flag', '高级');
          div.innerHTML =
            '<p class="ef-field"><b>手动让 IDM 直连国内镜像（可选加速，约 6MB/s）：</b>在 IDM 中点「新建任务」粘贴下面地址，并在任务属性里将「引用页 / Referer」设为 <code>https://www.bilibili.com/</code>（留空或本站 Referer 会 403）：</p>' +
            '<p class="ef-actions"><button class="ef-btn small" type="button" id="bi-copy-mirror-link">复制国内直连加速链接</button></p>' +
            '<p class="ef-field">复制本站签名代理地址（直接粘贴到 IDM 即可，无需改 Referer）：</p>' +
            '<p class="ef-actions"><button class="ef-btn small" type="button" id="bi-copy-proxy-link">复制本站代理链接</button></p>';
          body.appendChild(div);
          const cm = document.getElementById('bi-copy-mirror-link');
          if (cm) cm.addEventListener('click', () => {
            if (navigator.clipboard && directMirror) navigator.clipboard.writeText(directMirror).then(() => toast('已复制直连链接（在 IDM 中记得填 Referer）', 3200), () => toast('复制失败', 2000));
          });
          const cp = document.getElementById('bi-copy-proxy-link');
          if (cp) cp.addEventListener('click', () => { if (navigator.clipboard) navigator.clipboard.writeText(proxyAbs).then(() => toast('已复制本站代理链接（可直接交给 IDM）', 2600), () => toast('复制失败', 2000)); });
        }
      }, 30);
      return;
    }
    const tvIntro = '去水印解析（TV 源）：清单已省略 Referer（TV 源不认 Referer）、使用 BiliTV User-Agent，并直接使用上游首选候选直链（不改写镜像）。';
    const webIntro = 'B 站流已自动附带 Referer: https://www.bilibili.com/ 与桌面 UA。';
    openToolModeDialog({
      kind: 'aria2',
      title: 'aria2 下载 B 站视频 · ' + title,
      tasks: buildBiliAriaTasksFromBuilt(built, title),
      dir: safeName(title, 'bilibili', 70),
      referer: tv ? '' : 'https://www.bilibili.com/',
      filename: safeName(title, 'bilibili', 60) + '-aria2.txt',
      intro: (tv ? tvIntro : webIntro) + (built.kind === 'dash' ? '当前为 DASH 音视频分离流，下载完成后需用 ffmpeg 合并为 MP4。' : '当前为单文件 MP4 流。'),
      ffmpegCommand: built.command || '',
    });
    if (toolKind === 'idm' && tv) {
      toast('去水印解析（TV 源）已改用 aria2 清单：IDM 无法按任务设置 User-Agent，且只取第一条链接（缺音频轨）。', 4200);
    }
  }

  async function downloadMp4(button) {
    const mode = getDownloadMode();
    // 去水印解析（TV 源）没有单文件 MP4（durl），但「转发下载 MP4」与普通解析的 1080P+ 一样：
    // 下载视频轨 + 音频轨后在浏览器内重封装为 MP4（不重新编码）；下载工具模式仍导出清单。
    if (state.channel === 'tv' && mode !== 'tool') {
      await downloadMp4Remux(button);
      return;
    }
    const requestedQn = Number(state.qn) || 0;
    // 浏览器兼容模式允许单文件 DASH 合并为 MP4 后走任务队列下载，下载完成弹出浏览器保存。
    if (mode === 'tool') {
      setBusy(button, true, '准备工具任务…');
      setNotice(qualityNote, '');
      try { await exportBiliToolMode('mp4'); }
      catch (error) { setNotice(qualityNote, '准备下载工具任务失败：' + (error && error.message ? error.message : String(error)), '工具模式'); }
      finally { setBusy(button, false); }
      return;
    }
    if (requestedQn > 64) {
      await downloadMp4Remux(button);
      return;
    }
    setBusy(button, true, '获取中…');
    setNotice(qualityNote, '');
    try {
      const play = await fetchMp4Play(state.qn, state.fileTitle, null);
      const durl = play ? (play.durl || []).filter((d) => d.proxyUrl) : [];
      if (!play || !durl.length) {
        setNotice(qualityNote, '该视频暂时没有可用的 MP4 直链（高清档位通常只提供 DASH）。请改用「转发下载 DASH」或「加入打包」；如果所有方式都失败，请稍后重试或换一个视频。', '无 MP4 直链');
        return;
      }
      const built = mp4Entries(play, state.fileTitle);
      if (!built) throw new Error('MP4 地址为空');
      if (built.entries.length === 1) {
        await startFileTask({ title: 'B 站 MP4 · ' + state.fileTitle, filename: built.entries[0].name, url: built.entries[0].url, directUrl: built.entries[0].directUrl || '', size: built.entries[0].size });
      } else {
        if (mode === 'native') toast('兼容模式：多个分段将打包成 ZIP 弹出浏览器保存', 3200);
        await startZipTask({
          title: 'B 站 MP4 分段 · ' + state.fileTitle,
          filename: safeName(state.fileTitle, 'bilibili', 70) + '_MP4分段.zip',
          prepare: async () => ({
            entries: [
              ...built.entries,
              {
                name: '说明.txt',
                text: [
                  'B 站返回了 ' + built.entries.length + ' 个 MP4 分段（durl），按顺序保存为 part1..partN；如播放不完整，请用 ffmpeg 按顺序合并。',
                  '来源：' + (state.detail && state.detail.url ? state.detail.url : ''),
                  '清晰度：' + built.quality,
                  '抓取时间：' + fmtDateTime(new Date()),
                ].join('\n'),
              },
            ],
          }),
        });
      }
    } catch (error) {
      setNotice(qualityNote, '下载失败：' + (error && error.message ? error.message : String(error)), '下载失败');
    } finally {
      setBusy(button, false);
    }
  }

  async function downloadDash(button) {
    const mode = getDownloadMode();
    if (mode === 'native') {
      toast('兼容模式：DASH 将打包成 ZIP 保存，音视频为分离文件（含合并说明），请留意大批量内存占用', 3800);
    }
    if (mode === 'tool') {
      setBusy(button, true, '准备工具任务…');
      setNotice(qualityNote, '');
      try { await exportBiliToolMode('dash'); }
      catch (error) { setNotice(qualityNote, '准备下载工具任务失败：' + (error && error.message ? error.message : String(error)), '工具模式'); }
      finally { setBusy(button, false); }
      return;
    }
    setBusy(button, true, '获取中…');
    setNotice(qualityNote, '');
    const qn = state.qn;
    const title = state.fileTitle;
    const bvid = state.bvid;
    const cid = state.cid;
    const epId = state.epId;
    const kind = state.kind === 'bangumi' ? 'bangumi' : 'video';
    try {
      await startZipTask({
        title: 'B 站 高清（DASH）· ' + title,
        filename: safeName(title, 'bilibili', 70) + '_DASH.zip',
        prepare: async ({ signal }) => {
          const play = normalizePlay(await fetchPlayinfoRaw({ bvid, cid, qn, epId, kind, title, format: 'dash' }, signal));
          let built = dashEntries(play, title, qn);
          if (!built) {
            const mp4Play = await fetchMp4Play(qn, title, signal, { bvid, cid, epId, kind });
            if (mp4Play) built = mp4Entries(mp4Play, title);
          }
          if (!built) throw new Error('没有可用的视频流（该视频可能受限或暂不可用）');
          // 去水印解析（TV 源）：ZIP 打包只能读本站代理链接（/api/proxy）；不可代理的候选
          // （http://IP:8000/...、host:4480 等）只能交给下载工具模式，这里直接给出提示而不是让 ZIP 里出现空链接。
          if (built.channel === 'tv') {
            const noProxy = built.entries.filter((entry) => !entry.url);
            if (noProxy.length) {
              throw new Error('去水印解析（TV 源）有 ' + noProxy.length + ' 条直链不可经本站代理读取（host 不在白名单或端口不是 80/443）；请改用下载工具模式导出 aria2 清单，或换一个可代理的清晰度');
            }
          }
          return {
            entries: [
              ...built.entries,
              {
                name: '说明.txt',
                text: [
                  '标题：' + title,
                  '来源：' + (state.detail && state.detail.url ? state.detail.url : ''),
                  '清晰度：' + built.quality,
                  built.note,
                  '读取方式：本 ZIP 内文件通过本站代理（/api/proxy）读取，直链不用于打包。',
                  '抓取时间：' + fmtDateTime(new Date()),
                ].join('\n'),
              },
            ],
          };
        },
      });
    } catch (error) {
      setNotice(qualityNote, '下载失败：' + (error && error.message ? error.message : String(error)), '下载失败');
    } finally {
      setBusy(button, false);
    }
  }

  // 「直链」：把当前清晰度下能拿到的上游地址都列出来（MP4 durl 与 DASH 音视频轨的 baseUrl / 第一条 backupUrl）。
  async function showDirectLinks(button) {
    setBusy(button, true, '获取中…');
    setNotice(qualityNote, '');
    const qn = state.qn;
    const bvid = state.bvid;
    const cid = state.cid;
    const epId = state.epId;
    const title = state.fileTitle;
    const kind = state.kind === 'bangumi' ? 'bangumi' : 'video';
    // 去水印解析（TV 源）：只返回 DASH，MP4 请求会被后端拒绝，且只列 DASH 候选。
    const tvSource = state.channel === 'tv';
    // 候选直链标注：可代理 = 本站 /api/proxy 能读（host 命中白名单 + 端口 80/443）；
    // 需工具模式 = 只能交给 aria2（或 IDM 手动任务）直连下载。
    const candidateNote = (url, extra) => {
      const bits = [isProxyableBiliUrl(url) ? '可代理' : '需工具模式'];
      if (extra) bits.push(extra);
      return bits.join(' · ');
    };
    try {
      let mp4 = null;
      let dash = null;
      if (tvSource) {
        dash = normalizePlay(await fetchPlayinfoRaw({ bvid, cid, qn, epId, kind, title, format: 'dash' }, null));
      } else {
        const [mp4Result, dashResult] = await allSettled([
          fetchPlayinfoRaw({ bvid, cid, qn, epId, kind, title, format: 'mp4' }, null),
          fetchPlayinfoRaw({ bvid, cid, qn, epId, kind, title, format: 'dash' }, null),
        ]);
        mp4 = mp4Result.status === 'fulfilled' ? normalizePlay(mp4Result.value) : null;
        dash = dashResult.status === 'fulfilled' ? normalizePlay(dashResult.value) : null;
        if (!mp4 || !(mp4.durl || []).some((item) => item.url)) {
          const fallbackMp4 = await fetchMp4Play(qn, title, null, { bvid, cid, epId, kind }).catch(() => null);
          if (fallbackMp4) mp4 = fallbackMp4;
        }
        if (!mp4 && !dash) {
          const reason = mp4Result.status === 'rejected' ? mp4Result.reason : (dashResult.status === 'rejected' ? dashResult.reason : null);
          throw reason || new Error('没有可用的上游直链');
        }
      }
      const links = [];
      const durl = ((mp4 && mp4.durl) || []).filter((item) => item.url);
      const mp4Proxy = durl.find((item) => item.proxyUrl);
      if (mp4Proxy) {
        links.push({
          label: 'Worker 转发 MP4（推荐，点「打开直链」直接下载）',
          url: new URL(mp4Proxy.proxyUrl, location.origin).href,
          note: '走代理下载，不依赖浏览器 Referer',
        });
      }
      durl.forEach((item, index) => {
        links.push({
          label: 'MP4 上游直链' + (durl.length > 1 ? ' · 分段 ' + (index + 1) : '') + ' · ' + (mp4.qualityLabel || biliQualityLabel(mp4.qn || qn)),
          url: item.url,
          note: (item.size ? fmtSize(item.size) + ' · ' : '') + '含音轨，可直接播放',
        });
      });
      // DASH 音视频轨：列出主链 + 全部镜像候选，逐条标注「可代理 / 需工具模式」。
      const video = dash ? pickVideoStream(dash, qn) : null;
      if (video) {
        const vQuality = ((dash && dash.qualities) || []).find((q) => Number(q.qn) === Number(video.id));
        const vLabel = (vQuality && vQuality.label) || biliQualityLabel(video.id);
        const vExtra = [video.codecs, video.qualityShort].filter(Boolean).join(' · ');
        streamCandidates(video).forEach((url, index) => {
          links.push({
            label: 'DASH 视频轨 · ' + vLabel + (index === 0 ? ' · 主链' : ' · 镜像 ' + index),
            url,
            note: candidateNote(url, vExtra),
          });
        });
      }
      const audio = dash ? pickAudioStream(dash, tvSource) : null;
      if (audio) {
        const aExtra = [audio.codecs, audio.bandwidth ? Math.round(audio.bandwidth / 1000) + ' kbps' : ''].filter(Boolean).join(' · ');
        streamCandidates(audio).forEach((url, index) => {
          links.push({
            label: 'DASH 音频轨' + (index === 0 ? ' · 主链' : ' · 镜像 ' + index),
            url,
            note: candidateNote(url, aExtra),
          });
        });
      }
      const desc = [];
      if (tvSource) {
        desc.push('当前为「去水印解析（TV 源）」：只返回 DASH 音视频分离流，页内播放与 MP4 已停用。');
        desc.push('标注「可代理」的候选可以交给本站 /api/proxy（含「转发下载 DASH」的 ZIP 打包）；标注「需工具模式」的候选（host 不在本站白名单，或端口不是 80/443）只能由下载工具模式导出 aria2 清单，用 BiliTV User-Agent 且不带 Referer 直接下载。');
      } else {
        if (!durl.length) desc.push('当前清晰度没有返回 MP4 直链（B 站对高清档位通常只返回 DASH 流）。');
        desc.push('上游直链是 B 站 CDN 地址，不经过本站代理；B 站 CDN 通常校验 Referer，浏览器直接打开或下载可能返回 403。请优先使用本窗口第一行的 Worker 转发 MP4，或关闭后用「转发下载 DASH」。');
      }
      desc.push('DASH 视频轨与音频轨是分离流，保存后需要用 ffmpeg 合并（ZIP 内的 说明.txt 有命令）；ZIP 打包仍必须走 Worker 转发。');
      openLinkDialog({
        eyebrow: 'Direct link',
        title: title + (state.kind === 'bangumi' ? '（番剧）' : ''),
        desc: desc.join(' '),
        links,
      });
    } catch (error) {
      setNotice(qualityNote, '获取直链失败：' + (error && error.message ? error.message : String(error)), '直链');
    } finally {
      setBusy(button, false);
    }
  }

  async function addCurrentToPack(button) {

    setBusy(button, true, '加入中…');
    setNotice(qualityNote, '');
    const qn = state.qn;
    const title = state.fileTitle;
    try {
      let built = null;
      if (state.play && state.playQn === qn) built = dashEntries(state.play, title, qn);
      if (!built) {
        const play = await ensureDash(null);
        if (play) built = dashEntries(play, title, qn);
      }
      if (!built) {
        const mp4Play = await fetchMp4Play(qn, title, null, { bvid: state.bvid, cid: state.cid, epId: state.epId, kind: state.kind });
        if (mp4Play) built = mp4Entries(mp4Play, title);
      }
      if (!built) throw new Error('没有可用的视频流（可能需要登录，或该视频受限）');
      // 去水印解析（TV 源）：打包条目后续由 /api/proxy 读取，不可代理的候选进打包只会得到坏任务。
      if (built.channel === 'tv') {
        const noProxy = built.entries.filter((entry) => !entry.url);
        if (noProxy.length) {
          throw new Error('去水印解析（TV 源）有 ' + noProxy.length + ' 条直链不可经本站代理读取（host 不在白名单或端口不是 80/443）；请改用下载工具模式导出 aria2 清单');
        }
      }
      const key = state.kind === 'bangumi' ? 'bi:ep' + state.epId : 'bi:' + state.bvid + ':' + state.cid;
      const packed = buildVideoPack(built, title, state.detail && state.detail.url ? state.detail.url : '');
      addPackItem({
        key,
        service: 'bilibili',
        title: title + ' · ' + built.quality,
        source: { bvid: state.bvid, cid: state.cid, epId: state.epId, kind: state.kind, qn, title, format: built.kind === 'mp4' ? 'mp4' : 'dash' },
        entries: packed.entries,
        note: packed.note,
      });
    } catch (error) {
      setNotice(qualityNote, '加入打包失败：' + (error && error.message ? error.message : String(error)), '加入失败');
    } finally {
      setBusy(button, false);
    }
  }

  // ---------- 合集打包 ----------

  async function buildPackFromDetail(detail, qn, signal) {
    const kind = detail && detail.kind;
    let bvid = '';
    let cid = 0;
    let epId = 0;
    let title = '';
    if (kind === 'video') {
      bvid = detail.bvid || '';
      cid = Number(detail.cid || (detail.pages && detail.pages[0] && detail.pages[0].cid) || 0);
      title = detail.title || bvid || '视频';
    } else if (kind === 'bangumi') {
      const ep = detail.episode || (detail.episodes && detail.episodes[0]) || {};
      bvid = detail.bvid || ep.bvid || '';
      cid = Number(detail.cid || ep.cid || 0);
      epId = Number(detail.ep_id || ep.ep_id || 0);
      title = (detail.title || '番剧') + (ep.title ? ' · ' + ep.title : '');
    } else {
      return null;
    }
    if (!cid) return null;
    const base = { bvid, cid, epId, kind: kind === 'bangumi' ? 'bangumi' : 'video', title };
    // 合集打包逐条目解析：没有当前条目的 aid，固定走 web 源。
    const play = normalizePlay(await fetchPlayinfoRaw(Object.assign({}, base, { qn, format: 'dash', channel: 'web' }), signal));
    let built = dashEntries(play, title, qn);
    if (!built) {
      const mp4Play = normalizePlay(await fetchPlayinfoRaw(Object.assign({}, base, { qn, format: 'mp4', channel: 'web' }), signal));
      built = mp4Entries(mp4Play, title);
    }
    if (!built) return null;
    return Object.assign({}, built, { title, sourceUrl: detail.url || '' });
  }

  async function packCollectionSelected(button) {
    if (getDownloadMode() === 'native') { toast('兼容模式：先打包成 ZIP 再弹出浏览器保存窗口；大批量下载请留意内存占用', 3800); }
    const coll = state.collection;
    if (!coll) return;
    const items = coll.items.filter((item) => state.selected.has(item.bvid));
    if (!items.length) return;
    const qn = state.qn;
    const title = coll.title || '合集';
    const sourceUrl = coll.url || '';
    const collUrl = coll.url || '';
    await startZipTask({
      title: 'B 站 ' + title + '（' + items.length + ' 个视频）',
      filename: safeName(title, 'B站合集') + '.zip',
      prepare: async ({ signal }) => {
        const entries = [];
        const failed = [];
        let index = 0;
        for (const item of items) {
          index += 1;
          if (signal && signal.aborted) throw abortError();
          try {
            const detail = await apiJSON('/api/bilibili/resolve', { method: 'POST', body: { source: item.bvid }, signal });
            const built = await buildPackFromDetail(detail, qn, signal);
            if (!built) { failed.push(item.title || item.bvid); continue; }
            const folder = String(index).padStart(2, '0') + ' - ' + safeName(item.title || item.bvid, item.bvid, 60);
            for (const entry of built.entries) entries.push(Object.assign({}, entry, { name: folder + '/' + entry.name }));
            entries.push({
              name: folder + '/说明.txt',
              text: [
                '标题：' + (item.title || ''),
                '来源：' + (built.sourceUrl || ('https://www.bilibili.com/video/' + (item.bvid || ''))),
                '清晰度：' + built.quality,
                built.note,
                '抓取时间：' + fmtDateTime(new Date()),
              ].join('\n'),
            });
          } catch (error) {
            if (error && error.name === 'AbortError') throw error;
            failed.push(item.title || item.bvid);
          }
        }
        if (!entries.length) throw new Error('选中的视频都没有可用的播放地址');
        if (failed.length) toast(failed.length + ' 个视频获取失败，已跳过', 3600);
        entries.push({
          name: '说明.txt',
          text: [
            'B 站 ' + title,
            '来源：' + collUrl,
            '抓取时间：' + fmtDateTime(new Date()),
            '选中：' + items.length + ' 个，成功：' + (items.length - failed.length) + ' 个，失败/跳过：' + failed.length + ' 个',
            '清晰度：请求 qn=' + qn + '（实际以每个视频返回为准）',
            '多 P 视频仅打包第一个分 P；需要其它分 P 请在详情里单独下载。',
            'DASH 视频请进入各自目录后，执行该目录 说明.txt 里的 ffmpeg 合并命令（命令中的文件名相对该目录）。',
          ].join('\n'),
        });
        return { entries };
      },
    });
  }

  // ---------- 搜索 ----------

  function getSearchType() {
    const checked = searchForm ? searchForm.querySelector('input[name="bi-stype"]:checked') : null;
    return checked ? checked.value : 'video';
  }

  function searchKey(item) {
    if (item.type === 'bangumi') return 'b:' + (item.season_id || item.seasonId || item.title);
    return 'v:' + (item.bvid || item.title);
  }

  function searchRowHtml(item) {
    const isBangumi = item.type === 'bangumi';
    let source = '';
    let title = '';
    let facts = [];
    if (isBangumi) {
      source = 'https://www.bilibili.com/bangumi/play/ss' + (item.season_id || item.seasonId || '');
      title = item.title || '未命名番剧';
      if (item.season_type_name) facts.push(item.season_type_name);
      if (item.index_show) facts.push(item.index_show);
      if (item.score) facts.push('评分 ' + item.score);
      if (item.areas) facts.push(item.areas);
      if (item.evaluate) facts.push(String(item.evaluate).slice(0, 56));
    } else {
      source = item.bvid || ('av' + (item.aid || ''));
      title = item.title || source;
      if (item.author) facts.push('UP ' + item.author);
      if (item.duration) facts.push(fmtSec(item.duration));
      if (item.play) facts.push('播放 ' + fmtCount(item.play));
      if (item.danmaku) facts.push('弹幕 ' + fmtCount(item.danmaku));
      if (item.pubdate) facts.push(fmtDate(item.pubdate));
    }
    return '<li class="bs-vrow is-plain">' +
      coverHtml(item.cover, 'bs-cover-thumb') +
      '<div class="bs-vrow-main"><span class="bs-vrow-title">' + esc(title) + '</span><span class="ef-field">' + esc(facts.join(' / ')) + '</span></div>' +
      '<div class="bs-vrow-acts">' +
        '<button class="ef-btn small" type="button" data-bi-search-open="' + esc(source) + '">查看</button>' +
        '<button class="ef-btn small" type="button" data-bi-search-pack="' + esc(source) + '">加入打包</button>' +
      '</div>' +
    '</li>';
  }

  function renderSearchResults() {
    const search = state.search;
    if (!search) return;
    searchPanel.hidden = false;
    searchSummary.textContent = (search.total || search.items.length) + ' 条 · 第 ' + search.page + (search.pages ? ' / ' + search.pages : '') + ' 页';
    if (!search.items.length) {
      searchList.innerHTML = '';
      searchEmpty.hidden = false;
      searchEmpty.textContent = '没有找到与「' + search.keyword + '」相关的结果，换个关键词或切换搜索范围试试。';
      searchMore.hidden = true;
      return;
    }
    searchEmpty.hidden = true;
    searchList.innerHTML = search.items.map(searchRowHtml).join('');
    bindCovers(searchList);
    const hasMore = search.pages > search.page;
    searchMore.hidden = !hasMore;
    if (hasMore) searchMore.textContent = '加载下一页（第 ' + (search.page + 1) + ' 页）';
  }

  async function runBiliSearch(keyword, page = 1, append = false) {
    const value = String(keyword || '').trim();
    if (!value) {
      setNotice(searchNotice, '请输入搜索关键词。', '提示');
      searchInput.focus();
      return;
    }
    const type = getSearchType();
    const order = type === 'video' && orderSelect ? orderSelect.value : '';
    const seq = append ? state.searchSeq : ++state.searchSeq;
    setNotice(searchNotice, '');
    setBusy(searchBtn, true, '搜索中…');
    if (!append) {
      searchPanel.hidden = false;
      searchSummary.textContent = '搜索中…';
      searchList.innerHTML = '';
      searchEmpty.hidden = true;
      searchMore.hidden = true;
    }
    try {
      const params = new URLSearchParams({ keyword: value, type, page: String(page) });
      if (order) params.set('order', order);
      const data = await apiJSON('/api/bilibili/search?' + params.toString());
      if (seq !== state.searchSeq) return;
      const items = Array.isArray(data.items) ? data.items : [];
      if (!append || !state.search) {
        state.search = { keyword: value, type, order, page: Number(data.page || page), pages: Number(data.pages || 0), total: Number(data.total || items.length), items: [] };
      }
      const search = state.search;
      search.page = Number(data.page || page);
      search.pages = Number(data.pages || search.pages || 0);
      search.total = Number(data.total || search.total || 0);
      if (append) {
        const seen = new Set(search.items.map(searchKey));
        for (const item of items) {
          const key = searchKey(item);
          if (!seen.has(key)) { search.items.push(item); seen.add(key); }
        }
      } else {
        search.items = items.slice();
      }
      renderSearchResults();
      if (!append) revealBlock(searchPanel);
    } catch (error) {
      if (seq !== state.searchSeq) return;
      const message = error && error.message ? error.message : String(error);
      setNotice(searchNotice, message, '搜索失败');
      if (!append) {
        searchPanel.hidden = false;
        searchSummary.textContent = '搜索失败';
        searchEmpty.hidden = false;
        searchEmpty.textContent = '搜索失败：' + message;
        searchList.innerHTML = '';
        searchMore.hidden = true;
      }
    } finally {
      if (seq === state.searchSeq) setBusy(searchBtn, false);
    }
  }

  async function packBiliSource(source, button) {
    setBusy(button, true, '加入中…');
    setNotice(searchNotice, '');
    try {
      const detail = await apiJSON('/api/bilibili/resolve', { method: 'POST', body: { source } });
      const qn = state.qn;
      const built = await buildPackFromDetail(detail, qn, null);
      if (!built) throw new Error('没有可用的播放地址');
      let key = 'bi:' + source;
      if (detail.kind === 'video') key = 'bi:' + (detail.bvid || source) + ':' + (detail.cid || '');
      else if (detail.kind === 'bangumi') key = 'bi:ep' + (detail.ep_id || (detail.episode && detail.episode.ep_id) || source);
      const packed = buildVideoPack(built, built.title, built.sourceUrl || source);
      addPackItem({
        key,
        service: 'bilibili',
        title: built.title + ' · ' + built.quality,
        source: { bvid: detail.bvid || '', cid: detail.cid || (detail.pages && detail.pages[0] && detail.pages[0].cid) || 0, epId: detail.ep_id || 0, kind: detail.kind, qn, format: built.kind === 'mp4' ? 'mp4' : 'dash' },
        entries: packed.entries,
        note: packed.note,
      });
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      setNotice(searchNotice, message, '加入失败');
      toast('加入打包失败：' + message, 2800);
    } finally {
      setBusy(button, false);
    }
  }

  // ---------- 字幕与弹幕 ----------

  function subtitleIsAi(item) {
    return Number(item.aiStatus) === 1 || Number(item.type) === 1;
  }

  function subtitleName(item) {
    return filenameFromProxy(item.proxyUrl) || (safeName(state.fileTitle, 'bilibili', 60) + '_' + safeName(item.lan || item.lanDoc || 'subtitle', 'subtitle') + '.json');
  }

  async function loadSubtitles(button) {
    if (!state.cid) { setNotice(subNotice, '缺少 cid，无法查询字幕。', '字幕'); return; }
    setBusy(button, true, '查询中…');
    setNotice(subNotice, '');
    try {
      const params = new URLSearchParams({ aid: String(state.aid || 0), cid: String(state.cid) });
      if (state.bvid) params.set('bvid', state.bvid);
      const data = await apiJSON('/api/bilibili/subtitles?' + params.toString());
      const items = (Array.isArray(data.items) ? data.items : []).map((item) => ({
        id: item.id,
        lan: item.lan || '',
        lanDoc: item.lanDoc || item.lan_doc || item.lan || '',
        type: item.type,
        aiStatus: firstDefined(item.aiStatus, item.ai_status),
        url: item.url || '',
        proxyUrl: item.proxyUrl || item.proxy_url || '',
      }));
      state.subtitles = items;
      if (!items.length) {
        subList.innerHTML = '';
        const guestHint = data.needLogin || data.loggedIn === false;
        setNotice(subNotice, guestHint ? '当前没有可用字幕：AI 字幕或字幕列表暂不可用。' : '该视频没有可用字幕（UP 主未上传或未开启 AI 字幕）。', '无字幕');
        extraPanel.hidden = false;
        return;
      }
      subList.innerHTML = items.map((item, index) => {
        const usable = Boolean(item.proxyUrl);
        return '<li class="bs-extra-item"><span class="bs-extra-name">' + esc(item.lanDoc || item.lan) + ' <span class="ef-field">' + esc(item.lan) + ' / ' + (subtitleIsAi(item) ? 'AI 字幕' : '字幕') + '</span></span>' +
          '<span class="bs-extra-acts">' +
            '<button class="ef-btn small" type="button" data-bi-sub="pack" data-index="' + index + '"' + (usable ? '' : ' disabled') + '>加入打包</button>' +
            '<button class="ef-btn small" type="button" data-bi-sub="download" data-index="' + index + '"' + (usable ? '' : ' disabled') + '>下载</button>' +
          '</span></li>';
      }).join('');
      extraPanel.hidden = false;
      if (extraSub) extraSub.textContent = items.length + ' 条字幕';
    } catch (error) {
      setNotice(subNotice, error && error.message ? error.message : String(error), '字幕');
    } finally {
      setBusy(button, false);
    }
  }

  async function loadDanmaku(button) {
    if (!state.cid) { setNotice(dmNotice, '缺少 cid，无法获取弹幕。', '弹幕'); return; }
    setBusy(button, true, '获取中…');
    setNotice(dmNotice, '');
    try {
      const data = await apiJSON('/api/bilibili/danmaku?cid=' + encodeURIComponent(state.cid));
      const xml = data && typeof data.xml === 'string' ? data.xml : '';
      if (!xml) {
        dmList.innerHTML = '';
        setNotice(dmNotice, '该视频没有返回弹幕内容。', '无弹幕');
        extraPanel.hidden = false;
        return;
      }
      state.danmakuXml = xml;
      const size = new TextEncoder().encode(xml).length;
      dmList.innerHTML = '<li class="bs-extra-item"><span class="bs-extra-name">弹幕 XML <span class="ef-field">' + esc(fmtSize(size)) + ' / cid ' + esc(state.cid) + '</span></span>' +
        '<span class="bs-extra-acts">' +
          '<button class="ef-btn small" type="button" data-bi-dm="pack">加入打包</button>' +
          '<button class="ef-btn small" type="button" data-bi-dm="download">下载</button>' +
        '</span></li>';
      extraPanel.hidden = false;
    } catch (error) {
      setNotice(dmNotice, error && error.message ? error.message : String(error), '弹幕');
    } finally {
      setBusy(button, false);
    }
  }

  function addSubtitleToPack(item) {
    if (!item || !item.proxyUrl) throw new Error('该字幕没有代理下载链接');
    addPackItem({
      key: 'bi:sub:' + (state.bvid || state.aid) + ':' + state.cid + ':' + (item.lan || item.id),
      service: 'bilibili',
      title: state.fileTitle + ' · 字幕 ' + (item.lanDoc || item.lan),
      entries: [{ name: '字幕/' + subtitleName(item), url: item.proxyUrl, size: 0 }],
      note: [
        '字幕：' + (item.lanDoc || item.lan) + '（' + item.lan + '）',
        '类型：' + (subtitleIsAi(item) ? 'AI 字幕' : '字幕'),
        '来源：' + (state.detail && state.detail.url ? state.detail.url : ''),
        '添加时间：' + fmtDateTime(new Date()),
      ].join('\n'),
    });
  }

  async function downloadSubtitle(item, button) {
    if (!item || !item.proxyUrl) { setNotice(subNotice, '该字幕没有代理下载链接。', '字幕'); return; }
    setBusy(button, true, '获取中…');
    try {
      await startFileTask({ title: 'B 站字幕 · ' + state.fileTitle, filename: subtitleName(item), url: item.proxyUrl, size: 0 });
    } catch (error) {
      setNotice(subNotice, error && error.message ? error.message : String(error), '下载失败');
    } finally {
      setBusy(button, false);
    }
  }

  function addDanmakuToPack() {
    if (!state.danmakuXml) throw new Error('请先获取弹幕');
    const name = safeName(state.fileTitle, 'bilibili', 60) + '_弹幕.xml';
    addPackItem({
      key: 'bi:dm:' + (state.bvid || state.aid) + ':' + state.cid,
      service: 'bilibili',
      title: state.fileTitle + ' · 弹幕 XML',
      entries: [{ name: '弹幕/' + name, text: state.danmakuXml }],
      note: '弹幕 XML（cid ' + state.cid + '）\n来源：' + (state.detail && state.detail.url ? state.detail.url : '') + '\n添加时间：' + fmtDateTime(new Date()),
    });
  }

  // ---------- 事件 ----------

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    runParse(input.value);
  });

  result.addEventListener('click', (event) => {
    const open = event.target.closest('[data-bi-open]');
    if (open) { openSource(open.dataset.biOpen); return; }
    const channelBtn = event.target.closest('[data-bi-channel]');
    if (channelBtn) {
      if (!channelBtn.disabled) setChannel(channelBtn.dataset.biChannel);
      return;
    }
    const chip = event.target.closest('[data-bi-qn]');
    if (chip && !chip.disabled) {
      const qn = Number(chip.dataset.biQn);
      if (qn === state.qn && state.play && state.playQn === qn && !state.playError) return;
      selectQuality(qn);
      return;
    }
    const pageBtn = event.target.closest('[data-bi-page]');
    if (pageBtn) { selectPage(Number(pageBtn.dataset.biPage)); return; }
    const epBtn = event.target.closest('[data-bi-ep]');
    if (epBtn) { selectEpisode(Number(epBtn.dataset.biEp)); return; }
    const more = event.target.closest('[data-bi-more]');
    if (more) { loadMoreCollection(more); return; }
    const bulk = event.target.closest('[data-bi-bulk]');
    if (bulk) {
      if (bulk.dataset.biBulk === 'select-all') { toggleCollectionAll(); return; }
      if (bulk.disabled) return;
      bulk.disabled = true;
      packCollectionSelected(bulk)
        .catch((error) => setNotice(qualityNote, error && error.message ? error.message : String(error), '打包失败'))
        .finally(() => { bulk.disabled = state.selected.size === 0; });
      return;
    }
    const action = event.target.closest('[data-bi-action]');
    if (action) {
      const name = action.dataset.biAction;
      if (name === 'play') playInPage(action);
      else if (name === 'mp4') downloadMp4(action);
      else if (name === 'dash') downloadDash(action);
      else if (name === 'pack') addCurrentToPack(action);
      else if (name === 'direct') showDirectLinks(action);
      else if (name === 'space') loadUpSpace(action.dataset.mid, action);
    }
  });

  result.addEventListener('change', (event) => {
    const box = event.target.closest('input[data-bi-check]');
    if (!box) return;
    if (box.checked) state.selected.add(box.dataset.biCheck); else state.selected.delete(box.dataset.biCheck);
    updateCollectionUi();
  });

  function toggleCollectionAll() {
    const coll = state.collection;
    if (!coll) return;
    const all = coll.items.length > 0 && state.selected.size === coll.items.length;
    if (all) state.selected.clear();
    else for (const item of coll.items) if (item.bvid) state.selected.add(item.bvid);
    $$('input[data-bi-check]', result).forEach((box) => { box.checked = state.selected.has(box.dataset.biCheck); });
    updateCollectionUi();
  }

  async function loadMoreCollection(button) {
    const coll = state.collection;
    if (!coll) return;
    const nextPage = coll.page + 1;
    const params = new URLSearchParams();
    params.set('kind', coll.kind);
    params.set('page', String(nextPage));
    if (coll.kind === 'season') {
      params.set('season_id', String((coll.meta && coll.meta.season_id) || ''));
      params.set('mid', String((coll.meta && coll.meta.mid) || ''));
      params.set('page_size', '30');
    } else if (coll.kind === 'fav') {
      params.set('media_id', String((coll.meta && coll.meta.media_id) || ''));
    } else if (coll.kind === 'space') {
      params.set('mid', String((coll.meta && coll.meta.mid) || ''));
    } else {
      return;
    }
    setBusy(button, true, '加载中…');
    setNotice(qualityNote, '');
    try {
      const data = await apiJSON('/api/bilibili/collections?' + params.toString());
      const items = Array.isArray(data.items) ? data.items : [];
      const seen = new Set(coll.items.map((item) => item.bvid));
      for (const item of items) {
        if (item.bvid && !seen.has(item.bvid)) { coll.items.push(item); seen.add(item.bvid); }
      }
      coll.page = nextPage;
      coll.total = data.total ? Number(data.total) : Math.max(coll.total, coll.items.length);
      renderCollectionView();
    } catch (error) {
      setNotice(qualityNote, '加载下一页失败：' + (error && error.message ? error.message : String(error)), '加载失败');
      setBusy(button, false);
    }
  }

  if (searchForm) {
    searchForm.addEventListener('submit', (event) => {
      event.preventDefault();
      runBiliSearch(searchInput.value, 1, false);
    });
  }

  if (searchMore) {
    searchMore.addEventListener('click', () => {
      if (!state.search) return;
      searchMore.disabled = true;
      runBiliSearch(state.search.keyword, state.search.page + 1, true).finally(() => { searchMore.disabled = false; });
    });
  }

  if (searchPanel) {
    searchPanel.addEventListener('click', (event) => {
      const open = event.target.closest('[data-bi-search-open]');
      if (open) { openSource(open.dataset.biSearchOpen); return; }
      const pack = event.target.closest('[data-bi-search-pack]');
      if (pack) { packBiliSource(pack.dataset.biSearchPack, pack); }
    });
  }

  extraPanel.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-bi-extra]');
    if (trigger) {
      if (trigger.dataset.biExtra === 'subtitles') loadSubtitles(trigger);
      else if (trigger.dataset.biExtra === 'danmaku') loadDanmaku(trigger);
      return;
    }
    const sub = event.target.closest('[data-bi-sub]');
    if (sub) {
      const item = state.subtitles && state.subtitles[Number(sub.dataset.index)];
      if (!item) return;
      if (sub.dataset.biSub === 'pack') {
        try { addSubtitleToPack(item); } catch (error) { setNotice(subNotice, error.message || String(error), '加入失败'); }
      } else if (sub.dataset.biSub === 'download') {
        downloadSubtitle(item, sub);
      }
      return;
    }
    const dm = event.target.closest('[data-bi-dm]');
    if (dm) {
      if (dm.dataset.biDm === 'pack') {
        try { addDanmakuToPack(); } catch (error) { setNotice(dmNotice, error.message || String(error), '加入失败'); }
      } else if (dm.dataset.biDm === 'download') {
        setBusy(dm, true, '保存中…');
        startTextFileTask({ title: 'B 站弹幕 · ' + state.fileTitle, filename: safeName(state.fileTitle, 'bilibili', 60) + '_弹幕.xml', text: state.danmakuXml })
          .catch((error) => setNotice(dmNotice, error && error.message ? error.message : String(error), '保存失败'))
          .finally(() => setBusy(dm, false));
      }
    }
  });

  video.addEventListener('error', () => {
    if (!video.getAttribute('src')) return;
    setNotice(qualityNote, '视频播放失败：代理链接可能已过期或上游拒绝请求。请重新点「本页播放」获取新的链接。', '播放失败');
  });

  function applyConfig(config) {
    const info = config && config.services ? config.services.bilibili : null;
    if (!info) return;
    if (!state.qnTouched && Number.isFinite(Number(info.defaultQn)) && Number(info.defaultQn) > 0) {
      state.qn = Number(info.defaultQn);
    }
    // 后端 /api/config 的 services.bilibili.unwatermark：false 时隐藏「去水印解析」入口。
    state.unwatermark = info.unwatermark !== false;
    syncChannelEntry();
    if (defaultQnEl) defaultQnEl.textContent = '默认 ' + biliQualityLabel(state.qn);
    if (info.enabled === false) {
      setNotice(notice, 'B 站服务已停用，解析与搜索不可用。', '已停用');
    }
  }

  empty.hidden = false;
  result.hidden = true;
  loading.hidden = true;
  extraPanel.hidden = true;
  playerPanel.hidden = true;
  if (defaultQnEl) defaultQnEl.textContent = '默认 ' + biliQualityLabel(state.qn);

  window.addEventListener('bs-settings-change', applyDownloadModeUI);
  window.addEventListener('bs-download-mode-change', applyDownloadModeUI);
  // 下载方式切换会改变「转发下载 DASH」在 TV 源下的可用性：工具模式是导出 aria2 清单，其余模式是 ZIP 打包。
  window.addEventListener('bs-download-mode-change', () => { applyTvDashGuard(state.play); });
  applyDownloadModeUI();
  return { applyConfig };
}
