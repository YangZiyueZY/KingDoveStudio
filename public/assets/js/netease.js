// 网易云台：解析（单曲 / 歌单 / 专辑 / 自动）、搜索、音质选择、试听与歌词、下载与 ZIP 打包。
import {
  $, $$, esc, apiJSON, toast, safeName, fmtCount, fmtMs, fmtSize, fmtDate, fmtDateTime,
  coverHtml, bindCovers, filenameFromProxy, proxyImg, setNotice, setBusy,
  neteaseLevelMeta, NETEASE_LEVELS, scrollToEl, openLinkDialog, loadModule,
} from './common.js';
import {
  startFileTask, startFilesTask, startZipTask, triggerNativeDownload, pickFileToSave,
  openToolModeDialog, createTaskOperation, isProxyUrlFresh, saveTextAsFile, buildAria2ListText,
} from './downloads.js';
import { addPackItem } from './pack.js';
import {
  getNeteaseSaveFormat, neteaseFormatShort, getDownloadMode, getToolKind,
  getNativeDirect302, applyDownloadModeUI,
} from './settings.js';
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

const LRC_TAG_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

function parseLrc(raw) {
  const out = [];
  if (!raw) return out;
  for (const line of String(raw).split(/\r?\n/)) {
    // 全局匹配迭代器是 Chrome 73 才有的 API：用 exec 循环收集标签，兼容更旧内核。
    const tags = [];
    LRC_TAG_RE.lastIndex = 0;
    let tag = LRC_TAG_RE.exec(line);
    while (tag) {
      tags.push(tag);
      tag = LRC_TAG_RE.exec(line);
    }
    if (!tags.length) continue;
    const content = line.replace(/\[[^\]]*\]/g, '').trim();
    if (!content) continue;
    for (const match of tags) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      let frac = match[3] ? Number(match[3]) : 0;
      if (match[3]) {
        if (match[3].length === 2) frac *= 10;
        else if (match[3].length === 1) frac *= 100;
      }
      out.push({ time: minutes * 60 + seconds + frac / 1000, text: content });
    }
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

function mergeLyrics(origin, trans) {
  const exact = new Map();
  for (const line of trans) {
    const key = Math.round(line.time * 100);
    if (!exact.has(key)) exact.set(key, line.text);
  }
  return origin.map((line) => {
    let matched = exact.get(Math.round(line.time * 100)) || '';
    if (!matched && trans.length) {
      let best = '';
      let diff = 0.35;
      for (const item of trans) {
        const delta = Math.abs(item.time - line.time);
        if (delta < diff) { diff = delta; best = item.text; }
      }
      matched = best;
    }
    return { time: line.time, text: line.text, trans: matched };
  });
}

function lyricFileText(lyric) {
  if (!lyric) return '';
  const lrc = String(lyric.lrc || '').trim();
  if (!lrc) return '';
  const tlyric = lyric.tlyric ? String(lyric.tlyric).trim() : '';
  return lrc + (tlyric ? '\n\n' + tlyric : '') + '\n';
}

function stemOf(fileName) {
  return String(fileName || '').replace(/\.[A-Za-z0-9]{1,6}$/, '');
}

function audioExtOf(type, proxyUrl) {
  const t = String(type || '').toLowerCase();
  if (/^(mp3|flac|m4a|mp4|aac|ogg|wav)$/.test(t)) return t;
  const m = /\.([A-Za-z0-9]{1,6})$/.exec(filenameFromProxy(proxyUrl) || '');
  return m ? m[1].toLowerCase() : 'mp3';
}

function cleanTrackBase(song) {
  return safeName(song && song.name, 'song') + ' - ' + safeName((song && song.artists) || '未知歌手', '未知歌手');
}


// 网易云取流重试上下文：无上游直链时回退同源签名 proxyUrl（重签用）。
function proxyAbsolute(proxyUrl) {
  try { return new URL(proxyUrl, location.origin).href; } catch (e) { return proxyUrl || ''; }
}

// 把 fetchSongUrl / fetchNeteaseUrls 的结果组装成 aria2 任务项（优先上游 data.url + Referer，避免签名链接 2h 过期）。
function buildNeteaseAriaTask(song, data, index, folder, extHint) {
  const ext = audioExtOf((data && data.type) || '', (data && data.proxyUrl) || '');
  const sourceExt = extHint || ext;
  const no = String(index || 1).padStart(2, '0');
  const out = (index ? no + '-' : '') + cleanTrackBase(song) + '.' + sourceExt;
  const upstream = (data && (data.url || data.baseUrl)) || '';
  const useUpstream = /^https?:\/\//i.test(upstream);
  return {
    url: useUpstream ? upstream : ((data && data.proxyUrl) || ''),
    name: out,
    out,
    dir: safeName(folder || '网易云音乐', '网易云音乐', 70),
    referer: 'https://music.163.com/',
    isProxy: !useUpstream,
  };
}

function reportApiFailure(service, action, error, tracker) {
  try {
    const info = { httpStatus: error && error.status ? error.status : 0, bizCode: (error && error.code) || '', targetHost: 'music.163.com' };
    if (tracker && typeof tracker.fail === 'function') {
      tracker.fail(error, Object.assign({ stage: action }, info));
    } else if (typeof window !== 'undefined' && window.BSReport && typeof window.BSReport.sendEvent === 'function') {
      const isTypeOrRefError = error && (error.name === 'TypeError' || error.name === 'ReferenceError' || error.name === 'SyntaxError');
      window.BSReport.sendEvent({
        category: isTypeOrRefError ? 'exception' : 'api_error', severity: 'error', outcome: 'failed', kind: isTypeOrRefError ? 'js' : 'manual',
        message: String(error && error.message ? error.message : error).slice(0, 240),
        stack: error && error.stack ? String(error.stack).slice(0, 1200) : '',
        stage: action, service, action, httpStatus: info.httpStatus, bizCode: info.bizCode, targetHost: info.targetHost,
      });
    }
  } catch (e) { /* 忽略 */ }
}

function audioTagOf(song, lyric, fallbackCover) {
  const cover = (song && song.picUrl) || fallbackCover || '';
  return {
    title: String((song && song.name) || ''),
    artist: String((song && song.artists) || '未知歌手'),
    album: String((song && song.album) || ''),
    lyrics: lyricFileText(lyric),
    coverUrl: cover ? proxyImg(cover) : '',
  };
}

// 转发下载的保存格式：默认 original 不改格式；源文件已经是目标格式时直接原样保存。
function resolveNeteaseTarget(sourceExt, saveFormat) {
  const source = String(sourceExt || 'mp3').toLowerCase();
  const setting = String(saveFormat || 'original');
  if (setting === 'original' || setting === source) return { ext: source, convert: false, format: 'original', sourceExt: source };
  return { ext: setting, convert: true, format: setting, sourceExt: source };
}

// 在下载任务里交给 downloads.js 调用：拿到源音频 Blob 后转成目标格式。
// 转换器按需加载，默认原始格式时不会加载。
function conversionTransform(sourceType, targetFormat, tag) {
  return async (sourceBlob, { signal } = {}) => {
    const { convertAudioBlob } = await loadModule('/assets/vendor/audio-convert.js');
    return convertAudioBlob({ sourceBlob, sourceType, targetFormat, tag, signal });
  };
}

