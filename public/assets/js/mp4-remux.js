// 浏览器内把 B 站 DASH 的 fMP4 视频轨 + AAC 音频轨重封装为单个 MP4。
// 只做容器合并（remux），不重新编码；使用 Mediabunny（MPL-2.0），按需加载。

import { loadModule } from './common.js';

function abortError() {
  try { return new DOMException('已取消', 'AbortError'); } catch (error) { const err = new Error('已取消'); err.name = 'AbortError'; return err; }
}

/**
 * @param {{ videoBlob: Blob, audioBlob: Blob, onProgress?: (ratio: number, stage: string) => void, signal?: AbortSignal }} options
 * @returns {Promise<Blob>}
 */
export async function remuxToMp4({ videoBlob, audioBlob, onProgress, signal } = {}) {
  if (!videoBlob || !audioBlob) throw new Error('缺少视频轨或音频轨');
  const mod = await loadModule('/assets/vendor/mediabunny.min.mjs');
  const {
    Input, ALL_FORMATS, BlobSource, Output, Mp4OutputFormat, BufferTarget,
    EncodedPacketSink, EncodedVideoPacketSource, EncodedAudioPacketSource,
  } = mod;
  const checkAbort = () => { if (signal && signal.aborted) throw abortError(); };
  const report = (ratio, stage) => {
    if (typeof onProgress !== 'function') return;
    try { onProgress(Math.max(0, Math.min(1, Number(ratio) || 0)), stage || ''); } catch (error) { /* 进度回调失败不影响合并 */ }
  };
  checkAbort();
  report(0.01, '解析视频轨');
  const videoInput = new Input({ source: new BlobSource(videoBlob), formats: ALL_FORMATS });
  const audioInput = new Input({ source: new BlobSource(audioBlob), formats: ALL_FORMATS });
  const videoTrack = await videoInput.getPrimaryVideoTrack();
  const audioTrack = await audioInput.getPrimaryAudioTrack();
  if (!videoTrack) throw new Error('视频轨没有可用视频流');
  if (!audioTrack) throw new Error('音频轨没有可用音频流');
  const videoCodec = await videoTrack.getCodec();
  const audioCodec = await audioTrack.getCodec();
  if (!videoCodec) throw new Error('无法识别视频编码');
  if (!audioCodec) throw new Error('无法识别音频编码');
  const videoConfig = await videoTrack.getDecoderConfig();
  const audioConfig = await audioTrack.getDecoderConfig();
  if (!videoConfig || !audioConfig) throw new Error('无法获取音视频解码配置');
  const videoDuration = Math.max(0.001, Number(await videoInput.computeDuration()) || 0);
  const audioDuration = Math.max(0.001, Number(await audioInput.computeDuration()) || 0);
  checkAbort();
  report(0.03, '准备合并');
  const videoSource = new EncodedVideoPacketSource(videoCodec);
  const audioSource = new EncodedAudioPacketSource(audioCodec);
  const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
  output.addVideoTrack(videoSource);
  output.addAudioTrack(audioSource);
  await output.start();
  try {
    let videoCount = 0;
    let audioCount = 0;
    const videoSink = new EncodedPacketSink(videoTrack);
    let first = true;
    for await (const packet of videoSink.packets()) {
      checkAbort();
      await videoSource.add(packet, first ? { decoderConfig: videoConfig } : undefined);
      first = false;
      videoCount += 1;
      if (videoCount % 30 === 0) report(0.05 + 0.7 * Math.min(1, packet.timestamp / videoDuration), '合并视频轨');
    }
    report(0.76, '合并音频轨');
    const audioSink = new EncodedPacketSink(audioTrack);
    first = true;
    for await (const packet of audioSink.packets()) {
      checkAbort();
      await audioSource.add(packet, first ? { decoderConfig: audioConfig } : undefined);
      first = false;
      audioCount += 1;
      if (audioCount % 60 === 0) report(0.76 + 0.2 * Math.min(1, packet.timestamp / audioDuration), '合并音频轨');
    }
    checkAbort();
    report(0.98, '写入 MP4');
    await output.finalize();
    const buffer = output.target.buffer;
    if (!buffer) throw new Error('MP4 输出为空');
    report(1, '完成');
    return new Blob([buffer], { type: 'video/mp4' });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    throw new Error('浏览器端 MP4 合并失败：' + (error && error.message ? error.message : String(error)));
  }
}
