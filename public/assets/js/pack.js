// 打包清单：网易云单曲、B 站视频（DASH 视频轨 + 音频轨）等先收进来，再一次性打成 ZIP。
import { toast, esc, fmtSize, fmtDateTime, stampCompact, apiJSON } from './common.js';
import { startZipTask, subscribeTasks, createTaskOperation, confirmNativeBulkRisk } from './downloads.js';
import { isNativeMode } from './settings.js';

const items = [];
const listeners = new Set();

function emit() {
  for (const fn of listeners) {
    try {
      fn(items);
    } catch (error) {
      console.error('pack listener failed', error);
    }
  }
}

export function subscribePack(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function packItems() {
  return items.slice();
}

export function packCount() {
  return items.length;
}

export function hasPackItem(key) {
  return items.some((item) => item.key === key);
}

export function addPackItem(item) {
  if (hasPackItem(item.key)) {
    toast('已在打包清单中：' + item.title, 2000);
    return false;
  }
  items.push(Object.assign({}, item, { addedAt: Date.now() }));
  emit();
  toast('已加入打包：' + item.title + '（共 ' + items.length + ' 项）', 2200);
  return true;
}

export function removePackItem(key) {
  const index = items.findIndex((item) => item.key === key);
  if (index < 0) return;
  items.splice(index, 1);
  emit();
}

export function clearPack() {
  if (!items.length) return;
  items.length = 0;
  emit();
}

function serviceLabel(service) {
  return service === 'netease' ? '网易云' : (service === 'bilibili' ? 'B 站' : '其他');
}

function itemsSize(entries) {
  let known = 0;
  let unknown = 0;
  for (const entry of entries) {
    if (Number(entry.size) > 0) known += Number(entry.size);
    else if (entry.text === undefined) unknown += 1;
  }
  return { known, unknown };
}

function buildNote(snapshot) {
  const files = snapshot.reduce((sum, item) => sum + item.entries.length, 0);
  const services = new Set(snapshot.map((item) => item.service));
  const lines = [
    'KingDove Studio 打包说明',
    '生成时间：' + fmtDateTime(new Date()),
    '项目：' + snapshot.length + ' 项 / 文件：' + files + ' 个',
    '打包方式：ZIP（store 不压缩；音视频本身已压缩）',
  ];
  // 读取方式按服务说明：只有网易云音频条目支持 302 直连优先；B 站与封面仍走代理。
  if (services.has('netease')) {
    lines.push('读取方式（网易云音频）：优先 302 直连（浏览器直接读取上游 CDN）；直连失败、超时或返回异常时自动回退本站 /api/proxy（Worker 转发）。封面仍经 /api/img。');
  }
  if (services.has('bilibili')) {
    lines.push('读取方式（B 站）：仍全部通过本站 /api/proxy（Worker 转发）读取。');
  }
  if (!services.has('netease') && !services.has('bilibili')) {
    lines.push('读取方式：ZIP 内文件均由浏览器通过本站 /api/proxy（Worker 转发）读取。');
  }
  lines.push('');
  snapshot.forEach((item, index) => {
    lines.push('【' + String(index + 1).padStart(2, '0') + '】' + item.title);
    lines.push('服务：' + serviceLabel(item.service));
    lines.push('文件：' + item.entries.map((entry) => entry.name).join('、'));
    if (item.note) lines.push(String(item.note));
    lines.push('');
  });
  lines.push('提示：B 站 DASH 高清视频把视频轨（.m4s）与音频轨（.m4a）分开保存。');
  lines.push('每个视频条目有自己的目录与该目录内的 说明.txt；请进入对应视频目录后，');
  lines.push('执行该目录 说明.txt 里的 ffmpeg 命令合并为 mp4（命令里的文件名相对该目录）。');
  lines.push('例如：ffmpeg -i video.m4s -i audio.m4a -c copy out.mp4');
  lines.push('');
  return lines.join('\n');
}

// 解析代理链接 exp（秒），判断是否剩余不足指定秒数。
export function proxyUrlNeedsRefresh(url, minSec = 300) {
  const raw = String(url || '');
  if (raw.indexOf('exp=') === -1 && raw.indexOf('/api/proxy') === -1) return false;
  try {
    const u = new URL(raw, typeof location !== 'undefined' ? location.origin : 'https://studio.sumuxi.cfd');
    const exp = u.searchParams.get('exp');
    if (!exp) return false;
    return Number(exp) - Date.now() / 1000 < minSec;
  } catch (error) {
    return false;
  }
}

// 打包开始前检查并刷新临近过期（<5 分钟）的签名链接：
// 网易云按 song id 批量调 /api/netease/urls；B 站有 source 上下文时调 playinfo 重签。
// 上下文不足或刷新失败的，若链接已过期则抛出明确中文错误，不静默打包失败文件。
async function refreshExpiringEntries(snapshot) {
  const neIds = new Map();
  const biliTargets = [];
  const unrefreshable = [];
  snapshot.forEach((item) => {
    const mediaEntries = item.entries.filter((e) => e.text === undefined && proxyUrlNeedsRefresh(e.url, 300));
    if (!mediaEntries.length) return;
    if (item.service === 'netease') {
      const m = /^ne:(\d+)$/.exec(String(item.key || ''));
      const src = item.source || {};
      const songId = Number(src.id || src.songId || (m && m[1]) || item.songId || 0);
      if (songId > 0) {
        if (!neIds.has(songId)) neIds.set(songId, { id: songId, level: src.level || 'lossless', items: [] });
        neIds.get(songId).items.push({ item, entries: mediaEntries });
      } else if (proxyUrlNeedsRefresh(mediaEntries[0].url, 0)) {
        unrefreshable.push(item.title);
      }
    } else if (item.service === 'bilibili') {
      const src = item.source || {};
      if (src.bvid && src.cid) biliTargets.push({ item, entries: mediaEntries, src });
      else if (proxyUrlNeedsRefresh(mediaEntries[0].url, 0)) unrefreshable.push(item.title);
    } else if (proxyUrlNeedsRefresh(mediaEntries[0].url, 0)) {
      unrefreshable.push(item.title);
    }
  });

  let hadRefreshFail = false;
  // 1) 网易云批量重签
  const neList = Array.from(neIds.values());
  for (let i = 0; i < neList.length; i += 100) {
    const batch = neList.slice(i, i + 100);
    try {
      const data = await apiJSON('/api/netease/urls', {
        method: 'POST',
        body: { ids: batch.map((b) => b.id), level: batch[0].level },
      });
      const byId = new Map(((data && data.items) || []).map((x) => [Number(x.id), x]));
      for (const info of batch) {
        const found = byId.get(info.id);
        for (const target of info.items) {
          if (found && found.proxyUrl && !found.error) {
            target.entries.forEach((entry) => { entry.url = found.proxyUrl; entry.directUrl = found.directUrl || ''; });
          } else if (proxyUrlNeedsRefresh(target.entries[0].url, 0)) {
            unrefreshable.push(target.item.title);
          } else {
            hadRefreshFail = true;
          }
        }
      }
    } catch (error) {
      hadRefreshFail = true;
      for (const info of batch) {
        for (const target of info.items) {
          if (proxyUrlNeedsRefresh(target.entries[0].url, 0)) unrefreshable.push(target.item.title);
        }
      }
    }
  }

  // 2) B 站重签（仅在有完整上下文时）
  for (const target of biliTargets) {
    const { item, entries, src } = target;
    try {
      const format = src.format === 'mp4' ? 'mp4' : 'dash';
      const params = new URLSearchParams();
      params.set('kind', src.kind === 'bangumi' ? 'bangumi' : 'video');
      params.set('bvid', src.bvid);
      params.set('cid', String(src.cid));
      if (src.epId) params.set('ep_id', String(src.epId));
      params.set('qn', String(src.qn || 80));
      params.set('format', format);
      if (src.title) params.set('title', src.title);
      const raw = await apiJSON('/api/bilibili/playinfo?' + params.toString());
      const pool = [];
      if (format === 'mp4' && Array.isArray(raw.durl)) {
        raw.durl.forEach((d) => { if (d && d.proxyUrl) pool.push(d.proxyUrl); });
      } else if (raw.dash) {
        const dash = raw.dash;
        const vList = Array.isArray(dash.video) ? dash.video : [];
        const targetQn = Number(src.qn) || Number(raw.qn) || 0;
        const exact = vList.filter((s) => Number(s.id) === targetQn && s.proxyUrl);
        const pickV = (exact.length ? exact : vList.filter((s) => s.proxyUrl))[0];
        if (pickV) pool.push(pickV.proxyUrl);
        const aList = [].concat(dash.audio || [], dash.flac || [], dash.dolby || []).filter((s) => s && s.proxyUrl);
        if (aList.length) pool.push(aList[0].proxyUrl);
      }
      if (pool.length >= entries.length || (pool.length === 1 && entries.length === 1)) {
        entries.forEach((entry, i) => { entry.url = pool[Math.min(i, pool.length - 1)]; });
      } else if (proxyUrlNeedsRefresh(entries[0].url, 0)) {
        unrefreshable.push(item.title);
      } else {
        hadRefreshFail = true;
      }
    } catch (error) {
      hadRefreshFail = true;
      if (proxyUrlNeedsRefresh(entries[0].url, 0)) unrefreshable.push(item.title);
    }
  }

  const realFailed = Array.from(new Set(unrefreshable.filter(Boolean)));
  if (realFailed.length) {
    const msg = '打包链接已超 2 小时有效期，请移除过期条目重新加入打包：' + realFailed.slice(0, 3).join('、') + (realFailed.length > 3 ? ' 等' : '');
    reportBadSignature(realFailed);
    const err = new Error(msg);
    err.code = 'bad_signature';
    err.phase = 'prepare-pack';
    throw err;
  }
  if (hadRefreshFail) {
    toast('部分打包条目自动刷新签名未成功（当前链接尚未过期，继续尝试打包）', 4200);
  }
}

function reportBadSignature(titles) {
  try {
    const tracker = createTaskOperation('pack', 'refresh_url', titles.slice(0, 3).join(','));
    const err = new Error('打包链接签名已过期（2 小时），自动刷新失败：' + titles.slice(0, 3).join('、'));
    err.code = 'bad_signature';
    err.phase = 'prepare-pack';
    if (tracker) tracker.fail(err, { stage: 'prepare-pack', bizCode: 'bad_signature' });
    else if (window.BSReport && typeof window.BSReport.sendEvent === 'function') {
      window.BSReport.sendEvent({ category: 'download_error', severity: 'error', outcome: 'failed', kind: 'manual', message: err.message, bizCode: 'bad_signature', stage: 'prepare-pack', action: 'pack_zip' });
    }
  } catch (e) { /* 忽略 */ }
}

export async function packZip() {
  if (isNativeMode()) { if (!confirmNativeBulkRisk(items.length * 2)) return null; toast('兼容模式：打包完成后直接弹出浏览器下载窗口', 3000); }
  if (!items.length) {
    toast('打包清单是空的', 1800);
    return null;
  }
  const snapshot = items.slice();
  await refreshExpiringEntries(snapshot);
  const entries = [];
  for (const item of snapshot) {
    for (const entry of item.entries) entries.push(Object.assign({}, entry));
  }
  entries.push({ name: '说明.txt', text: buildNote(snapshot) });
  const filename = 'KingDove Studio_打包_' + stampCompact(new Date()) + '.zip';
  const keys = new Set(snapshot.map((item) => item.key));
  const task = await startZipTask({
    title: '打包 ' + snapshot.length + ' 项 / ' + entries.length + ' 个文件',
    filename,
    prepare: async () => ({ entries }),
  });
  if (!task) return null;
  const off = subscribeTasks((all) => {
    const current = all.find((item) => item.id === task.id);
    if (!current || !current.finishedAt) return;
    off();
    if (current.status === 'done') {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (keys.has(items[i].key)) items.splice(i, 1);
      }
      emit();
    }
  });
  return task;
}

