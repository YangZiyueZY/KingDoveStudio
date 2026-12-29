#!/usr/bin/env node
/**
 * 家中独立小号扫码登录脚本：生成本地 login-qr.svg，用手机 B 站 App 扫码并确认，
 * 成功后把家中小号 Cookie 写入 HOME_COOKIE_FILE（权限 0600）。不会上传到任何外部服务。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import readline from 'node:readline/promises';

const dir = path.dirname(fileURLToPath(import.meta.url));
const corePath = pathToFileURL(path.join(dir, 'dist', 'bili-core.mjs')).href;
const { createBiliQr, pollBiliQr } = await import(corePath);

const cookieFile = process.env.HOME_COOKIE_FILE || path.join(dir, 'home-cookie.txt');
const kvMap = new Map();
const envStub = {
  KV: {
    async get(k) { return kvMap.has(k) ? kvMap.get(k) : null; },
    async put(k, v) { kvMap.set(k, String(v)); },
    async delete(k) { kvMap.delete(k); },
  },
};

async function run() {
  console.log('[home] 正在向 B 站申请登录二维码（走家中当前直连出口）…');
  const qr = await createBiliQr(envStub);
  const svgPath = path.join(process.cwd(), 'login-qr.svg');
  fs.writeFileSync(svgPath, qr.qrSvg, 'utf8');
  console.log('\n请用 B 站 App「扫一扫」扫描以下二维码链接，或打开本地文件扫码：');
  console.log('  本地 SVG 文件：' + svgPath);
  console.log('  登录链接：' + qr.url);
  console.log('（强烈建议登录家中独立小号，而不是主站主账号）\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await rl.question('二维码已准备好，按回车开始轮询扫码状态（Ctrl+C 退出）…');
  rl.close();

  const deadline = Date.now() + 4 * 60 * 1000;
  let lastState = '';
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const res = await pollBiliQr(envStub, qr.key);
    if (res.state !== lastState) {
      console.log('  状态：' + res.message);
      lastState = res.state;
    }
    if (res.state === 'success' && res.cookie) {
      fs.writeFileSync(cookieFile, res.cookie + '\n', { mode: 0o600 });
      fs.chmodSync(cookieFile, 0o600);
      try { fs.unlinkSync(svgPath); } catch (e) { /* 清理二维码文件 */ }
      console.log('\n登录成功（账号：' + ((res.profile && res.profile.name) || '未知') +
        '，会员：' + ((res.profile && res.profile.vipLabel) || '普通账号') + '）');
      console.log('Cookie 已保存到本地 0600 文件：' + cookieFile);
      console.log('请重启 betterstudio-home 服务使新 Cookie 生效。');
      return;
    }
    if (res.state === 'expired' || res.state === 'error') {
      console.error('登录中止：' + res.message);
      process.exit(1);
    }
  }
  console.error('扫码超时，请重新运行 node login.mjs');
  process.exit(1);
}

run().catch((err) => {
  console.error('登录脚本失败：', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
