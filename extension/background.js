// KingDove Studio MV3 下载助手 PoC（仅侧载自用，不上架商店）。
// 1) chrome.downloads.download 的 headers 在 Chrome 中禁传 Referer，故用 DNR modifyHeaders(set) 补 Referer；
// 2) DNR 规则仅为插件发起的具体下载 URL 临时创建，下载完成/中断立即清除，不影响日常浏览器访问；
// 3) 规则匹配限定目标 urlFilter，【不限制 initiatorDomains】，否则扩展自身发起的下载不会命中。
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const RULE_ID_BASE = 10000;
let nextRuleId = RULE_ID_BASE;
const activeRules = new Map();

function safeRelativePath(raw) {
  const cleaned = String(raw || 'download')
    .replace(/[\\:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/')
    .slice(0, 200);
  return cleaned || 'download';
}

function refererForUrl(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (host === 'music.126.net' || host.endsWith('.music.126.net')) return 'https://music.163.com/';
    return 'https://www.bilibili.com/';
  } catch (e) {
    return '';
  }
}

async function addTempRefererRule(url, referer) {
  if (!referer) return 0;
  const id = nextRuleId++;
  const rule = {
    id: id,
    priority: 10,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'Referer', operation: 'set', value: referer },
        { header: 'User-Agent', operation: 'set', value: DEFAULT_UA },
      ],
    },
    condition: {
      urlFilter: url,
      resourceTypes: ['main_frame', 'other', 'xmlhttprequest', 'media'],
    },
  };
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] });
    activeRules.set(id, { downloadId: null, createdAt: Date.now() });
    return id;
  } catch (err) {
    console.warn('[kd-ext] DNR rule failed', err && err.message);
    return 0;
  }
}

async function removeRule(ruleId) {
  if (!ruleId) return;
  activeRules.delete(ruleId);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch (e) {}
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || !delta.state) return;
  const st = delta.state.current;
  if (st !== 'complete' && st !== 'interrupted') return;
  for (const entry of Array.from(activeRules.entries())) {
    if (entry[1].downloadId === delta.id) removeRule(entry[0]);
  }
});

async function pruneStaleRules() {
  try {
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    if (activeRules.size === 0) {
      const stale = existing.filter((r) => r.id >= RULE_ID_BASE).map((r) => r.id);
      if (stale.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
    }
  } catch (e) {}
}

async function startOneDownload(item) {
  const url = String((item && item.url) || '');
  if (!/^https?:\/\//i.test(url)) throw new Error('非法下载地址');
  const referer = (item && item.referer) || refererForUrl(url);
  const ruleId = await addTempRefererRule(url, referer);
  const filename = safeRelativePath(item && item.filename);
  try {
    const downloadId = await chrome.downloads.download({
      url: url,
      filename: filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    if (ruleId) {
      const info = activeRules.get(ruleId);
      if (info) info.downloadId = downloadId;
    }
    return { downloadId: downloadId, filename: filename, ruleId: ruleId };
  } catch (err) {
    await removeRule(ruleId);
    throw err;
  }
}

async function callAria2(rpcUrl, secret, items) {
  const base = String(rpcUrl || 'http://127.0.0.1:6800/jsonrpc');
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/jsonrpc$/.test(base)) {
    throw new Error('RPC 地址仅允许本机 http://127.0.0.1:端口/jsonrpc');
  }
  if (!secret) throw new Error('必须提供 aria2 rpc-secret');
  const calls = items.slice(0, 50).map((item, idx) => {
    const rel = safeRelativePath(item.filename);
    const parts = rel.split('/');
    const opts = {
      out: parts.pop() || ('file_' + idx),
      referer: item.referer || refererForUrl(item.url),
      'user-agent': DEFAULT_UA,
      'max-connection-per-server': '4',
      split: '4',
    };
    const dir = parts.join('/');
    if (dir) opts.dir = dir;
    return {
      jsonrpc: '2.0',
      method: 'aria2.addUri',
      id: 'kd-' + Date.now() + '-' + idx,
      params: ['token:' + secret, [item.url], opts],
    };
  });
  const payload = calls.length === 1 ? calls[0] : { jsonrpc: '2.0', method: 'system.multicall', id: 'kd-batch', params: [calls] };
  const res = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error('aria2 HTTP ' + res.status);
  return await res.json();
}

chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  let senderHost = '';
  try { senderHost = new URL(sender.url || '').hostname; } catch (e) {}
  if (senderHost !== 'studio.sumuxi.cfd' && senderHost !== '127.0.0.1' && senderHost !== 'localhost') {
    sendResponse({ ok: false, error: '来源不被允许' });
    return false;
  }
  (async () => {
    try {
      if (!msg || !msg.type) throw new Error('缺少 type');
      if (msg.type === 'ping') {
        sendResponse({ ok: true, name: 'KingDove Studio 下载助手', version: '0.1.0', dnr: true });
        return;
      }
      if (msg.type === 'download') {
        const r = await startOneDownload(msg.item || {});
        sendResponse({ ok: true, result: r });
        return;
      }
      if (msg.type === 'batchDownload') {
        const items = Array.isArray(msg.items) ? msg.items.slice(0, 50) : [];
        const results = [];
        for (const item of items) {
          try { results.push({ ok: true, result: await startOneDownload(item) }); }
          catch (e) { results.push({ ok: false, error: String(e && e.message || e) }); }
        }
        sendResponse({ ok: true, results: results });
        return;
      }
      if (msg.type === 'pushAria2') {
        const items = Array.isArray(msg.items) ? msg.items.slice(0, 50) : [];
        const r = await callAria2(msg.rpcUrl, msg.rpcSecret, items);
        sendResponse({ ok: true, result: r });
        return;
      }
      throw new Error('未知的 type: ' + msg.type);
    } catch (err) {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    }
  })();
  return true;
});

chrome.runtime.onStartup.addListener(pruneStaleRules);
pruneStaleRules();
