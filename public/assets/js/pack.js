// 打包清单：网易云单曲、B 站视频（DASH 视频轨 + 音频轨）等先收进来，再一次性打成 ZIP。
import { toast, esc, fmtSize, fmtDateTime, stampCompact } from './common.js';
import { startZipTask, subscribeTasks } from './downloads.js';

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
  items.push({ ...item, addedAt: Date.now() });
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

export async function packZip() {
  if (!items.length) {
    toast('打包清单是空的', 1800);
    return null;
  }
  const snapshot = items.slice();
  const entries = [];
  for (const item of snapshot) {
    for (const entry of item.entries) entries.push({ ...entry });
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
    if (notice) notice.hidden = true;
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
