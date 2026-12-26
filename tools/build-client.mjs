// 打包旧内核（Chrome 55-60 等无 ES Module 的浏览器）可用的 IIFE 兼容包。
// 入口与产物：
//   app.js     -> public/assets/js/app.legacy.js
//   content.js -> public/assets/js/content.legacy.js
//   admin.js   -> public/assets/js/admin.legacy.js
// 产物提交进仓库，由 .github/workflows/deploy.yml 在部署前重建并校验（npm run check:client）。
import { build } from 'esbuild';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const JS_DIR = path.join(PUBLIC_DIR, 'assets', 'js');
export const BUNDLES = [
  { entry: 'app.js', output: 'app.legacy.js' },
  { entry: 'content.js', output: 'content.legacy.js' },
  { entry: 'admin.js', output: 'admin.legacy.js' },
];

// 站点模块用 /assets/xxx 绝对路径互相引用；esbuild 默认会把它当文件系统绝对路径，
// 这里映射到 public/assets/xxx。裸包名（node_modules）不拦截，交给 esbuild 默认解析。
export const publicAssetsPlugin = {
  name: 'public-assets',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^\/assets\// }, (args) => {
      const target = path.join(PUBLIC_DIR, args.path.replace(/^\/+/, ''));
      if (!existsSync(target)) {
        return { errors: [{ text: '无法解析站点资源导入：' + args.path + '（' + target + '）' }] };
      }
      return { path: target };
    });
  },
};

// write=false 时返回内存中的产物（check:client 用它比较磁盘上的产物是否最新）。
export async function buildClient({ write = true, logLevel = 'warning' } = {}) {
  const results = [];
  for (const bundle of BUNDLES) {
    const outfile = path.join(JS_DIR, bundle.output);
    const result = await build({
      entryPoints: [path.join(JS_DIR, bundle.entry)],
      outfile,
      bundle: true,
      format: 'iife',
      target: ['es2017'],
      minify: true,
      write,
      charset: 'utf8',
      legalComments: 'none',
      platform: 'browser',
      plugins: [publicAssetsPlugin],
      logLevel,
    });
    results.push({
      entry: bundle.entry,
      output: bundle.output,
      outfile,
      contents: result.outputFiles && result.outputFiles.length ? Buffer.from(result.outputFiles[0].contents) : null,
    });
  }
  return results;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const started = Date.now();
  await buildClient();
  for (const bundle of BUNDLES) {
    const outfile = path.join(JS_DIR, bundle.output);
    const size = readFileSync(outfile).length;
    console.log('built ' + path.relative(ROOT, outfile) + ' (' + size + ' bytes)');
  }
  console.log('build:client done in ' + (Date.now() - started) + 'ms');
}
