# KingDove Studio · Agent 上手指南

> 面向协作者/Agent 的精简说明（纳入 git）。更详细的实现笔记与踩坑记录在本机 .agent-memory/（已被 .gitignore 忽略，不随仓库走）。

## 这是什么
Cloudflare Workers 单 Worker 项目：静态前端（Workers Assets）+ JSON API + Durable Object Stats（用量/错误/反馈，兼作短缓存、限流计数与账号 / 设置 / 登录态的存储）+ KV（只剩镜像备份与兼容读取）。功能 = 网易云音乐解析与下载、哔哩哔哩解析与下载（含 TV 源「去水印解析」）、浏览器内 ZIP/转码/重封装。

## 目录
- src/index.ts：入口（路由循环；无 scheduled）
- src/routes/*：业务路由（proxy、dl、img(在 proxy.ts)、admin、netease、bilibili、visit、client-errors、feedback、diag）
- src/services/bilibili.ts、src/services/netease.ts：解析服务
- src/lib/api-relay.ts（代理节点链）、sign.ts（HMAC 链接）、proxy.ts（流式代理/图片）、bili-tv.ts（TV 源）、http.ts、ratelimit.ts、cache-store.ts（短缓存 / 限流计数的 DO 存取）、crypto.ts；store.ts 在 src/store.ts
- src/durable/stats.ts：统计/错误/反馈 + 短缓存 / 限流计数（/cache/*、/counter/incr）SQLite DO
- public/：静态页面；public/assets/js 改完必须 npm run build:client；public/_headers 是 CSP 等响应头
- edgeone/bili-relay/：EdgeOne 中转源码镜像（真实部署项目目录含 .edgeone/.env，不进仓库）
- tests/*.test.mjs：node --test（esbuild 打包 TS 到 os.tmpdir 再跑）
- docs/：API.md、OPERATIONS.md、SEO.md
- .agent-memory/：本机长期记忆（gitignored）

## 常用命令
- npx tsc --noEmit ：类型检查
- npm test ：node --test tests/*.test.mjs
- npm run build:client ：生成 public/assets/js/{app,content,admin}.legacy.js（必须提交）
- npm run check:client ：校验旧浏览器语法与 legacy 产物最新
- npm run check:seo ：SEO 静态校验
- npm run dev:node ：本地 Node 运行器（内存 KV/统计，默认 :8792）

## 必须知道的约定
1. 推送即上线：推 main 触发 GitHub Actions 自动部署 Worker。未经用户同意不要 commit/push/deploy。
2. EdgeOne 中转：先部署 relay（在你的 relay 项目目录执行 `edgeone makers deploy --name <项目名> --area overseas`）再推 Worker；仓库里的 relay 源码要与部署目录一致；relay 密钥在 EdgeOne 环境变量 BILI_RELAY_SECRET，Worker 端在后台「API 代理」里配节点地址与密钥。
3. 代理节点与平台路由：Settings.api = { proxies[], routing: { bilibili:[], netease:[] } }；节点类型 relay（中转）或 direct（主 Worker 直连）。默认 bilibili:['edgeone']、netease:['direct']。412/风控码只换 relay 节点，不落 direct。
4. 下载方式继承：public/assets/js/settings.js 的 getDownloadMode()（auto/native/tool）与 getToolKind()（idm/aria2）；不要另造下载模式。
5. 去水印解析 = TV 源（channel=tv，显式按钮，仅单视频、≤1080P、无 MP4、无番剧）；Web 路径是默认，不能被回退。
6. 不要写死任何代理 URL/密钥；不要提交 .dev.vars、.env、.agent-memory。
7. 改 public/*.html 内联脚本 → 重算 public/_headers CSP 的 sha256(base64) hash（有 tests/headers-csp.test.mjs 校验）。
8. 存储分工：KV 免费额度只有 1000 次写/天，写满会全站报 `KV put() limit exceeded for the day`。所有读写统一经 src/lib/cache-store.ts 走 SQLite Durable Object（实例名 'cache'，表 cache_kv）：`cacheGetJson/cacheSetJson/cacheDelete/counterIncr` 用于短缓存（cache:ne:* / cache:bili:* / cache:relay:fail:*）与限流计数（rl:*）；`storeGetText/storeGetJson/storeSetText/storeDelete` 用于设置、账号、Cookie、登录态、扫码会话（ttlSec = 0 表示永不过期，写入时另镜像一份到 KV 作备份）。新增存储不要再直接 env.KV.put。
9. 前端源码保持 ES2017（无 ?. / ??）并跑 build:client；innerHTML 一律 esc()；服务端 JSON 读取用 readJson（64KB 上限）。