function looksLikeSource(text) {
  const value = String(text || '').trim();
  if (/^\d+$/.test(value)) return true;
  if (/^(https?:)?\/\//i.test(value)) return true;
  if (/(music\.163\.com|163cn\.tv|y\.music\.163\.com)/i.test(value)) return true;
  if (/(song\?id=|playlist\?id=|album\?id=|program\?id=)/i.test(value)) return true;
  return false;
}

const NETEASE_SEARCH_TYPES = [
  { value: 'all', label: '综合', limit: 20 },
  { value: 'song', label: '单曲', limit: 100 },
  { value: 'album', label: '专辑', limit: 30 },
  { value: 'playlist', label: '歌单', limit: 30 },
];

function neteaseSearchMeta(type) {
  for (const item of NETEASE_SEARCH_TYPES) {
    if (item.value === type) return item;
  }
  return null;
}

function neteaseSearchLabel(type) {
  const meta = neteaseSearchMeta(type);
  return meta ? meta.label : NETEASE_SEARCH_TYPES[0].label;
}

function neteaseSearchLimit(type) {
  const meta = neteaseSearchMeta(type);
  return meta ? meta.limit : NETEASE_SEARCH_TYPES[0].limit;
}

// 响应里的 type（新版接口）优先；缺失或未知时回退到本次请求的 type，再回退「综合」。
function neteaseSearchType(value, fallback) {
  const meta = neteaseSearchMeta(value) || neteaseSearchMeta(fallback);
  return meta ? meta.value : NETEASE_SEARCH_TYPES[0].value;
}

export function initNetease() {
  const root = document.getElementById('view-netease');
  if (!root) return { applyConfig() {} };

  const form = document.getElementById('ne-form');
  const input = document.getElementById('ne-input');
  const parseBtn = document.getElementById('ne-parse-btn');
  const searchBtn = document.getElementById('ne-search-btn');
  const levelSelect = document.getElementById('ne-level');
  const notice = document.getElementById('ne-notice');
  const formatValue = document.getElementById('ne-format-value');
  const updateFormatHint = () => { if (formatValue) formatValue.textContent = neteaseFormatShort(getNeteaseSaveFormat()); };
  updateFormatHint();
  window.addEventListener('bs-settings-change', updateFormatHint);
  const loading = document.getElementById('ne-loading');
  const empty = document.getElementById('ne-empty');
  const result = document.getElementById('ne-result');
  const previewPanel = document.getElementById('ne-preview');
  const audio = document.getElementById('ne-audio');
  const previewState = document.getElementById('ne-preview-state');
  const nowCover = document.getElementById('ne-now-cover');
  const nowTitle = document.getElementById('ne-now-title');
  const nowMeta = document.getElementById('ne-now-meta');
  const audioNotice = document.getElementById('ne-audio-notice');
  const lyricsBox = document.getElementById('ne-lyrics-box');
  const lyricsMeta = document.getElementById('ne-lyrics-meta');
  const lyricsText = document.getElementById('ne-lyrics-text');
  const transBtn = document.getElementById('ne-trans-toggle');
  const nowSlot = document.getElementById('ne-now-slot');
  const playBtn = document.getElementById('ne-play');
  const prevBtn = document.getElementById('ne-prev');
  const nextBtn = document.getElementById('ne-next');
  const playIcon = playBtn.querySelector('.bs-icon-play');
  const pauseIcon = playBtn.querySelector('.bs-icon-pause');
  const progressInput = document.getElementById('ne-progress');
  const progressFill = document.getElementById('ne-progress-fill');
  const progressThumb = document.getElementById('ne-progress-thumb');
  const currentLabel = document.getElementById('ne-current');
  const durationLabel = document.getElementById('ne-duration');
  const volumeInput = document.getElementById('ne-volume');
  const volumeFill = document.getElementById('ne-volume-fill');
  const volumeThumb = document.getElementById('ne-volume-thumb');
  const volumeVal = document.getElementById('ne-volume-val');
  const muteBtn = document.getElementById('ne-mute');
  const volOnIcon = muteBtn.querySelector('.bs-icon-vol-on');
  const volOffIcon = muteBtn.querySelector('.bs-icon-vol-off');
  const playModeInputs = Array.from(root.querySelectorAll('input[name="ne-play-mode"]'));

  const state = {
    mode: 'idle',
    song: null,
    playlist: null,
    album: null,
    tracks: [],
    selected: new Set(),
    songsById: new Map(),
    level: 'lossless',
    seq: 0,
    playSeq: 0,
    lyricSeq: 0,
    currentSongId: 0,
    playMode: 'sequence',
    shuffleHistory: [],
    durationFallback: 0,
    lyrics: [],
    lyricIndex: -1,
    urlCache: new Map(),
  };

  function initLevels(defaultLevel) {
    levelSelect.innerHTML = NETEASE_LEVELS.map((item) => {
      const suffix = item.tier === 'vip' ? '（VIP）' : (item.tier === 'svip' ? '（SVIP）' : '');
      return '<option value="' + item.value + '">' + esc(item.label + suffix) + '</option>';
    }).join('');
    let saved = '';
    try { saved = localStorage.getItem('bs-ne-level') || ''; } catch (error) { /* 无存储权限 */ }
    const wanted = NETEASE_LEVELS.some((item) => item.value === saved)
      ? saved
      : (NETEASE_LEVELS.some((item) => item.value === defaultLevel) ? defaultLevel : 'lossless');
    levelSelect.value = wanted;
    state.level = levelSelect.value;
  }

  function getKind() {
    const checked = form.querySelector('input[name="ne-kind"]:checked');
    return checked ? checked.value : '';
  }

  function getSearchType() {
    const checked = form.querySelector('input[name="ne-search-type"]:checked');
    return checked ? neteaseSearchType(checked.value, '') : NETEASE_SEARCH_TYPES[0].value;
  }

  function showLoading(label) {
    setNotice(notice, '');
    loading.hidden = false;
    const labelEl = loading.querySelector('[data-loading-label]');
    if (labelEl) labelEl.textContent = label;
    empty.hidden = true;
    result.hidden = true;
    result.innerHTML = '';
    root.setAttribute('aria-busy', 'true');
  }

  function showResult(html) {
    loading.hidden = true;
    empty.hidden = true;
    result.innerHTML = html;
    result.hidden = false;
    bindCovers(result);
    root.setAttribute('aria-busy', 'false');
    const rect = result.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    if (rect.top > vh - 200) scrollToEl(result, 'start');
    syncPlayerControls();
  }

  function showFailure(message) {
    loading.hidden = true;
    result.hidden = true;
    result.innerHTML = '';
    empty.textContent = message;
    empty.hidden = false;
    root.setAttribute('aria-busy', 'false');
  }

  function trackRow(song, index, checkable) {
    const no = String(index + 1).padStart(2, '0');
    const artist = song.artists || '未知歌手';
    return '<li class="bs-track' + (checkable ? ' is-checkable' : '') + '">' +
      (checkable ? '<label class="bs-check-wrap"><input class="bs-check" type="checkbox" data-ne-check="' + esc(song.id) + '" aria-label="选择 ' + esc(song.name) + '" /></label>' : '') +
      '<span class="bs-track-no ef-field">' + no + '</span>' +
      '<div class="bs-track-main"><span class="bs-track-name">' + esc(song.name) + '</span><span class="bs-track-sub ef-field">' + esc(artist) + (song.album ? ' / ' + esc(song.album) : '') + '</span></div>' +
      '<span class="bs-track-dur ef-field">' + esc(fmtMs(song.duration)) + '</span>' +
      '<div class="bs-track-acts">' +
        '<button class="ef-btn small" type="button" data-ne-action="play" data-id="' + esc(song.id) + '" title="在当前页面播放（自绘播放器）">试听</button>' +
        '<button class="ef-btn small" type="button" data-ne-action="download" data-id="' + esc(song.id) + '" title="优先 302 直连下载，失败自动回退 /api/proxy；并把封面/歌词写入音频元数据">转发下载</button>' +
        '<button class="ef-btn small" type="button" data-ne-action="direct" data-id="' + esc(song.id) + '" title="查看上游直链，可复制或直接打开">直链</button>' +
        '<button class="ef-btn small" type="button" data-ne-action="pack" data-id="' + esc(song.id) + '">加入打包</button>' +
      '</div>' +
    '</li>';
  }

  function updateSelectionUi() {
    const countEl = document.getElementById('ne-selected-count');
    if (!countEl) return;
    const total = state.tracks.length;
    countEl.textContent = '已选 ' + state.selected.size + ' / ' + total + ' 首';
    const disabled = state.selected.size === 0;
    $$('[data-ne-bulk="zip"], [data-ne-bulk="download"]', result).forEach((button) => { button.disabled = disabled || getDownloadMode() === 'native'; });
    if (getDownloadMode() !== 'native') applyDownloadModeUI();
    const allBtn = $('[data-ne-bulk="select-all"]', result);
    if (allBtn) allBtn.textContent = total > 0 && state.selected.size === total ? '取消全选' : '全选';
  }

  function renderSong(song) {
    state.mode = 'song';
    state.song = song;
    state.playlist = null;
    state.album = null;
    state.tracks = [song];
    state.shuffleHistory = [];
    state.selected = new Set();
    state.songsById = new Map([[Number(song.id), song]]);
    const meta = neteaseLevelMeta(state.level);
    const isProgram = song.source === 'program';
    const originalUrl = isProgram && song.programId
      ? 'https://music.163.com/program?id=' + encodeURIComponent(song.programId)
      : 'https://music.163.com/song?id=' + encodeURIComponent(song.id);
    const html = '<section class="ef-panel bs-song-panel" aria-labelledby="ne-song-title">' +
      '<h2 id="ne-song-title"><span class="ef-pair"><span class="ef-eyebrow">' + (isProgram ? 'Voice' : 'Track') + '</span><span>' + (isProgram ? '声音' : '单曲') + '</span></span><span class="ef-field">' + (isProgram && song.programId ? 'PROGRAM ' + esc(song.programId) : 'ID ' + esc(song.id)) + '</span></h2>' +
      '<div class="bs-song">' +
        coverHtml(song.picUrl, 'bs-cover-song') +
        '<div class="bs-song-info">' +
          '<h3 class="bs-song-name">' + esc(song.name) + '</h3>' +
          '<ul class="ef-facts ef-field"><li>' + esc(song.artists || '未知歌手') + '</li><li>' + esc((isProgram ? '电台：' : '') + (song.album || '未知专辑')) + '</li><li>' + esc(fmtMs(song.duration)) + '</li><li>所选音质 ' + esc(meta.label) + '</li></ul>' +
          '<p class="ef-actions">' +
            '<button class="ef-btn go" type="button" data-ne-action="play" data-id="' + esc(song.id) + '" title="在当前页面播放（自绘播放器）">试听</button>' +
            '<button class="ef-btn" type="button" data-ne-action="download" data-id="' + esc(song.id) + '" title="优先 302 直连下载，失败自动回退 /api/proxy；并把封面/歌词写入音频元数据">转发下载</button>' +
            '<button class="ef-btn" type="button" data-ne-action="zip" data-id="' + esc(song.id) + '" title="打包本曲为 ZIP，包含歌词与封面（若可用）">ZIP（含封面/歌词）</button>' +
            '<button class="ef-btn" type="button" data-ne-action="direct" data-id="' + esc(song.id) + '" title="查看上游直链，可复制或直接打开">直链</button>' +
            '<button class="ef-btn" type="button" data-ne-action="pack" data-id="' + esc(song.id) + '">加入打包</button>' +
            '<a class="ef-btn small" href="' + esc(originalUrl) + '" target="_blank" rel="noopener noreferrer">网易云原页</a>' +
          '</p>' +
        '</div>' +
      '</div>' +
    '</section>';
    showResult(html);
  }

  function renderCollection(kind, data) {
    const isPlaylist = kind === 'playlist';
    const tracks = (isPlaylist ? data.tracks : data.songs) || [];
    state.mode = kind;
    state.song = null;
    state.playlist = isPlaylist ? data : null;
    state.album = isPlaylist ? null : data;
    state.tracks = tracks;
    state.shuffleHistory = [];
    state.selected = new Set();
    state.songsById = new Map(tracks.map((song) => [Number(song.id), song]));
    const name = data.name || (isPlaylist ? '未命名歌单' : '未命名专辑');
    const desc = String(data.description || '').trim();
    const facts = [];
    facts.push(isPlaylist ? '创建者 ' + (data.creator || '—') : '歌手 ' + (data.artist || '—'));
    facts.push(isPlaylist
      ? '歌单标注 ' + fmtCount(data.trackCount || tracks.length) + ' 首 / 实际返回 ' + tracks.length + ' 首'
      : '专辑曲目 ' + tracks.length + ' 首');
    if (!isPlaylist && data.publishTime) facts.push('发行 ' + fmtDate(data.publishTime));
    let descHtml = '';
    if (desc) {
      descHtml = desc.length > 110
        ? '<details class="bs-desc-box"><summary>简介（' + desc.length + ' 字）</summary><p class="bs-desc">' + esc(desc) + '</p></details>'
        : '<p class="bs-desc">' + esc(desc) + '</p>';
    }
    const coverUrl = data.cover || (tracks[0] && tracks[0].picUrl) || '';
    const html = '<section class="ef-panel bs-coll" aria-labelledby="ne-coll-title">' +
      '<h2 id="ne-coll-title"><span class="ef-pair"><span class="ef-eyebrow">' + (isPlaylist ? 'Playlist' : 'Album') + '</span><span>' + (isPlaylist ? '歌单' : '专辑') + '</span></span><span class="ef-field">ID ' + esc(data.id) + '</span></h2>' +
      '<div class="bs-coll-head">' +
        coverHtml(coverUrl, 'bs-cover-lg') +
        '<div class="bs-coll-info">' +
          '<h3 class="bs-coll-name">' + esc(name) + '</h3>' +
          '<ul class="ef-facts ef-field">' + facts.map((fact) => '<li>' + esc(fact) + '</li>').join('') + '</ul>' +
          descHtml +
          '<p class="ef-actions">' +
            '<button class="ef-btn go" type="button" data-ne-bulk="zip" disabled title="打包为 ZIP；音频条目优先 302 直连，失败自动回退 /api/proxy；歌词与封面作为独立文件放进压缩包">ZIP 打包选中</button>' +
            '<button class="ef-btn" type="button" data-ne-bulk="download" disabled title="逐个保存音频（优先 302 直连，失败自动回退 /api/proxy）；封面与歌词写入音频元数据（MP3/FLAC）">逐文件下载选中</button>' +
            '<button class="ef-btn small" type="button" data-ne-bulk="select-all">全选</button>' +
            '<span class="ef-field bs-selected" id="ne-selected-count" role="status">已选 0 / ' + tracks.length + ' 首</span>' +
          '</p>' +
        '</div>' +
      '</div>' +
      (tracks.length
        ? '<ul class="bs-track-list">' + tracks.map((song, index) => trackRow(song, index, true)).join('') + '</ul>'
        : '<p class="ef-empty">这个' + (isPlaylist ? '歌单' : '专辑') + '没有返回可解析的曲目，可能全部无版权或需要会员。</p>') +
    '</section>';
    showResult(html);
    updateSelectionUi();
    applyDownloadModeUI();
  }

  function searchBlockHtml(eyebrow, label, count, bodyHtml) {
    return '<div class="bs-search-block"><h3 class="bs-subhead"><span class="ef-pair"><span class="ef-eyebrow">' + eyebrow + '</span><span>' + label + '</span></span><span class="ef-field">' + count + '</span></h3>' + bodyHtml + '</div>';
  }

  function albumRowHtml(album) {
    const facts = [];
    if (album.artist) facts.push(album.artist);
    if (album.songCount) facts.push(album.songCount + ' 首');
    if (album.company) facts.push(album.company);
    if (album.publishTime) facts.push(fmtDate(album.publishTime));
    return '<li class="bs-vrow is-plain">' +
      coverHtml(album.cover, 'bs-cover-thumb') +
      '<div class="bs-vrow-main"><span class="bs-vrow-title">' + esc(album.name || '未命名专辑') + '</span><span class="ef-field">' + esc(facts.join(' / ')) + '</span></div>' +
      '<div class="bs-vrow-acts"><button class="ef-btn small" type="button" data-ne-open="album" data-ne-id="' + esc(album.id) + '" aria-label="查看专辑：' + esc(album.name || '未命名专辑') + '" title="打开专辑并载入曲目">查看专辑</button></div>' +
    '</li>';
  }

  function playlistRowHtml(playlist) {
    const facts = [];
    if (playlist.creator) facts.push('创建者 ' + playlist.creator);
    if (playlist.trackCount) facts.push(playlist.trackCount + ' 首');
    if (playlist.playCount) facts.push('播放 ' + fmtCount(playlist.playCount));
    return '<li class="bs-vrow is-plain">' +
      coverHtml(playlist.cover, 'bs-cover-thumb') +
      '<div class="bs-vrow-main"><span class="bs-vrow-title">' + esc(playlist.name || '未命名歌单') + '</span><span class="ef-field">' + esc(facts.join(' / ')) + '</span></div>' +
      '<div class="bs-vrow-acts"><button class="ef-btn small" type="button" data-ne-open="playlist" data-ne-id="' + esc(playlist.id) + '" aria-label="查看歌单：' + esc(playlist.name || '未命名歌单') + '" title="打开歌单并载入曲目">查看歌单</button></div>' +
    '</li>';
  }

  function renderSearch(keyword, data, fallbackType) {
    const payload = data && typeof data === 'object' ? data : {};
    const songs = (Array.isArray(payload.songs) ? payload.songs : []).filter((song) => song && Number(song.id) > 0);
    const albums = (Array.isArray(payload.albums) ? payload.albums : []).filter((album) => album && Number(album.id) > 0);
    const playlists = (Array.isArray(payload.playlists) ? payload.playlists : []).filter((playlist) => playlist && Number(playlist.id) > 0);
    const searchType = neteaseSearchType(payload.type, fallbackType);
    state.mode = 'search';
    state.song = null;
    state.playlist = null;
    state.album = null;
    state.tracks = songs;
    state.shuffleHistory = [];
    state.selected = new Set();
    state.songsById = new Map(songs.map((song) => [Number(song.id), song]));
    if (!songs.length && !albums.length && !playlists.length) {
      const label = neteaseSearchLabel(searchType);
      const scope = searchType === 'all' ? '歌曲、专辑或歌单' : label;
      showResult('<section class="ef-panel"><h2><span class="ef-pair"><span class="ef-eyebrow">Search</span><span>搜索结果</span></span><span class="ef-field">' + esc(label) + '</span></h2><p class="ef-empty">没有找到与「' + esc(keyword) + '」相关的' + esc(scope) + '。换个关键词或切换搜索类型试试。</p></section>');
      return;
    }
    const blocks = [];
    if (songs.length) {
      blocks.push(searchBlockHtml('Tracks', '单曲', songs.length + ' 首',
        '<ul class="bs-track-list">' + songs.map((song, index) => trackRow(song, index, false)).join('') + '</ul>'));
    }
    if (albums.length) {
      blocks.push(searchBlockHtml('Albums', '专辑', albums.length + ' 张',
        '<ul class="bs-vlist">' + albums.map(albumRowHtml).join('') + '</ul>'));
    }
    if (playlists.length) {
      blocks.push(searchBlockHtml('Playlists', '歌单', playlists.length + ' 个',
        '<ul class="bs-vlist">' + playlists.map(playlistRowHtml).join('') + '</ul>'));
    }
    showResult('<section class="ef-panel" aria-labelledby="ne-search-title"><h2 id="ne-search-title"><span class="ef-pair"><span class="ef-eyebrow">Search</span><span>搜索结果</span></span><span class="ef-field">' + esc(keyword) + '</span></h2>' +
      blocks.join('') +
    '</section>');
  }

  async function runParse(source, kind) {
    const seq = ++state.seq;
    setNotice(notice, '');
    setBusy(parseBtn, true, '解析中…');
    showLoading('正在解析网易云链接…');
    try {
      const body = { source };
      if (kind) body.kind = kind;
      const data = await apiJSON('/api/netease/parse', { method: 'POST', body });
      if (seq !== state.seq) return;
      loading.hidden = true;
      root.setAttribute('aria-busy', 'false');
      if (data && data.kind === 'song' && data.song) renderSong(data.song);
      else if (data && data.kind === 'playlist' && data.playlist) renderCollection('playlist', data.playlist);
      else if (data && data.kind === 'album' && data.album) renderCollection('album', data.album);
      else throw new Error('接口没有返回可显示的解析结果');
    } catch (error) {
      if (seq !== state.seq) return;
      const message = error && error.message ? error.message : String(error);
      setNotice(notice, message, '解析失败');
      showFailure('解析失败：' + message);
      reportApiFailure('netease', 'parse', error, null);
    } finally {
      if (seq === state.seq) {
        setBusy(parseBtn, false);
        loading.hidden = true;
        root.setAttribute('aria-busy', 'false');
      }
    }
  }

  async function runSearch(keyword) {
    const seq = ++state.seq;
    const type = getSearchType();
    const limit = neteaseSearchLimit(type);
    setNotice(notice, '');
    setBusy(searchBtn, true, '搜索中…');
    showLoading(type === 'all' ? '正在搜索歌曲、专辑与歌单…' : ('正在搜索' + neteaseSearchLabel(type) + '…'));
    try {
      const data = await apiJSON('/api/netease/search', { method: 'POST', body: { keywords: keyword, limit: limit, type: type } });
      if (seq !== state.seq) return;
      loading.hidden = true;
      root.setAttribute('aria-busy', 'false');
      renderSearch(keyword, data, type);
    } catch (error) {
      if (seq !== state.seq) return;
      const message = error && error.message ? error.message : String(error);
      setNotice(notice, message, '搜索失败');
      showFailure('搜索失败：' + message);
      reportApiFailure('netease', 'search', error, null);
    } finally {
      if (seq === state.seq) {
        setBusy(searchBtn, false);
        loading.hidden = true;
        root.setAttribute('aria-busy', 'false');
      }
    }
  }

  // 歌曲播放地址缓存（同一首歌 + 同一音质 5 分钟内复用，避免重复请求上游）。
  async function fetchSongUrl(song) {
    const key = Number(song.id) + ':' + state.level;
    const cached = state.urlCache.get(key);
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.data;
    const data = await apiJSON('/api/netease/url', { method: 'POST', body: { id: song.id, level: state.level, filename: song.name + ' - ' + song.artists } });
    if (data) state.urlCache.set(key, { at: Date.now(), data });
    return data;
  }

  // 请求音质与上游实际返回不同（例如没有黑胶 SVIP，或曲目没有该档音源）时，给出明确解释。
  function qualityFallbackNote(data) {
    const requested = String(state.level || '');
    const actual = String((data && data.level) || requested);
    if (!data || !requested || actual === requested) return '';
    const requestedLabel = neteaseLevelMeta(requested).label;
    const actualLabel = data.qualityLabel || neteaseLevelMeta(actual).label;
    return '请求音质「' + requestedLabel + '」，上游实际返回「' + actualLabel + '」；超清母带 / 沉浸环绕声 / 杜比全景声需要黑胶 SVIP，且曲目本身要有对应音源。';
  }

  // 「直链」：把上游地址（data.url）与 Worker 转发地址一起摆出来，让用户自己选。
  async function openSongDirect(song, button) {
    if (!song) return;
    setBusy(button, true, '获取中…');
    try {
      const data = await fetchSongUrl(song);
      if (!data || !data.url) throw new Error('该歌曲暂无可用直链（可能无版权或当前音质需要会员）');
      const actualLevel = String(data.level || state.level);
      const requestedLabel = neteaseLevelMeta(state.level).label;
      const actualLabel = data.qualityLabel || neteaseLevelMeta(actualLevel).label;
      const downgraded = actualLevel !== String(state.level);
      const downgradeNote = qualityFallbackNote(data);
      const links = [{
        label: '上游直链 · ' + actualLabel + (downgraded ? '（实际；请求 ' + requestedLabel + '）' : '') + (data.type ? ' · ' + String(data.type).toUpperCase() : ''),
        url: data.url,
        note: data.size ? fmtSize(data.size) : '',
      }];
      if (data.proxyUrl) {
        links.push({ label: 'Worker 转发（推荐）', url: new URL(data.proxyUrl, location.origin).href, note: '走 /api/proxy，支持进度、取消与保存位置' });
      }
      if (downgradeNote) setNotice(notice, downgradeNote, '音质降级');
      openLinkDialog({
        eyebrow: 'Direct link',
        title: song.name + ' - ' + (song.artists || '未知歌手'),
        desc: '直链是网易云上游地址，不经过本站代理，可能受 Referer / IP / 时效限制而失效；失败时请关闭本窗口改用「转发下载」。ZIP 打包中的音频条目同样优先 302 直连、失败回退 Worker 转发，不再强制全走代理。' + (downgradeNote ? ' ' + downgradeNote : ''),
        links,
      });
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      setNotice(notice, message, '直链');
      toast('获取直链失败：' + message, 2800);
    } finally {
      setBusy(button, false);
    }
  }

  async function addSongToPack(song, button) {
    if (!song) return;
    setBusy(button, true, '加入中…');
    try {
      const data = await fetchSongUrl(song);
      if (!data || !data.proxyUrl) throw new Error('该歌曲暂无可用音源（可能无版权或当前音质需要会员）');
      const includeExtras = extrasEnabled();
      const fileName = cleanTrackBase(song) + '.' + audioExtOf(data.type, data.proxyUrl);
      const entries = [{ name: '网易云音乐/' + fileName, url: data.proxyUrl, directUrl: data.directUrl || '', size: Number(data.size) || 0 }];
      if (includeExtras) {
        const stem = stemOf(fileName);
        if (song.picUrl) entries.push({ name: '网易云音乐/covers/' + stem + '.jpg', url: proxyImg(song.picUrl), size: 0, optional: true });
        try {
          const lyricData = await apiJSON('/api/netease/lyric?id=' + encodeURIComponent(song.id));
          const lyricText = lyricFileText(lyricData);
          if (lyricText) entries.push({ name: '网易云音乐/' + stem + '.lrc', text: lyricText });
        } catch (error) {
          /* 歌词是附加内容，失败不影响加入打包 */
        }
      }
      addPackItem({
        key: 'ne:' + song.id,
        service: 'netease',
        title: song.name + ' - ' + (song.artists || '未知歌手'),
        source: { id: song.id, level: state.level },
        entries,
        note: [
          '来源：https://music.163.com/song?id=' + song.id,
          '歌手：' + (song.artists || '未知') + ' / 专辑：' + (song.album || '未知'),
          '音质：' + (data.qualityLabel || neteaseLevelMeta(state.level).label),
          includeExtras ? '附带：歌词/封面（若可用）' : '附带：未包含歌词/封面（已关闭「附带封面与歌词」）',
          '添加时间：' + fmtDateTime(new Date()),
        ].join('\n'),
      });
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      setNotice(notice, message, '加入失败');
      toast('加入打包失败：' + message, 2800);
    } finally {
      setBusy(button, false);
    }
  }

  async function downloadSong(song, button) {
    if (!song) return;
    const mode = getDownloadMode();
    const tracker = createOperation({ service: 'netease', action: 'download_song', workId: String(song.id) });

    // 下载工具模式：IDM 直接触发原生 attachment（由 IDM 扩展接管）；aria2 打开工具任务面板。
    if (mode === 'tool') {
      const toolKind = getToolKind();
      if (toolKind === 'idm') {
        setBusy(button, true, '发起原生下载…');
        try {
          // 先用缓存 URL 同步触发；没有缓存则先异步取一次，再弹工具面板让用户真实点击同步触发（防丢手势）。
          const cached = peekCachedSongUrl(song);
          if (cached && cached.proxyUrl && isProxyUrlFresh(cached.proxyUrl, 90)) {
            const url = getNativeDirect302() && cached.directUrl ? cached.directUrl : cached.proxyUrl;
            triggerNativeDownload(url, cleanTrackBase(song) + '.' + audioExtOf(cached.type, cached.proxyUrl));
            toast('已发起浏览器下载，若已安装 IDM 集成扩展将由 IDM 接管；若未接管请检查扩展', 4200);
            tracker.succeed({ stage: 'idm-trigger' });
          } else {
            const data = await fetchSongUrl(song);
            if (!data || !data.proxyUrl) throw new Error('该歌曲暂无可用音源（可能无版权或当前音质需要会员）');
            openToolModeDialog({
              kind: 'idm',
              title: 'IDM 接管下载 · ' + song.name,
              idmUrl: data.proxyUrl,
              idmFilename: filenameFromProxy(data.proxyUrl) || (cleanTrackBase(song) + '.' + audioExtOf(data.type, data.proxyUrl)),
              idmNote: '点击「新窗口原生触发下载」即可同步发起浏览器原生 attachment 下载，交由 IDM Integration Module 接管。若浏览器自己下载而未弹出 IDM，请点击官方教程检查扩展。',
            });
            tracker.succeed({ stage: 'idm-dialog' });
          }
        } catch (error) {
          reportApiFailure('netease', 'download_song_idm', error, tracker);
          setNotice(notice, error && error.message ? error.message : String(error), '下载失败');
        } finally { setBusy(button, false); }
        return;
      }
      // aria2 偏好：拉取直链后打开工具面板
      setBusy(button, true, '解析直链…');
      try {
        const data = await fetchSongUrl(song);
        if (!data || (!data.url && !data.proxyUrl)) throw new Error('该歌曲暂无可用音源（可能无版权或当前音质需要会员）');
        const item = buildNeteaseAriaTask(song, data, 0, '网易云单曲', '');
        openToolModeDialog({
          kind: 'aria2',
          title: 'aria2 下载 · ' + song.name + ' - ' + (song.artists || '未知歌手'),
          tasks: [item],
          dir: item.dir,
          referer: 'https://music.163.com/',
          filename: safeName(cleanTrackBase(song), 'netease') + '-aria2.txt',
          intro: '上游直链配合 Referer: https://music.163.com/ 下载（若只有代理链接则回退本站签名链接）。单曲「复制直链（供 IDM/aria2 新建任务）」可直接粘贴到下载工具。',
        });
        tracker.succeed({ stage: 'aria2-dialog' });
      } catch (error) {
        reportApiFailure('netease', 'download_song_aria2', error, tracker);
        setNotice(notice, error && error.message ? error.message : String(error), '获取失败');
      } finally { setBusy(button, false); }
      return;
    }

    // 默认模式 & 兼容模式：若 auto 模式且有 showSaveFilePicker，在用户手势同步栈内先弹出保存位置选择！
    const saveFormat = getNeteaseSaveFormat();
    const guessedTargetExt = mode === 'native' ? '' : getNeteaseSaveFormat();
    const levelDefaultExt = state.level === 'lossless' || state.level === 'hires' ? 'flac' : 'mp3';
    const guessedExt = guessedTargetExt && guessedTargetExt !== 'original' ? guessedTargetExt : levelDefaultExt;
    const guessedFilename = cleanTrackBase(song) + '.' + guessedExt;
    let prePicked = null;
    if (mode === 'auto' && typeof window.showSaveFilePicker === 'function') {
      prePicked = pickFileToSave(guessedFilename);
    }

    setBusy(button, true, '获取中…');
    try {
      let earlyPicked = null;
      if (prePicked) {
        earlyPicked = await prePicked;
        if (!earlyPicked) { setBusy(button, false); return; }
      }
      const data = await fetchSongUrl(song);
      if (!data || !data.proxyUrl) throw new Error('该歌曲暂无可用音源（可能无版权或当前音质需要会员）');
      const sourceExt = audioExtOf(data.type, data.proxyUrl);
      const target = resolveNeteaseTarget(sourceExt, mode === 'native' ? 'original' : saveFormat);
      let pickedToUse = prePicked || null;
      // 预估扩展名与实际目标扩展名不一致（如请求无损降级成了 mp3）：在拿到结果后重弹一次精确名称。
      if (earlyPicked && earlyPicked.filename && !earlyPicked.filename.toLowerCase().endsWith('.' + target.ext)) {
        const freshName = cleanTrackBase(song) + '.' + target.ext;
        pickedToUse = earlyPicked.mode === 'fs' ? pickFileToSave(freshName) : prePicked;
      }
      const lyrics = mode === 'native' ? new Map() : await fetchNeteaseLyrics([song.id]);
      const lyric = lyrics.get(Number(song.id)) || null;
      const fallbackCover = (state.album && state.album.cover) || (state.playlist && state.playlist.cover) || '';
      const filename = cleanTrackBase(song) + '.' + target.ext;
      const tag = mode === 'native' ? null : audioTagOf(song, lyric, fallbackCover);
      const downgradeNote = qualityFallbackNote(data);
      setNotice(notice, mode === 'native' && target.convert ? '浏览器兼容模式将保存原始音源，不进行格式转换与歌词封面写入。' : downgradeNote, mode === 'native' ? '兼容模式' : (downgradeNote ? '音质降级' : '提示'));
      await startFileTask({
        title: '网易云 · ' + song.name + ' - ' + (song.artists || '未知歌手'),
        filename,
        url: data.proxyUrl,
        directUrl: data.directUrl || '',
        size: Number(data.size) || 0,
        tag,
        prePicked: pickedToUse,
        service: 'netease',
        workId: String(song.id),
        refreshUrl: async () => fetchSongUrl(song),
        transform: target.convert ? conversionTransform(sourceExt, target.format, tag) : undefined,
      });
      tracker.succeed({ stage: 'started' });
    } catch (error) {
      reportApiFailure('netease', 'download_song', error, tracker);
      setNotice(notice, error && error.message ? error.message : String(error), '下载失败');
    } finally {
      setBusy(button, false);
    }
  }

  function peekCachedSongUrl(song) {
    if (!song) return null;
    const key = Number(song.id) + ':' + state.level;
    const cached = state.urlCache.get(key);
    if (cached && Date.now() - cached.at < 4 * 60 * 1000) return cached.data;
    return null;
  }
  async function zipSong(song, button) {
    if (!song) return;
    if (getDownloadMode() === 'native') { toast('兼容模式下无法专辑下载，请先切回默认模式', 4000); return; }
    setBusy(button, true, '准备 ZIP…');
    const base = cleanTrackBase(song);
    const folder = safeName(base, '网易云单曲');
    try {
      setNotice(notice, '');
      await startZipTask({
        title: '网易云 ZIP · ' + song.name + ' - ' + (song.artists || '未知歌手'),
        filename: base + '.zip',
        prepare: async ({ signal }) => {
          const data = await fetchNeteaseUrls([song.id], state.level, signal, { [song.id]: song.name + ' - ' + (song.artists || '未知歌手') });
          const item = (data.items || []).find((x) => Number(x.id) === Number(song.id));
          if (!item || !item.proxyUrl || item.error) throw new Error('该歌曲暂无可用音源（可能无版权或当前音质需要会员）');
          const audioName = base + '.' + audioExtOf(item.type, item.proxyUrl);
          const entries = [{ name: folder + '/' + audioName, url: item.proxyUrl, directUrl: item.directUrl || '', size: Number(item.size) || 0 }];
          const lyrics = await fetchNeteaseLyrics([song.id], signal);
          const lyricText = lyricFileText(lyrics.get(Number(song.id)));
          if (lyricText) entries.push({ name: folder + '/' + stemOf(audioName) + '.lrc', text: lyricText });
          if (song.picUrl) entries.push({ name: folder + '/封面.jpg', url: proxyImg(song.picUrl), size: 0, optional: true });
          entries.push({
            name: folder + '/说明.txt',
            text: [
              '网易云单曲：' + song.name + ' - ' + (song.artists || '未知歌手'),
              '来源：https://music.163.com/song?id=' + song.id,
              '专辑：' + (song.album || '未知专辑'),
              '请求音质：' + neteaseLevelMeta(state.level).label + '（实际音质以接口返回为准）',
              '附带歌词：' + (lyricText ? '有' : '无'),
              '附带封面：' + (song.picUrl ? '有' : '无'),
            ].join('\n') + '\n',
          });
          return { entries };
        },
      });
    } catch (error) {
      setNotice(notice, error && error.message ? error.message : String(error), '打包失败');
    } finally {
      setBusy(button, false);
    }
  }

  // /api/netease/urls 单次最多 500 个 id；这里按 100 个一批请求并合并 items。
  async function fetchNeteaseUrls(ids, level, signal, namesMap) {
    const unique = [...new Set(ids.map(Number))];
    if (unique.length > 500) throw new Error('一次最多解析 500 首歌曲，请减少选择后再试。');
    const items = [];
    let actualLevel = level;
    for (let i = 0; i < unique.length; i += 100) {
      const chunk = unique.slice(i, i + 100);
      const body = { ids: chunk, level };
      if (namesMap) {
        const names = {};
        for (const id of chunk) { if (namesMap[id]) names[id] = namesMap[id]; }
        body.names = names;
      }
      const data = await apiJSON('/api/netease/urls', { method: 'POST', body, signal });
      if (data && data.level) actualLevel = data.level;
      if (data && Array.isArray(data.items)) items.push(...data.items);
    }
    return { level: actualLevel, items };
  }

  // 歌词是附加内容：一组失败或某首无歌词都跳过，不阻塞音频；按 20 首一组，避免超过 Worker 子请求预算。
  async function fetchNeteaseLyrics(ids, signal) {
    const unique = [...new Set((ids || []).map(Number).filter((id) => id > 0))];
    const map = new Map();
    for (let i = 0; i < unique.length; i += 20) {
      if (signal && signal.aborted) throw abortError();
      try {
        const res = await apiJSON('/api/netease/lyrics', { method: 'POST', body: { ids: unique.slice(i, i + 20) }, signal });
        for (const item of (res && res.items) || []) {
          if (!item || !item.lrc || !String(item.lrc).trim()) continue;
          map.set(Number(item.id), { lrc: String(item.lrc), tlyric: item.tlyric ? String(item.tlyric) : '' });
        }
      } catch (error) {
        if (error && error.name === 'AbortError') throw error;
      }
    }
    return map;
  }

  function extrasEnabled() {
    // 封面/歌词始终附带：逐文件写入音频元数据，ZIP 作为独立文件；两种方式由按钮切换。
    return true;
  }

  // 下载工具模式批量处理：解析上游 URL 后导出 aria2 清单或弹 IDM 逐个触发面板。
  async function downloadSelectedWithTool(songs, collName, level, kindOverride) {
    const kind = kindOverride || getToolKind();
    setNotice(notice, '正在解析 ' + songs.length + ' 首歌曲的上游链接…', '工具模式');
    try {
      const namesMap = {};
      for (const song of songs) namesMap[song.id] = song.name + ' - ' + (song.artists || '未知歌手');
      const data = await fetchNeteaseUrls(songs.map((song) => song.id), level, null, namesMap);
      const byId = new Map((data.items || []).map((item) => [Number(item.id), item]));
      const folder = safeName(collName, '网易云歌单', 70);
      const tasks = [];
      const failed = [];
      songs.forEach((song, index) => {
        const item = byId.get(Number(song.id));
        if (!item || !item.proxyUrl || item.error) { failed.push(song.name); return; }
        tasks.push(buildNeteaseAriaTask(song, item, index + 1, folder));
      });
      if (failed.length) toast(failed.length + ' 首暂无可用音源已跳过', 3000);
      if (!tasks.length) throw new Error('选中的歌曲都没有可用音源');
      setNotice(notice, '', '提示');
      if (kind === 'idm') {
        openToolModeDialog({
          kind: 'idm',
          title: 'IDM 批量处理选中 · ' + songs.length + ' 首',
          idmUrl: tasks[0].isProxy ? proxyAbsolute(tasks[0].url) : tasks[0].url,
          idmFilename: tasks[0].out,
          idmNote: '当前共选中 ' + tasks.length + ' 首可下载歌曲。可点击「导出 aria2 批量清单」改用 aria2 一次批量下载（最稳定、不触发浏览器多文件拦截）；或点击下方「逐个触发原生下载」依次交给 IDM / 浏览器（浏览器首次会询问是否允许下载多个文件）。',
        });
        // 额外给 IDM 模式提供“逐个原生触发”和“导出批量清单”双按钮：在面板里动态插入
        setTimeout(() => {
          const body = document.getElementById('tool-dialog-body');
          if (body && !document.getElementById('ne-idm-bulk-extra')) {
            const box = document.createElement('div');
            box.id = 'ne-idm-bulk-extra';
            box.className = 'bs-tool-extra-btns ef-notice';
            box.setAttribute('data-flag', '批量');
            box.innerHTML = '<p class="ef-actions"><button class="ef-btn go small" type="button" id="ne-idm-fire-all">逐个触发原生下载（' + tasks.length + ' 首）</button><button class="ef-btn small" type="button" id="ne-idm-export-list">导出这批的 aria2 清单 (.txt)</button></p>';
            body.appendChild(box);
            const fireBtn = document.getElementById('ne-idm-fire-all');
            if (fireBtn) fireBtn.addEventListener('click', () => {
              fireBtn.disabled = true;
              let i = 0;
              const next = () => {
                if (i >= tasks.length) { toast('已全部发起浏览器原生下载', 2600); return; }
                const t = tasks[i++];
                triggerNativeDownload(t.isProxy ? proxyAbsolute(t.url) : t.url, t.out);
                fireBtn.textContent = '已发起 ' + i + ' / ' + tasks.length + '（浏览器多文件下载请点允许）';
                setTimeout(next, 900);
              };
              next();
            });
            const exportBtn = document.getElementById('ne-idm-export-list');
            if (exportBtn) exportBtn.addEventListener('click', () => {
              saveTextAsFile(buildAria2ListText(tasks, { dir: folder, referer: 'https://music.163.com/' }), safeName(folder, 'netease') + '-aria2.txt', 'text/plain;charset=utf-8');
              toast('已导出 aria2 清单', 2200);
            });
          }
        }, 30);
        return;
      }
      openToolModeDialog({
        kind: 'aria2',
        title: 'aria2 批量下载 · ' + collName + '（' + tasks.length + ' 首）',
        tasks,
        dir: folder,
        referer: 'https://music.163.com/',
        filename: safeName(folder, 'netease') + '-aria2.txt',
        intro: '已优先使用网易云上游直链（配 Referer: https://music.163.com/），避免签名代理链接 2 小时过期；导出格式为“序号-歌名-歌手.ext”。也可通过下方按钮推送到已通过测试的本机 aria2。',
      });
    } catch (error) {
      const msg = error && error.message ? error.message : String(error);
      setNotice(notice, msg, '批量解析失败');
      toast('解析选中歌曲链接失败：' + msg, 3200);
    }
  }
  async function downloadSelected(toolKindOverride) {
    const songs = state.tracks.filter((song) => state.selected.has(Number(song.id)));
    if (!songs.length) return;
    if (songs.length > 500) {
      setNotice(notice, '一次最多下载 500 首，请减少勾选后再试。', '数量过多');
      return;
    }
    const mode = getDownloadMode();
    if (mode === 'native') {
      toast('兼容模式下无法专辑下载，请先切回默认模式', 4000);
      return;
    }
    const isPlaylist = state.mode === 'playlist';
    const collName = (isPlaylist ? (state.playlist && state.playlist.name) : (state.album && state.album.name)) || '网易云';
    const collCover = (isPlaylist ? (state.playlist && state.playlist.cover) : (state.album && state.album.cover)) || (songs[0] && songs[0].picUrl) || '';
    const ids = songs.map((song) => song.id);
    const level = state.level;
    const saveFormat = getNeteaseSaveFormat();
    setNotice(notice, '');
    if (mode === 'tool') {
      await downloadSelectedWithTool(songs, collName, level, toolKindOverride);
      return;
    }
    await startFilesTask({
      title: '网易云 · ' + collName + '（' + songs.length + ' 首）',
      prepare: async ({ signal }) => {
        const namesMap = {}; for (const song of songs) namesMap[song.id] = song.name + ' - ' + (song.artists || '未知歌手'); const data = await fetchNeteaseUrls(ids, level, signal, namesMap);
        const byId = new Map((data.items || []).map((item) => [Number(item.id), item]));
        const lyrics = await fetchNeteaseLyrics(ids, signal);
        const files = [];
        const failed = [];
        let audioCount = 0;
        let index = 0;
        for (const song of songs) {
          index += 1;
          const item = byId.get(Number(song.id));
          if (!item || !item.proxyUrl || item.error) { failed.push(song.name); continue; }
          const baseName = String(index).padStart(2, '0') + ' - ' + cleanTrackBase(song);
          const tag = audioTagOf(song, lyrics.get(Number(song.id)), collCover);
          const sourceExt = audioExtOf(item.type, item.proxyUrl);
          const target = resolveNeteaseTarget(sourceExt, saveFormat);
          files.push({
            name: baseName + '.' + target.ext,
            url: item.proxyUrl,
            directUrl: item.directUrl || '',
            size: Number(item.size) || 0,
            tag,
            transform: target.convert ? conversionTransform(sourceExt, target.format, tag) : undefined,
          });
          audioCount += 1;
        }
        if (failed.length) toast(failed.length + ' 首暂无可用音源，已跳过：' + failed.slice(0, 3).join('、') + (failed.length > 3 ? ' 等' : ''), 3600);
        if (!audioCount) throw new Error('选中的歌曲都没有可用音源（可能无版权或当前音质需要会员）');
        return { files };
      },
    });
  }

  async function zipSelected() {
    if (getDownloadMode() === 'native') { toast('兼容模式下无法专辑下载，请先切回默认模式', 4000); return; }
    const songs = state.tracks.filter((song) => state.selected.has(Number(song.id)));
    if (!songs.length) return;
    if (songs.length > 500) {
      setNotice(notice, '一次最多打包 500 首，请减少勾选后再试。', '数量过多');
      return;
    }
    const includeExtras = extrasEnabled();
    const isPlaylist = state.mode === 'playlist';
    const collName = (isPlaylist ? (state.playlist && state.playlist.name) : (state.album && state.album.name)) || '网易云歌单';
    const collId = isPlaylist ? (state.playlist && state.playlist.id) : (state.album && state.album.id);
    const collCover = (isPlaylist ? (state.playlist && state.playlist.cover) : (state.album && state.album.cover)) || (songs[0] && songs[0].picUrl) || '';
    const folder = safeName(collName, '网易云歌单');
    const level = state.level;
    const ids = songs.map((song) => song.id);
    setNotice(notice, '');
    await startZipTask({
      title: '网易云 ZIP · ' + collName + '（' + songs.length + ' 首）',
      filename: folder + '.zip',
      prepare: async ({ signal }) => {
        const namesMap = {}; for (const song of songs) namesMap[song.id] = song.name + ' - ' + (song.artists || '未知歌手'); const data = await fetchNeteaseUrls(ids, level, signal, namesMap);
        const byId = new Map((data.items || []).map((item) => [Number(item.id), item]));
        const lyrics = includeExtras ? await fetchNeteaseLyrics(ids, signal) : new Map();
        const audioEntries = [];
        const lyricEntries = [];
        const coverEntries = [];
        const failed = [];
        let missingLyrics = 0;
        let missingCovers = 0;
        let index = 0;
        for (const song of songs) {
          index += 1;
          const no = String(index).padStart(2, '0');
          const item = byId.get(Number(song.id));
          if (!item || !item.proxyUrl || item.error) { failed.push(song.name); continue; }
          const baseName = no + ' - ' + safeName(song.name, 'song') + ' - ' + safeName(song.artists, 'artist');
          audioEntries.push({ name: folder + '/' + baseName + '.' + audioExtOf(item.type, item.proxyUrl), url: item.proxyUrl, directUrl: item.directUrl || '', size: Number(item.size) || 0 });
          if (includeExtras) {
            const lyricText = lyricFileText(lyrics.get(Number(song.id)));
            if (lyricText) {
              lyricEntries.push({ name: folder + '/' + baseName + '.lrc', text: lyricText });
            } else {
              missingLyrics += 1;
            }
            // 封面走 /api/img（已带 param=400y400），是可选条目：失败会在打包时跳过。
            if (song.picUrl && song.picUrl !== collCover) {
              coverEntries.push({ name: folder + '/covers/' + baseName + '.jpg', url: proxyImg(song.picUrl), size: 0, optional: true });
            } else if (!song.picUrl) {
              missingCovers += 1;
            }
          }
        }
        if (includeExtras && collCover) {
          coverEntries.unshift({ name: folder + '/' + (isPlaylist ? '歌单封面.jpg' : '专辑封面.jpg'), url: proxyImg(collCover), size: 0, optional: true });
        }
        const entries = [...audioEntries, ...lyricEntries, ...coverEntries];
        if (!audioEntries.length) throw new Error('选中的歌曲都没有可用音源（可能无版权或当前音质需要会员）');
        if (failed.length) toast(failed.length + ' 首暂无可用音源，已跳过：' + failed.slice(0, 3).join('、') + (failed.length > 3 ? ' 等' : ''), 3600);
        const listing = songs.map((song, i) => {
          const item = byId.get(Number(song.id));
          const missing = !item || !item.proxyUrl || item.error;
          return String(i + 1).padStart(2, '0') + '. ' + song.name + ' - ' + (song.artists || '未知') + (missing ? '（无可用音源）' : '');
        }).join('\n');
        const note = [
          '网易云' + (isPlaylist ? '歌单' : '专辑') + '：' + collName,
          '来源：https://music.163.com/' + (isPlaylist ? 'playlist' : 'album') + '?id=' + (collId || ''),
          '抓取时间：' + fmtDateTime(new Date()),
          '请求音质：' + neteaseLevelMeta(level).label + '（每首实际音质以接口返回为准）',
          '音频：成功 ' + audioEntries.length + ' 首，无可用音源跳过 ' + failed.length + ' 首',
        ];
        if (includeExtras) {
          note.push('附带歌词：' + lyricEntries.length + ' 首（无歌词或获取失败 ' + missingLyrics + ' 首，已跳过）');
          note.push('附带封面：' + coverEntries.length + ' 张（含' + (isPlaylist ? '歌单' : '专辑') + '封面；可选条目，获取失败的会在打包时跳过；曲目封面缺失 ' + missingCovers + ' 首）');
          note.push('文件合计：音频 ' + audioEntries.length + ' + 歌词 ' + lyricEntries.length + ' + 封面 ' + coverEntries.length + ' + 本说明 1');
        } else {
          note.push('附带歌词/封面：未包含（已关闭「附带封面与歌词」）');
          note.push('文件合计：音频 ' + audioEntries.length + ' + 本说明 1');
        }
        note.push('打包读取方式：网易云音频条目优先走 302 直连（浏览器直接读取上游 CDN），直连失败或返回异常时自动回退本站 /api/proxy（Worker 转发）；封面仍经 /api/img，歌词与说明文本在本地生成。', '', listing);
        entries.push({ name: folder + '/歌单信息.txt', text: note.join('\n') });
        return { entries };
      },
    });
  }

  function toggleSelectAll() {
    const total = state.tracks.length;
    const all = total > 0 && state.selected.size === total;
    if (all) state.selected.clear();
    else for (const song of state.tracks) state.selected.add(Number(song.id));
    $$('input[data-ne-check]', result).forEach((box) => { box.checked = state.selected.has(Number(box.dataset.neCheck)); });
    updateSelectionUi();
  }

  // ---------- 试听与歌词 ----------

  function setNowCover(url) {
    nowCover.classList.toggle('is-empty', !url);
    nowCover.innerHTML = url ? '<img src="' + esc(proxyImg(url)) + '" alt="" referrerpolicy="no-referrer" data-cover />' : '';
    bindCovers(nowCover);
  }

  function revealPreview() {
    const rect = previewPanel.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    if (rect.top >= vh - 60 || rect.bottom <= 60) scrollToEl(previewPanel, 'nearest');
  }

  function fmtClock(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return '00:00';
    const total = Math.floor(value);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return (h > 0 ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(s).padStart(2, '0');
  }

  function setPlayerState(text, stateName) {
    previewState.textContent = text;
    previewState.dataset.state = stateName || 'idle';
  }

  function paintSlider(fill, thumb, fraction) {
    const pct = Math.max(0, Math.min(100, Number(fraction) * 100 || 0));
    if (fill) fill.style.width = pct.toFixed(2) + '%';
    if (thumb) thumb.style.left = pct.toFixed(2) + '%';
  }

  function currentTrackIndex() {
    if (!(Number(state.currentSongId) > 0)) return -1;
    return state.tracks.findIndex((song) => Number(song.id) === Number(state.currentSongId));
  }

  function syncPlayModeUi() {
    playModeInputs.forEach((input) => { input.checked = input.value === state.playMode; });
  }

  function syncPlayerControls() {
    const idx = currentTrackIndex();
    const hasSrc = Boolean(audio.getAttribute('src'));
    const hasTracks = state.tracks.length > 0;
    const playing = hasSrc && !audio.paused;
    playBtn.disabled = !hasSrc && !hasTracks;
    playIcon.toggleAttribute('hidden', playing);
    pauseIcon.toggleAttribute('hidden', !playing);
    playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
    playBtn.title = playing ? '暂停' : '播放';
    if (state.playMode === 'shuffle') {
      const canShuffle = hasTracks && state.tracks.length > 1 && idx >= 0;
      prevBtn.disabled = !canShuffle;
      nextBtn.disabled = !canShuffle;
    } else {
      prevBtn.disabled = idx <= 0;
      nextBtn.disabled = idx < 0 || idx >= state.tracks.length - 1;
    }
    if (hasSrc && idx >= 0) {
      nowSlot.textContent = state.tracks.length > 1
        ? 'TRACK ' + String(idx + 1).padStart(2, '0') + ' / ' + String(state.tracks.length).padStart(2, '0')
        : 'SINGLE';
    } else if (hasSrc) {
      nowSlot.textContent = 'NOW PLAYING';
    } else {
      nowSlot.textContent = '待选曲目';
    }
  }

  function updateProgressUi() {
    const mediaDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    const fallback = Number(state.durationFallback) > 0 ? Number(state.durationFallback) : 0;
    const duration = mediaDuration || fallback;
    const current = Number.isFinite(audio.currentTime) ? Math.max(0, audio.currentTime) : 0;
    const shownCurrent = duration > 0 ? Math.min(current, duration) : current;
    const ratio = duration > 0 ? shownCurrent / duration : 0;
    currentLabel.textContent = fmtClock(shownCurrent);
    durationLabel.textContent = duration > 0 ? fmtClock(duration) : '--:--';
    const canSeek = Boolean(audio.getAttribute('src')) && mediaDuration > 0;
    progressInput.disabled = !canSeek;
    progressInput.value = canSeek ? String(Math.round(ratio * 1000)) : '0';
    progressInput.setAttribute('aria-valuetext', fmtClock(shownCurrent) + ' / ' + (duration > 0 ? fmtClock(duration) : '--:--'));
    paintSlider(progressFill, progressThumb, canSeek ? ratio : 0);
  }

  function updateVolumeUi() {
    const volume = Math.max(0, Math.min(1, Number(audio.volume) || 0));
    const pct = Math.round(volume * 100);
    volumeInput.value = String(pct);
    volumeVal.textContent = String(pct);
    paintSlider(volumeFill, volumeThumb, volume);
    const silent = audio.muted || volume <= 0;
    muteBtn.setAttribute('aria-pressed', String(audio.muted));
    muteBtn.setAttribute('aria-label', audio.muted ? '取消静音' : '静音');
    muteBtn.title = audio.muted ? '取消静音' : '静音';
    volOnIcon.toggleAttribute('hidden', silent);
    volOffIcon.toggleAttribute('hidden', !silent);
  }

  function highlightLyric(current) {
    const lines = state.lyrics;
    if (!lines || !lines.length) return;
    const now = Number.isFinite(current) ? current : audio.currentTime;
    let index = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].time <= now + 0.15) index = i; else break;
    }
    if (index === state.lyricIndex) return;
    state.lyricIndex = index;
    const nodes = $$('.bs-lyric', lyricsText);
    nodes.forEach((node, i) => {
      const on = i === index;
      node.classList.toggle('is-now', on);
      if (on) node.setAttribute('aria-current', 'true'); else node.removeAttribute('aria-current');
    });
    if (index >= 0 && lyricsBox.open && !audio.paused && nodes[index]) {
      nodes[index].scrollIntoView({ block: 'nearest' });
    }
  }

  async function loadLyrics(song) {
    const seq = ++state.lyricSeq;
    state.lyrics = [];
    state.lyricIndex = -1;
    lyricsMeta.textContent = '加载中…';
    lyricsText.innerHTML = '';
    transBtn.hidden = true;
    try {
      const data = await apiJSON('/api/netease/lyric?id=' + encodeURIComponent(song.id));
      if (seq !== state.lyricSeq) return;
      const merged = mergeLyrics(parseLrc(data && data.lrc), parseLrc(data && data.tlyric));
      state.lyrics = merged;
      if (!merged.length) {
        lyricsText.innerHTML = '<p class="ef-empty">这首歌没有返回歌词。</p>';
        lyricsMeta.textContent = '无歌词';
        return;
      }
      lyricsText.innerHTML = merged.map((line) =>
        '<p class="bs-lyric" data-time="' + line.time.toFixed(2) + '"><span class="bs-lyric-text">' + esc(line.text) + '</span>' +
        (line.trans ? '<span class="bs-lyric-trans">' + esc(line.trans) + '</span>' : '') + '</p>'
      ).join('');
      const hasTrans = merged.some((line) => line.trans);
      transBtn.hidden = !hasTrans;
      lyricsText.classList.toggle('show-trans', hasTrans);
      transBtn.setAttribute('aria-pressed', String(hasTrans));
      lyricsMeta.textContent = merged.length + ' 行' + (hasTrans ? ' / 含译文' : '');
      state.lyricIndex = -1;
      highlightLyric(audio.currentTime || 0);
    } catch (error) {
      if (seq !== state.lyricSeq) return;
      lyricsText.innerHTML = '<p class="ef-notice" data-flag="歌词">' + esc(error && error.message ? error.message : '歌词获取失败') + '</p>';
      lyricsMeta.textContent = '获取失败';
    }
  }

  async function playSong(song) {
    if (!song) return;
    if (state.currentSongId === Number(song.id) && audio.getAttribute('src')) {
      if (audio.paused) {
        try { await audio.play(); } catch (error) { setNotice(audioNotice, '浏览器阻止了播放，请点击播放器上的播放键。', '试听'); }
      } else {
        audio.pause();
      }
      revealPreview();
      return;
    }
    const seq = ++state.playSeq;
    setNotice(audioNotice, '');
    setPlayerState('获取音源…', 'loading');
    revealPreview();
    try {
      const data = await fetchSongUrl(song);
      if (seq !== state.playSeq) return;
      const playUrl = data && (data.playUrl || data.proxyUrl);
      if (!playUrl) throw new Error('该歌曲暂无可用音源（可能无版权或当前音质需要会员）');
      state.currentSongId = Number(song.id);
      state.durationFallback = Number.isFinite(Number(song.duration)) ? Math.max(0, Number(song.duration) / 1000) : 0;
      nowTitle.textContent = song.name + ' - ' + (song.artists || '未知歌手');
      nowMeta.textContent = (song.album || '未知专辑') + ' / ' + (data.qualityLabel || neteaseLevelMeta(data.level || state.level).label) + (data.size ? ' / ' + fmtSize(data.size) : '');
      setNowCover(song.picUrl);
      audio.src = playUrl;
      audio.load();
      updateProgressUi();
      syncPlayerControls();
      setPlayerState('缓冲中', 'loading');
      void loadLyrics(song);
      try {
        await audio.play();
      } catch (error) {
        if (error && error.name === 'AbortError') return;
        setPlayerState('点击播放', 'paused');
        setNotice(audioNotice, '浏览器阻止了自动播放，请点播放器上的播放键开始试听。', '试听');
      }
      revealPreview();
    } catch (error) {
      if (seq !== state.playSeq) return;
      const stillPlaying = Boolean(audio.getAttribute('src')) && !audio.paused;
      setPlayerState(stillPlaying ? '播放中' : '未播放', stillPlaying ? 'playing' : 'idle');
      setNotice(audioNotice, error && error.message ? error.message : String(error), '音源');
      syncPlayerControls();
      revealPreview();
    }
  }

  function restartCurrent() {
    if (!audio.getAttribute('src')) return;
    try { audio.currentTime = 0; } catch (error) { /* 忽略不支持 seek 的情况 */ }
    highlightLyric(0);
    updateProgressUi();
    setPlayerState('播放中', 'playing');
    const promise = audio.play();
    if (promise && typeof promise.catch === 'function') {
      promise.catch(() => {
        setPlayerState('点击播放', 'paused');
        setNotice(audioNotice, '浏览器阻止了自动播放，请点播放器上的播放键开始试听。', '试听');
        syncPlayerControls();
      });
    }
    syncPlayerControls();
  }

  function playShuffle(direction) {
    const total = state.tracks.length;
    if (!total) return;
    const current = currentTrackIndex();
    if (total === 1) {
      if (current >= 0) restartCurrent();
      else playSong(state.tracks[0]);
      return;
    }
    if (direction === 'prev') {
      while (state.shuffleHistory.length) {
        const prev = state.shuffleHistory.pop();
        if (prev >= 0 && prev < total && prev !== current) { playSong(state.tracks[prev]); return; }
      }
    }
    let next = Math.floor(Math.random() * total);
    if (next === current) next = (next + 1) % total;
    if (current >= 0) {
      state.shuffleHistory.push(current);
      if (state.shuffleHistory.length > 100) state.shuffleHistory.shift();
    }
    playSong(state.tracks[next]);
  }

  // ---------- 事件 ----------

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!value) {
      setNotice(notice, '请输入网易云链接、ID 或搜索关键词。', '提示');
      input.focus();
      return;
    }
    const kind = getKind();
    if (kind || looksLikeSource(value)) runParse(value, kind);
    else runSearch(value);
  });

  if (searchBtn) {
    searchBtn.addEventListener('click', () => {
      const value = input.value.trim();
      if (!value) {
        setNotice(notice, '请输入搜索关键词。', '提示');
        input.focus();
        return;
      }
      if (looksLikeSource(value)) runParse(value, getKind());
      else runSearch(value);
    });
  }

  levelSelect.addEventListener('change', () => {
    state.level = levelSelect.value;
    try { localStorage.setItem('bs-ne-level', state.level); } catch (error) { /* 忽略 */ }
  });

  playModeInputs.forEach((input) => {
    input.addEventListener('change', () => {
      if (!input.checked) return;
      state.playMode = input.value;
      state.shuffleHistory = [];
      try { localStorage.setItem('bs-ne-play-mode', state.playMode); } catch (error) { /* 忽略 */ }
      syncPlayModeUi();
      syncPlayerControls();
    });
  });

  result.addEventListener('click', (event) => {
    const opener = event.target.closest('[data-ne-open]');
    if (opener) {
      const kind = String(opener.dataset.neOpen || '');
      const id = Number(opener.dataset.neId);
      if ((kind === 'album' || kind === 'playlist') && Number.isSafeInteger(id) && id > 0) {
        const url = 'https://music.163.com/' + kind + '?id=' + encodeURIComponent(String(id));
        input.value = url;
        runParse(url, kind);
      }
      return;
    }
    const bulk = event.target.closest('[data-ne-bulk]');
    if (bulk) {
      const action = bulk.dataset.neBulk;
      if (action === 'select-all') { toggleSelectAll(); return; }
      if (bulk.disabled) return;
      bulk.disabled = true;
      let job;
      if (action === 'zip' && getDownloadMode() === 'tool') job = downloadSelected('aria2');
      else job = action === 'zip' ? zipSelected() : downloadSelected();
      job.catch((error) => setNotice(notice, error && error.message ? error.message : String(error), '任务失败'))
        .finally(() => { bulk.disabled = state.selected.size === 0 || getDownloadMode() === 'native'; });
      return;
    }
    const button = event.target.closest('[data-ne-action]');
    if (!button) return;
    const song = state.songsById.get(Number(button.dataset.id));
    if (!song) return;
    if (button.dataset.neAction === 'play') {
      if (Number(song.id) !== Number(state.currentSongId)) state.shuffleHistory = [];
      playSong(song);
    }
    else if (button.dataset.neAction === 'download') downloadSong(song, button);
    else if (button.dataset.neAction === 'zip') zipSong(song, button);
    else if (button.dataset.neAction === 'direct') openSongDirect(song, button);
    else if (button.dataset.neAction === 'pack') {
      if (getDownloadMode() === 'native') { toast('浏览器兼容模式下不支持专辑/打包，正在引导切回', 2600); setNotice(notice, '浏览器兼容模式不支持 ZIP 打包。可在设置中切回默认模式后再加入打包。', '兼容模式'); return; }
      addSongToPack(song, button);
    }
  });

  result.addEventListener('change', (event) => {
    const box = event.target.closest('input[data-ne-check]');
    if (!box) return;
    const id = Number(box.dataset.neCheck);
    if (box.checked) state.selected.add(id); else state.selected.delete(id);
    updateSelectionUi();
  });

  audio.addEventListener('play', () => {
    setPlayerState(audio.readyState >= 2 ? '播放中' : '缓冲中', audio.readyState >= 2 ? 'playing' : 'loading');
    setNotice(audioNotice, '');
    syncPlayerControls();
  });
  audio.addEventListener('playing', () => {
    setPlayerState('播放中', 'playing');
    syncPlayerControls();
  });
  audio.addEventListener('waiting', () => {
    if (!audio.paused) setPlayerState('缓冲中', 'loading');
  });
  audio.addEventListener('pause', () => {
    if (!audio.ended) setPlayerState('已暂停', 'paused');
    syncPlayerControls();
  });
  audio.addEventListener('ended', () => {
    highlightLyric(-1);
    const idx = currentTrackIndex();
    if (state.playMode === 'repeat') { restartCurrent(); return; }
    if (state.playMode === 'shuffle' && state.tracks.length > 0) { playShuffle('next'); return; }
    if (idx >= 0 && idx < state.tracks.length - 1) { playSong(state.tracks[idx + 1]); return; }
    setPlayerState('播放结束', 'ended');
    updateProgressUi();
    syncPlayerControls();
  });
  audio.addEventListener('error', () => {
    if (!audio.getAttribute('src')) return;
    setPlayerState('播放失败', 'error');
    setNotice(audioNotice, '音频加载失败：播放链接可能已过期，或上游拒绝请求。请重新点「试听」。', '音源');
    syncPlayerControls();
  });
  audio.addEventListener('timeupdate', () => {
    highlightLyric(audio.currentTime);
    updateProgressUi();
  });
  audio.addEventListener('loadedmetadata', updateProgressUi);
  audio.addEventListener('durationchange', updateProgressUi);
  audio.addEventListener('emptied', updateProgressUi);
  audio.addEventListener('volumechange', updateVolumeUi);

  playBtn.addEventListener('click', () => {
    if (!audio.getAttribute('src')) {
      const first = state.tracks.find((song) => Number(song.id) === Number(state.currentSongId)) || state.tracks[0];
      if (first) playSong(first);
      return;
    }
    if (audio.paused) {
      audio.play().catch(() => {
        setPlayerState('点击播放', 'paused');
        setNotice(audioNotice, '浏览器阻止了播放，请再点一次播放键。', '试听');
        syncPlayerControls();
      });
    } else {
      audio.pause();
    }
  });
  prevBtn.addEventListener('click', () => {
    if (state.playMode === 'shuffle') { playShuffle('prev'); return; }
    const idx = currentTrackIndex();
    if (idx > 0) playSong(state.tracks[idx - 1]);
  });
  nextBtn.addEventListener('click', () => {
    if (state.playMode === 'shuffle') { playShuffle('next'); return; }
    const idx = currentTrackIndex();
    if (idx >= 0 && idx < state.tracks.length - 1) playSong(state.tracks[idx + 1]);
  });
  progressInput.addEventListener('input', () => {
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    if (!duration) return;
    const ratio = Math.max(0, Math.min(1, Number(progressInput.value) / 1000));
    audio.currentTime = ratio * duration;
    currentLabel.textContent = fmtClock(ratio * duration);
    progressInput.setAttribute('aria-valuetext', fmtClock(ratio * duration) + ' / ' + fmtClock(duration));
    paintSlider(progressFill, progressThumb, ratio);
  });
  volumeInput.addEventListener('input', () => {
    const pct = Math.max(0, Math.min(100, Number(volumeInput.value) || 0));
    audio.volume = pct / 100;
    if (pct > 0 && audio.muted) audio.muted = false;
    updateVolumeUi();
    try { localStorage.setItem('bs-ne-volume', String(audio.volume)); } catch (error) { /* 忽略 */ }
  });
  muteBtn.addEventListener('click', () => {
    audio.muted = !audio.muted;
    updateVolumeUi();
  });

  transBtn.addEventListener('click', () => {
    const on = !lyricsText.classList.contains('show-trans');
    lyricsText.classList.toggle('show-trans', on);
    transBtn.setAttribute('aria-pressed', String(on));
  });

  try {
    const savedMode = localStorage.getItem('bs-ne-play-mode') || '';
    if (savedMode === 'sequence' || savedMode === 'repeat' || savedMode === 'shuffle') state.playMode = savedMode;
  } catch (error) { /* 无存储权限 */ }
  syncPlayModeUi();

  try {
    const rawVolume = localStorage.getItem('bs-ne-volume');
    if (rawVolume !== null) {
      const savedVolume = Number(rawVolume);
      if (Number.isFinite(savedVolume)) audio.volume = Math.max(0, Math.min(1, savedVolume));
    }
  } catch (error) { /* 无存储权限 */ }
  updateVolumeUi();
  updateProgressUi();
  syncPlayerControls();

  initLevels('lossless');
  empty.hidden = false;
  result.hidden = true;
  loading.hidden = true;

  function applyConfig(config) {
    const info = config && config.services ? config.services.netease : null;
    if (!info) return;
    initLevels(info.defaultLevel);
    if (info.enabled === false) {
      setNotice(notice, '网易云服务已停用，搜索与解析不可用。', '已停用');
    }
  }

  window.addEventListener('bs-settings-change', (event) => {
    applyDownloadModeUI();
    if (state.mode === 'playlist' || state.mode === 'album' || state.mode === 'song') updateSelectionUi();
    void event;
  });
  window.addEventListener('bs-download-mode-change', applyDownloadModeUI);
  applyDownloadModeUI();
  return { applyConfig };
}