function packRowHtml(item, index) {
  const size = itemsSize(item.entries);
  const facts = [item.entries.length + ' 个文件'];
  if (size.known > 0) facts.push('大小 ' + fmtSize(size.known) + (size.unknown ? ' + ' + size.unknown + ' 项未知' : ''));
  else facts.push('大小未知');
  const preview = item.entries.slice(0, 3).map((entry) => entry.name).join('、') + (item.entries.length > 3 ? ' 等' : '');
  return '<li data-pack-key="' + esc(item.key) + '">' +
    '<div class="bs-pack-main">' +
      '<div class="bs-pack-title"><span class="ef-field bs-pack-no">' + String(index + 1).padStart(2, '0') + '</span><span class="ef-state">' + esc(serviceLabel(item.service)) + '</span><b>' + esc(item.title) + '</b></div>' +
      '<div class="meta">' + facts.map((fact) => '<span>' + esc(fact) + '</span>').join('') + '<span>' + esc(preview) + '</span></div>' +
    '</div>' +
    '<div class="acts"><button class="ef-btn small" type="button" data-pack-remove="' + esc(item.key) + '">移除</button></div>' +
  '</li>';
}

export function initPackView({ list, empty, foot, ledger, summary, notice, zipBtn, clearBtn, onChange }) {
  if (!list) return () => {};
  const render = () => {
    const count = items.length;
    const files = items.reduce((sum, item) => sum + item.entries.length, 0);
    const total = items.reduce((sum, item) => sum + itemsSize(item.entries).known, 0);
    if (summary) summary.textContent = count ? '已选 ' + count + ' 项 / ' + files + ' 个文件' : '空';
    if (empty) empty.hidden = count > 0;
    if (foot) foot.hidden = count === 0;
    list.hidden = count === 0;
    list.innerHTML = items.map(packRowHtml).join('');
    if (ledger) {
      ledger.innerHTML = [
        ['项目', count + ' 项'],
        ['文件', files + ' 个（另附 说明.txt）'],
        ['已知大小', total > 0 ? fmtSize(total) : '—'],
        ['打包格式', 'ZIP / store 不压缩'],
      ].map((row) => '<li><span>' + esc(row[0]) + '</span><span class="ef-field">' + esc(row[1]) + '</span></li>').join('');
    }
    if (notice && notice.dataset.flag !== '打包失败') notice.hidden = true;
    if (zipBtn) zipBtn.disabled = !items.length;
    if (onChange) onChange();
  };
  subscribePack(render);
  list.addEventListener('click', (event) => {
    const button = event.target.closest('[data-pack-remove]');
    if (!button) return;
    removePackItem(button.dataset.packRemove);
    toast('已从打包清单移除', 1600);
  });
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      if (!items.length) return;
      clearPack();
      toast('已清空打包清单', 1800);
    });
  }
  if (zipBtn) {
    zipBtn.addEventListener('click', () => {
      zipBtn.disabled = true;
      packZip()
        .catch((error) => {
          if (notice) {
            notice.dataset.flag = '打包失败';
            notice.textContent = error && error.message ? error.message : String(error);
            notice.hidden = false;
          }
        })
        .finally(() => { zipBtn.disabled = false; });
    });
  }
  render();
  return render;
}
