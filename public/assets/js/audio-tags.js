// 浏览器端音频元数据写入：把标题/歌手/专辑/歌词/封面写进 FLAC 与 MP3 文件本身。
// 只读流式改写文件头，音频帧原样拷贝；不支持或解析失败时原样透传，不破坏下载。

const COVER_CACHE = new Map();

function asciiBytes(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0x7f;
  return out;
}

function concatBytes(chunks) {
  let total = 0;
  for (const chunk of chunks) if (chunk && chunk.length) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    if (chunk && chunk.length) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
  }
  return out;
}

function u32be(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, Number(value) >>> 0, false);
  return out;
}

function u32le(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, Number(value) >>> 0, true);
  return out;
}

function writeSyncsafe(target, offset, value) {
  let n = Number(value) >>> 0;
  target[offset] = (n >>> 21) & 0x7f;
  target[offset + 1] = (n >>> 14) & 0x7f;
  target[offset + 2] = (n >>> 7) & 0x7f;
  target[offset + 3] = n & 0x7f;
}

function readSyncsafe(bytes, offset) {
  return ((bytes[offset] & 0x7f) << 21) | ((bytes[offset + 1] & 0x7f) << 14) | ((bytes[offset + 2] & 0x7f) << 7) | (bytes[offset + 3] & 0x7f);
}

function utf16leWithBom(text) {
  const value = String(text || '');
  const out = new Uint8Array(2 + value.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out[2 + i * 2] = code & 0xff;
    out[3 + i * 2] = (code >>> 8) & 0xff;
  }
  return out;
}

function extensionOf(name) {
  const match = /\.([a-z0-9]{1,6})$/i.exec(String(name || ''));
  return match ? match[1].toLowerCase() : '';
}

function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 20));
}

function abortError() {
  try { return new DOMException('已取消', 'AbortError'); } catch (error) { const err = new Error('已取消'); err.name = 'AbortError'; return err; }
}

class StreamReader {
  constructor(body) {
    this.reader = body.getReader();
    this.buffer = new Uint8Array(0);
    this.done = false;
    this.consumed = [];
  }

  async pull() {
    if (this.done) return;
    const { done, value } = await this.reader.read();
    if (done) { this.done = true; return; }
    if (!value || !value.length) return;
    const next = new Uint8Array(this.buffer.length + value.length);
    next.set(this.buffer, 0);
    next.set(value, this.buffer.length);
    this.buffer = next;
  }

  async readExact(count) {
    if (!Number.isFinite(count) || count < 0) throw new Error('音频片段长度无效');
    const out = new Uint8Array(count);
    let offset = 0;
    while (offset < count) {
      if (!this.buffer.length) {
        if (this.done) throw new Error('音频数据不完整');
        await this.pull();
        if (!this.buffer.length) continue;
      }
      const take = Math.min(count - offset, this.buffer.length);
      const piece = this.buffer.slice(0, take);
      out.set(piece, offset);
      offset += take;
      this.consumed.push(piece);
      this.buffer = this.buffer.subarray(take);
    }
    return out;
  }

  async *rest() {
    if (this.buffer.length) {
      yield this.buffer;
      this.buffer = new Uint8Array(0);
    }
    for (;;) {
      if (this.done) break;
      const { done, value } = await this.reader.read();
      if (done) { this.done = true; break; }
      if (value && value.length) yield value;
    }
  }

  async cancel() {
    try { await this.reader.cancel(); } catch (error) { /* 忽略 */ }
  }
}

async function* pipeRaw(body) {
  const reader = body.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { finished = true; break; }
      if (value && value.length) yield value;
    }
  } finally {
    if (!finished) { try { await reader.cancel(); } catch (error) { /* 忽略 */ } }
  }
}

function imageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 6 && (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)) return 'image/gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return '';
}

function imageSize(bytes, mime) {
  try {
    if (mime === 'image/png' && bytes.length >= 24) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { width: view.getUint32(16, false), height: view.getUint32(20, false), depth: 24 };
    }
    if (mime === 'image/gif' && bytes.length >= 10) {
      return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8), depth: 24 };
    }
    if (mime === 'image/jpeg') {
      let pos = 2;
      while (pos + 9 < bytes.length) {
        if (bytes[pos] !== 0xff) { pos += 1; continue; }
        let marker = bytes[pos + 1];
        pos += 2;
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (marker === 0xda || marker === 0xd9) break;
        if (pos + 1 >= bytes.length) break;
        const length = (bytes[pos] << 8) | bytes[pos + 1];
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
          return { width: (bytes[pos + 5] << 8) | bytes[pos + 6], height: (bytes[pos + 3] << 8) | bytes[pos + 4], depth: 24 };
        }
        pos += length;
      }
    }
  } catch (error) { /* 尺寸读不出时填 0 */ }
  return { width: 0, height: 0, depth: 0 };
}

