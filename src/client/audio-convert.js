// 浏览器内网易云音频格式转换：解码 / 重编码全部在用户浏览器本地完成。
// 由 `npm run build:audio` 构建为 public/assets/vendor/audio-convert.js，按需动态加载。
// 目标格式：MP3 / FLAC / WAV（不含需要额外专利/许可的 AAC/M4A）。
import decodeMp3 from '@audio/decode-mp3';
import decodeFlac from '@audio/decode-flac';
import decodeWav from '@audio/decode-wav';
import encodeMp3 from '@audio/encode-mp3';
import encodeFlac from '@audio/encode-flac';
import encodeWav from '@audio/encode-wav';

const TARGETS = new Set(['mp3', 'flac', 'wav']);
const MIME = { mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav' };
const BLOCK_FRAMES = 8192;

function abortError() {
  try { return new DOMException('已取消', 'AbortError'); } catch (error) { const err = new Error('已取消'); err.name = 'AbortError'; return err; }
}
function checkAbort(signal) { if (signal && signal.aborted) throw abortError(); }
function normalizeType(value) {
  const t = String(value || '').toLowerCase().trim().replace(/^\./, '');
  if (t === 'mp3' || t === 'flac' || t === 'wav') return t;
  return '';
}
function sniffType(bytes) {
  if (!bytes || bytes.length < 8) return '';
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'mp3';
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'flac';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return 'wav';
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
  return '';
}
async function decodeWithWebAudio(bytes) {
  const Ctx = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
  if (!Ctx) throw new Error('浏览器不支持解码该源格式');
  const ctx = new Ctx();
  try {
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const buffer = await ctx.decodeAudioData(copy);
    const channels = [];
    for (let i = 0; i < buffer.numberOfChannels; i += 1) channels.push(buffer.getChannelData(i));
    return { channelData: channels, sampleRate: buffer.sampleRate };
  } finally {
    try { if (typeof ctx.close === 'function') await ctx.close(); } catch (error) { /* 忽略关闭失败 */ }
  }
}

async function decodeSource(bytes, sourceType, signal) {
  checkAbort(signal);
  const type = normalizeType(sourceType) || sniffType(bytes);
  if (type === 'mp3') { try { return await decodeMp3(bytes); } catch (error) { /* 尝试按嗅探结果继续 */ } }
  if (type === 'flac') return await decodeFlac(bytes);
  if (type === 'wav') return await decodeWav(bytes);
  const sniffed = sniffType(bytes);
  if (sniffed && sniffed !== type) {
    if (sniffed === 'mp3') return await decodeMp3(bytes);
    if (sniffed === 'flac') return await decodeFlac(bytes);
    if (sniffed === 'wav') return await decodeWav(bytes);
  }
  // 其他源格式（如 M4A/AAC、Ogg）交给浏览器原生解码器；解码失败再由调用方提示保持原始格式。
  if (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) return await decodeWithWebAudio(bytes);
  throw new Error('暂不支持转换该源格式：' + (sourceType || type || '未知') + '（可先保持原始格式）');
}

function concatBytes(chunks, head) {
  let total = 0;
  for (const chunk of chunks) total += chunk ? chunk.length : 0;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { if (chunk && chunk.length) { out.set(chunk, offset); offset += chunk.length; } }
  if (head && head.length) out.set(head.subarray(0, Math.min(head.length, out.length)), 0);
  return out;
}

async function encodeStream(createEncoder, channelData, signal, onProgress) {
  const frames = channelData[0] ? channelData[0].length : 0;
  if (!frames) throw new Error('源音频没有可编码的采样');
  const encoder = await createEncoder();
  const chunks = [];
  try {
    for (let offset = 0; offset < frames; offset += BLOCK_FRAMES) {
      checkAbort(signal);
      const end = Math.min(frames, offset + BLOCK_FRAMES);
      const block = channelData.map((channel) => channel.subarray(offset, end));
      const part = await encoder.encode(block);
      if (part && part.length) chunks.push(part);
      onProgress?.(0.12 + 0.82 * (end / frames), '编码');
    }
    const tail = await encoder.flush();
    if (tail && tail.length) chunks.push(tail);
    const head = typeof encoder.head === 'function' ? encoder.head() : null;
    return concatBytes(chunks, head);
  } finally {
    try { if (typeof encoder.free === 'function') encoder.free(); } catch (error) { /* 忽略释放失败 */ }
  }
}

async function encodeTarget(target, channelData, sampleRate, signal, onProgress) {
  const channels = channelData.length;
  if (target === 'mp3') {
    const bytes = await encodeStream(() => encodeMp3({ sampleRate, channels, bitrate: 320 }), channelData, signal, onProgress);
    onProgress?.(0.97, '编码 MP3');
    return bytes;
  }
  if (target === 'flac') {
    const bytes = await encodeStream(() => encodeFlac({ sampleRate, channels, bitDepth: 24, compression: 5 }), channelData, signal, onProgress);
    onProgress?.(0.97, '编码 FLAC');
    return bytes;
  }
  if (target === 'wav') {
    const bytes = await encodeStream(() => encodeWav({ sampleRate, bitDepth: 24 }), channelData, signal, onProgress);
    onProgress?.(0.97, '编码 WAV');
    return bytes;
  }
  throw new Error('不支持的保存格式：' + target);
}

export async function convertAudioBlob({ sourceBlob, sourceType = '', targetFormat = '', tag = null, signal = null, onProgress = null } = {}) {
  void tag; // MP3/FLAC 的标签由下载任务在转换完成后统一写入；WAV 不写标签。
  if (!sourceBlob) throw new Error('缺少源音频');
  const target = normalizeType(targetFormat);
  if (!TARGETS.has(target)) throw new Error('不支持的保存格式：' + targetFormat);
  checkAbort(signal);
  onProgress?.(0.03, '解码源音频');
  const sourceBytes = new Uint8Array(await sourceBlob.arrayBuffer());
  let decoded;
  try { decoded = await decodeSource(sourceBytes, sourceType, signal); }
  catch (error) { if (error && error.name === 'AbortError') throw error; throw new Error('源音频解码失败：' + (error && error.message ? error.message : String(error))); }
  checkAbort(signal);
  const channelData = Array.isArray(decoded && decoded.channelData) ? decoded.channelData : null;
  const sampleRate = Number(decoded && decoded.sampleRate) || 0;
  if (!channelData || !channelData.length || !sampleRate) throw new Error('源音频解码结果为空');
  onProgress?.(0.1, '准备编码');
  let output;
  try { output = await encodeTarget(target, channelData, sampleRate, signal, onProgress); }
  catch (error) { if (error && error.name === 'AbortError') throw error; throw new Error('转换失败：' + (error && error.message ? error.message : String(error))); }
  checkAbort(signal);
  onProgress?.(1, '完成');
  return new Blob([output], { type: MIME[target] || 'application/octet-stream' });
}

export const AUDIO_TARGETS = ['mp3', 'flac', 'wav'];
