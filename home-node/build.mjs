import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));

async function loadEsbuild() {
  try {
    return await import('esbuild');
  } catch (e) {
    try {
      return await import('../node_modules/esbuild/lib/main.js');
    } catch (inner) {
      throw new Error('找不到 esbuild，请先在主项目运行 npm install 或在 home-node 下 npm install');
    }
  }
}

const esbuild = await loadEsbuild();
const entryContents = [
  'export {',
  '  biliPlayinfo,',
  '  biliResolve,',
  '  biliSearch,',
  '  biliCollection,',
  '  biliSubtitles,',
  '  biliDanmaku,',
  '  biliNav,',
  '  createBiliQr,',
  '  pollBiliQr,',
  '} from "../src/services/bilibili.ts";',
  '',
].join('\n');

fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
await esbuild.build({
  stdin: { contents: entryContents, resolveDir: dir, loader: 'ts' },
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  packages: 'bundle',
  outfile: path.join(dir, 'dist', 'bili-core.mjs'),
  logLevel: 'info',
});
console.log('[home] 已生成 dist/bili-core.mjs');