async function fetchCover(url, signal) {
  if (!url) return null;
  const key = String(url);
  if (COVER_CACHE.has(key)) return COVER_CACHE.get(key);
  const job = (async () => {
    try {
      const res = await fetch(key, { credentials: 'same-origin', signal });
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!bytes.length || bytes.length > 12 * 1024 * 1024) return null;
      const headerType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const mime = imageMime(bytes) || (/^image\//.test(headerType) ? headerType : '');
      if (!mime) return null;
      const size = imageSize(bytes, mime);
      return { bytes, mime, width: size.width, height: size.height, depth: size.depth || 24 };
    } catch (error) {
      if (isAbortError(error) || (signal && signal.aborted)) throw error;
      return null;
    }
  })();
  COVER_CACHE.set(key, job);
  try {
    return await job;
  } catch (error) {
    COVER_CACHE.delete(key);
    throw error;
  }
}

function normalizeText(value) {
  return String(value == null ? '' : value).replace(/\r\n?/g, '\n').trim();
}

function parseVorbisComment(block) {
  const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
  const decoder = new TextDecoder();
  let pos = 0;
  const vendorLength = view.getUint32(pos, true);
  pos += 4;
  if (pos + vendorLength > block.length) throw new Error('VORBIS_COMMENT 无效');
  const vendor = decoder.decode(block.subarray(pos, pos + vendorLength));
  pos += vendorLength;
  if (pos + 4 > block.length) throw new Error('VORBIS_COMMENT 无效');
  const count = view.getUint32(pos, true);
  pos += 4;
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (pos + 4 > block.length) break;
    const length = view.getUint32(pos, true);
    pos += 4;
    if (pos + length > block.length) break;
    const text = decoder.decode(block.subarray(pos, pos + length));
    pos += length;
    const eq = text.indexOf('=');
    if (eq > 0) entries.push({ key: text.slice(0, eq), value: text.slice(eq + 1) });
  }
  return { vendor, entries };
}

function encodeVorbisComment(vendor, entries) {
  const encoder = new TextEncoder();
  const vendorBytes = encoder.encode(vendor || 'KingDove Studio');
  const chunks = [u32le(vendorBytes.length), vendorBytes, u32le(entries.length)];
  for (const entry of entries) {
    const bytes = encoder.encode(String(entry.key) + '=' + String(entry.value));
    chunks.push(u32le(bytes.length), bytes);
  }
  return concatBytes(chunks);
}

function buildFlacPicture(cover) {
  const mime = asciiBytes(cover.mime);
  return concatBytes([
    u32be(3),
    u32be(mime.length), mime,
    u32be(0),
    u32be(cover.width || 0), u32be(cover.height || 0), u32be(cover.depth || 24), u32be(0),
    u32be(cover.bytes.length), cover.bytes,
  ]);
}

