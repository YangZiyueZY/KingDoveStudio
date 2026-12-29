// 服务端 URL / 文本 / 任务输入脱敏工具：所有持久化与日志写入前统一去除签名参数、Cookie 与密钥。

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;
const LONG_TOKEN_SEGMENT_RE = /^[a-zA-Z0-9_+=%-]{28,}$/;

function stripUrlSecrets(raw: string): string {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      const cut = trimmed.split(/[?#]/)[0] || '';
      return cut.slice(0, 200);
    }
    const segments = parsed.pathname.split('/').filter(Boolean);
    // 只保留前 1-2 段安全路径；长签名段直接丢弃
    const safeSegments: string[] = [];
    for (const seg of segments) {
      if (safeSegments.length >= 2) break;
      if (LONG_TOKEN_SEGMENT_RE.test(seg) || /[=]{1,2}$/.test(seg)) break;
      safeSegments.push(seg.slice(0, 48));
    }
    const path = safeSegments.length ? '/' + safeSegments.join('/') : '/';
    return parsed.protocol + '//' + parsed.hostname + path;
  } catch {
    return (trimmed.split(/[?#]/)[0] || '').replace(/(https?:\/\/)[^@/\s]+@/i, '$1[redacted]@').slice(0, 200);
  }
}

function relativePathRedacted(input: string): string {
  const noHash = input.split('#')[0] || '';
  const qAt = noHash.indexOf('?');
  const path = qAt >= 0 ? noHash.slice(0, qAt) : noHash;
  if (qAt < 0) return path.slice(0, 200);
  // 相对签名路径只提取白名单 kind 或 fn 扩展名，绝不保留 u=、sig=、bk=、exp= 原文
  const params = new URLSearchParams(noHash.slice(qAt + 1));
  const kind = params.get('kind');
  if (kind && /^[a-z0-9_-]{1,20}$/i.test(kind)) return (path + '?kind=' + kind).slice(0, 200);
  const fn = params.get('fn');
  if (fn) {
    const extMatch = /\.([a-z0-9]{1,6})$/i.exec(fn);
    if (extMatch) return (path + '?ext=' + extMatch[1].toLowerCase()).slice(0, 200);
  }
  return path.slice(0, 200);
}

/** URL 脱敏：去掉 query/hash/userinfo，路径只保留前 1-2 段；本站签名路径仅保留 kind 或 fn 扩展名。 */
export function redactUrlString(input: unknown): string {
  if (input === null || input === undefined) return '';
  const text = String(input).replace(CONTROL_CHARS_RE, ' ').trim();
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return stripUrlSecrets(text);
  // 文本中内嵌的 URL 也一并脱敏
  if (/https?:\/\//i.test(text)) return sanitizeTextSecrets(text, 300);
  if (text.startsWith('/')) return relativePathRedacted(text);
  const hostMatch = /^([a-z0-9.-]+\.[a-z]{2,})(?:[/?#].*)?$/i.exec(text);
  if (hostMatch) return hostMatch[1].toLowerCase().slice(0, 120);
  return text.split(/[?#]/)[0].slice(0, 120);
}

const SECRET_ASSIGN_RE = /(cookie|set-cookie|sessdata|bili_jct|dedeuserid|music_u|music_a|authorization|proxy-authorization|bearer|token|access_token|refresh_token|sig|sign|secret|password)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s;,]+)/gi;

/** 文本脱敏：URL 去 query，抹除 cookie/SESSDATA/MUSIC_U/Authorization/Bearer 等敏感赋值，去控制字符并截断。 */
export function sanitizeTextSecrets(text: unknown, maxLen = 500): string {
  if (text === null || text === undefined) return '';
  let out = String(text).replace(/https?:\/\/[^\s"'<>）)]+/gi, (url) => redactUrlString(url));
  out = out.replace(/bearer\s+[a-z0-9._~+/=-]{6,}/gi, 'Bearer [redacted]');
  out = out.replace(SECRET_ASSIGN_RE, (_m, key: string, sep: string) => key.toLowerCase() + sep + '[redacted]');
  // 兜底抹除 query 样式的签名参数赋值
  out = out.replace(/([?&](?:u|bk|sig|exp)=)[^\s&#]+/gi, '$1[redacted]');
  out = out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  return out.slice(0, Math.max(1, maxLen));
}

const BV_RE = /BV1[a-zA-Z0-9]{9}/;
const AV_RE = /\bav(\d{1,12})\b/i;
const EP_SS_RE = /\b(ep|ss)(\d{1,12})\b/i;

/** 任务输入脱敏：作品 ID + 域名为主；纯搜索词截断到 60 字并去引号/控制字符，不保留完整 query。 */
export function redactTaskInput(input: unknown): string {
  if (input === null || input === undefined) return '';
  const raw = String(input).replace(CONTROL_CHARS_RE, ' ').trim();
  if (!raw) return '';
  const bv = BV_RE.exec(raw);
  const av = AV_RE.exec(raw);
  const epss = EP_SS_RE.exec(raw);
  const workId = bv ? bv[0] : av ? 'av' + av[1] : epss ? epss[1].toLowerCase() + epss[2] : '';
  if (/^https?:\/\//i.test(raw) || /(^|\s)(?:www\.)?(?:bilibili\.com|b23\.tv|music\.163\.com|163\.com)\//i.test(raw)) {
    let hostname = '';
    try {
      const normalized = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw.replace(/^www\./i, '');
      hostname = new URL(normalized).hostname.toLowerCase();
    } catch {
      const m = /([a-z0-9.-]+\.[a-z]{2,})/i.exec(raw);
      hostname = m ? m[1].toLowerCase() : '';
    }
    if (workId) return (hostname + '/' + workId).slice(0, 120);
    if (hostname) return hostname.slice(0, 120);
  }
  if (workId) return workId;
  const pureNum = /^\s*(\d{1,12})\s*$/.exec(raw);
  if (pureNum) return pureNum[1];
  const cleaned = raw.replace(/["'“”‘’`]/g, '').replace(/\s+/g, ' ').trim();
  const noQuery = cleaned.split('?')[0].trim();
  return (noQuery || '[search]').slice(0, 60);
}
