// 客户端兼容性静态检查：
// 1) 扫描 public/assets/js/*.js（除 *.legacy.js 与 vendor）及 endfield/{fx,dial}.js，
//    禁止可选链、空值合并、字面量动态 import(...)、未兜底的 .getAnimations(、
//    .matchAll(、.replaceChildren(、Promise.allSettled( 与 :is() 选择器；
// 2) 重建 app/content/admin 三个 legacy IIFE 包并与磁盘产物逐字节比较（存在且最新）；
// 3) 解析 legacy 产物并确认无残余 import / export / ?. / ?? / ES2018+ 语法。
// 任一项不通过即退出码非 0。用 TypeScript AST 而不是正则：注释与字符串不会误报，
// helper 字符串 'return import(u)'、CSS 能力探测等也能正确放行。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { BUNDLES, JS_DIR, PUBLIC_DIR, ROOT, buildClient } from './build-client.mjs';

const problems = [];

function relPath(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function report(rel, sf, node, message) {
  const pos = node && node.getStart ? node.getStart(sf) : 0;
  const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
  problems.push(rel + ':' + line + '  ' + message);
}

const PROPERTY_CALL_RULES = new Map([
  ['getAnimations', '不允许未兜底的 .getAnimations( 调用（Chrome 84 才支持）；请先判断 typeof el.getAnimations'],
  ['matchAll', '不允许 .matchAll( 调用（Chrome 73 才支持），请改用 RegExp.exec 循环'],
  ['replaceChildren', '不允许 .replaceChildren( 调用（Chrome 86 才支持），请改用 removeChild 循环'],
  ['allSettled', '不允许 Promise.allSettled( 调用（Chrome 76 才支持），请用本地 helper'],
]);

// 模块源码检查：命中即记入 problems。
function checkSource(rel, code) {
  const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function visit(node) {
    if (node.questionDotToken) {
      report(rel, sf, node, '不允许可选链 ?.（Chrome 80 才支持）');
    }
    if (node.kind === ts.SyntaxKind.BinaryExpression) {
      if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
        report(rel, sf, node, '不允许空值合并 ??（Chrome 80 才支持）');
      }
    }
    if (node.kind === ts.SyntaxKind.CallExpression) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        report(rel, sf, node, '不允许字面量动态 import(...)，请改用 common.js 导出的 loadModule()');
      } else if (callee.kind === ts.SyntaxKind.PropertyAccessExpression) {
        const name = callee.name.text;
        if (PROPERTY_CALL_RULES.has(name)) report(rel, sf, node, PROPERTY_CALL_RULES.get(name));
        if (name === 'forEach' && callee.expression.kind === ts.SyntaxKind.CallExpression) {
          const innerExpr = callee.expression.expression;
          const dollarChar = String.fromCharCode(36);
          if (innerExpr.kind === ts.SyntaxKind.Identifier && innerExpr.text === dollarChar) {
            report(rel, sf, node, '不允许对单 $ 选择器返回值调用 .forEach（$ 只返回单个元素；多元素请用双 $ 选择器 $$.forEach）');
          }
        }
      }
    }
    // boot.js 里的 CSS.supports('selector(:is(*))') 是能力探测，不是页面选择器，放过。
    if (ts.isStringLiteralLike(node) && /:is\s*\(/.test(node.text) && !/selector\(:is\(/.test(node.text)) {
      report(rel, sf, node, '不允许 :is() 选择器（Chrome 88 才支持），请改用逗号分隔的普通选择器');
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

// legacy 产物检查：IIFE 包不允许残留 import / export，且不能含 ES2018+ / Chrome 80+ 语法。
// 注意：.getAnimations( 等属性调用压缩后仍会出现（源码里的 el['getAnimations'] 会被 esbuild
// 还原成点访问），它们已被 typeof 兜底，因此不按源码规则拦截。
function checkBundle(rel, code) {
  const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function isAsyncFunctionLike(node) {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    if (!mods) return false;
    return mods.some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword);
  }
  function visit(node) {
    if (node.questionDotToken) report(rel, sf, node, 'legacy 产物残留可选链 ?.');
    if (node.kind === ts.SyntaxKind.BinaryExpression) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.QuestionQuestionToken) report(rel, sf, node, 'legacy 产物残留空值合并 ??');
      if (op === ts.SyntaxKind.QuestionQuestionEqualsToken || op === ts.SyntaxKind.BarBarEqualsToken || op === ts.SyntaxKind.AmpersandAmpersandEqualsToken) {
        report(rel, sf, node, 'legacy 产物含逻辑赋值运算符（ES2021）');
      }
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isExportAssignment(node) || ts.isImportEqualsDeclaration(node)) {
      report(rel, sf, node, 'legacy 产物残留 import / export（应为自包含 IIFE）');
    }
    if (node.kind === ts.SyntaxKind.CallExpression && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      report(rel, sf, node, 'legacy 产物残留动态 import(...)');
    }
    if (node.kind === ts.SyntaxKind.MetaProperty) {
      report(rel, sf, node, 'legacy 产物残留 import.meta / new.target 元属性');
    }
    if (node.kind === ts.SyntaxKind.CatchClause && !node.variableDeclaration) {
      report(rel, sf, node, 'legacy 产物含可选 catch 绑定（ES2019），target es2017 未降级');
    }
    if (ts.isForOfStatement(node) && node.awaitModifier) {
      report(rel, sf, node, 'legacy 产物含 for await（ES2018），target es2017 未降级');
    }
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.asteriskToken && isAsyncFunctionLike(node)) {
      report(rel, sf, node, 'legacy 产物含 async generator（ES2018），target es2017 未降级');
    }
    if (ts.isSpreadAssignment(node)) {
      report(rel, sf, node, 'legacy 产物含对象展开（ES2018），target es2017 未降级');
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

async function main() {
  // ---------- 1. 扫描模块源码 ----------
  const sourceFiles = [];
  for (const name of readdirSync(JS_DIR).sort()) {
    if (!name.endsWith('.js') || name.endsWith('.legacy.js')) continue;
    const full = path.join(JS_DIR, name);
    if (!statSync(full).isFile()) continue;
    sourceFiles.push(full);
  }
  for (const name of ['fx.js', 'dial.js']) {
    sourceFiles.push(path.join(PUBLIC_DIR, 'assets', 'endfield', name));
  }
  for (const file of sourceFiles) checkSource(relPath(file), readFileSync(file, 'utf8'));

  // ---------- 2. 重建内存产物，校验磁盘产物存在且最新 ----------
  let outputs = [];
  try {
    outputs = await buildClient({ write: false, logLevel: 'silent' });
  } catch (error) {
    problems.push('build:client 失败，无法校验 legacy 产物：' + (error && error.message ? error.message : String(error)));
  }
  for (const output of outputs) {
    const rel = relPath(output.outfile);
    if (!existsSync(output.outfile)) {
      problems.push(rel + ':0  legacy 产物不存在，请运行 npm run build:client');
      continue;
    }
    const code = readFileSync(output.outfile, 'utf8');
    if (!output.contents || !Buffer.from(code, 'utf8').equals(output.contents)) {
      problems.push(rel + ':0  legacy 产物已过期（与当前源码重建结果不一致），请运行 npm run build:client');
    }
    try {
      new vm.Script(code, { filename: rel });
    } catch (error) {
      problems.push(rel + ':0  legacy 产物无法解析：' + (error && error.message ? error.message : String(error)));
      continue;
    }
    checkBundle(rel, code);
  }
  for (const bundle of BUNDLES) {
    if (!outputs.some((item) => item.output === bundle.output)) {
      problems.push('public/assets/js/' + bundle.output + ':0  未生成产物');
    }
  }

  // ---------- 3. 汇总 ----------
  if (problems.length) {
    console.error('check:client 失败，共 ' + problems.length + ' 处：');
    for (const item of problems) console.error('  x ' + item);
    process.exitCode = 1;
    return;
  }
  console.log(
    'check:client OK：扫描 ' + sourceFiles.length + ' 个模块源文件；' +
    outputs.length + ' 个 legacy 产物存在且最新，无禁用语法/API。',
  );
}

main().catch((error) => {
  console.error('check:client 运行失败：' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