function buildFlacHeader(blocks, tag, cover) {
  if (!blocks.length || blocks[0].type !== 0) throw new Error('FLAC STREAMINFO 缺失');
  let old = { vendor: 'KingDove Studio', entries: [] };
  const found = blocks.find((block) => block.type === 4);
  if (found) {
    try { old = parseVorbisComment(found.data); } catch (error) { old = { vendor: 'KingDove Studio', entries: [] }; }
  }
  const replaced = new Set(['TITLE', 'ARTIST', 'ALBUM', 'LYRICS', 'UNSYNCEDLYRICS', 'LYRIC']);
  const entries = old.entries.filter((entry) => !replaced.has(String(entry.key || '').toUpperCase()));
  const add = (key, value) => {
    const text = normalizeText(value);
    if (text) entries.push({ key, value: text });
  };
  add('TITLE', tag.title);
  add('ARTIST', tag.artist);
  add('ALBUM', tag.album);
  add('LYRICS', tag.lyrics);
  const commentData = encodeVorbisComment(old.vendor || 'KingDove Studio', entries);
  const outBlocks = [{ type: 0, data: blocks[0].data }];
  for (const block of blocks.slice(1)) {
    if (block.type === 1 || block.type === 4) continue;
    if (block.type === 6 && cover) continue;
    outBlocks.push(block);
  }
  outBlocks.push({ type: 4, data: commentData });
  if (cover) outBlocks.push({ type: 6, data: buildFlacPicture(cover) });
  const chunks = [asciiBytes('fLaC')];
  outBlocks.forEach((block, index) => {
    const last = index === outBlocks.length - 1 ? 0x80 : 0;
    const length = block.data.length;
    chunks.push(new Uint8Array([last | (block.type & 0x7f), (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff]));
    chunks.push(block.data);
  });
  return concatBytes(chunks);
}

async function* tagFlac(body, tag, cover, signal) {
  const reader = new StreamReader(body);
  let header = null;
  try {
    const magic = await reader.readExact(4);
    if (String.fromCharCode(...magic) !== 'fLaC') throw new Error('不是 FLAC');
    const blocks = [];
    let last = false;
    for (let i = 0; i < 256 && !last; i += 1) {
      const head = await reader.readExact(4);
      const isLast = Boolean(head[0] & 0x80);
      const type = head[0] & 0x7f;
      const length = (head[1] << 16) | (head[2] << 8) | head[3];
      const data = await reader.readExact(length);
      if (i === 0 && type !== 0) throw new Error('FLAC STREAMINFO 缺失');
      blocks.push({ type, data });
      last = isLast;
    }
    if (!last) throw new Error('FLAC 元数据块未结束');
    header = buildFlacHeader(blocks, tag, cover);
  } catch (error) {
    if (isAbortError(error) || (signal && signal.aborted)) { await reader.cancel(); throw abortError(); }
    for (const chunk of reader.consumed) yield chunk;
    yield* reader.rest();
    return;
  }
  yield header;
  yield* reader.rest();
}

function frame23(id, data) {
  const head = new Uint8Array(10);
  head.set(asciiBytes(id), 0);
  new DataView(head.buffer).setUint32(4, data.length, false);
  return concatBytes([head, data]);
}

function buildId3v23(tag, cover) {
  const frames = [];
  const addText = (id, value) => {
    const text = normalizeText(value);
    if (!text) return;
    frames.push(frame23(id, concatBytes([new Uint8Array([1]), utf16leWithBom(text)])));
  };
  addText('TIT2', tag.title);
  addText('TPE1', tag.artist);
  addText('TALB', tag.album);
  const lyrics = normalizeText(tag.lyrics);
  if (lyrics) {
    frames.push(frame23('USLT', concatBytes([new Uint8Array([1]), asciiBytes('eng'), utf16leWithBom(''), new Uint8Array([0, 0]), utf16leWithBom(lyrics)])));
  }
  if (cover) {
    frames.push(frame23('APIC', concatBytes([new Uint8Array([0]), asciiBytes(cover.mime), new Uint8Array([0]), new Uint8Array([3]), new Uint8Array([0]), cover.bytes])));
  }
  const body = concatBytes(frames);
  if (!body.length) return null;
  const header = new Uint8Array(10);
  header.set(asciiBytes('ID3'), 0);
  header[3] = 3;
  header[4] = 0;
  header[5] = 0;
  writeSyncsafe(header, 6, body.length);
  return concatBytes([header, body]);
}

async function* tagMp3(body, tag, cover, signal) {
  const reader = new StreamReader(body);
  let first3 = null;
  let tagBytes = null;
  let sawTag = false;
  try {
    first3 = await reader.readExact(3);
    if (String.fromCharCode(...first3) === 'ID3') {
      const extra = await reader.readExact(7);
      const flags = extra[2];
      const size = readSyncsafe(extra, 3);
      const skip = size + ((flags & 0x10) ? 10 : 0);
      if (skip > 0) await reader.readExact(skip);
      sawTag = true;
    }
    tagBytes = buildId3v23(tag, cover);
    if (!tagBytes) throw new Error('没有可写入的标签');
  } catch (error) {
    if (isAbortError(error) || (signal && signal.aborted)) { await reader.cancel(); throw abortError(); }
    for (const chunk of reader.consumed) yield chunk;
    yield* reader.rest();
    return;
  }
  yield tagBytes;
  if (!sawTag && first3) yield first3;
  yield* reader.rest();
}

export async function* streamAudioWithTags(body, { filename, tag, signal } = {}) {
  if (!body) return;
  const ext = extensionOf(filename);
  if (!tag || (ext !== 'flac' && ext !== 'mp3')) {
    yield* pipeRaw(body);
    return;
  }
  let cover = null;
  try {
    cover = await fetchCover(tag.coverUrl, signal);
  } catch (error) {
    if (isAbortError(error) || (signal && signal.aborted)) throw error;
    cover = null;
  }
  if (ext === 'flac') yield* tagFlac(body, tag, cover, signal);
  else yield* tagMp3(body, tag, cover, signal);
}
