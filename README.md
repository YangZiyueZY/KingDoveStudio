
## 家庭解析节点与下载兼容（2026-12 新增）

- **三种下载方式（工作台「设置」可选）**：
  - `内置模式（默认）`：原有浏览器内流式写盘/内存 Blob、格式转换与 DASH 合并；开启「默认下载失败时询问开启兼容模式」后，只有明确的浏览器能力/写入权限/配额错误才会弹窗询问，用户取消、网络错误、上游防盗链或签名过期不会误弹。
  - `浏览器兼容模式（原生下载）`：直接调用浏览器自带下载功能（默认指向同源签名的 `/api/proxy`，由服务端补 Referer 并返回 attachment，保住中文文件名）。**开启后将无法专辑下载**（专辑批量与 ZIP 入口禁用并提示切回），不支持格式转换与歌词封面写入；B 站高清 DASH 提示切回默认模式或转下载工具模式。
  - `下载工具模式`：面向 IDM / aria2 用户。IDM 通过官方 Integration Module 扩展接管原生 attachment 下载；aria2 支持导出标准 `aria2c -i list.txt` 批量清单（自动带 `out` 中文命名、`dir` 目录、`Referer` 与桌面 UA）、复制命令/AriaNg JSON，以及默认关闭的「本机 aria2 JSON-RPC 实验推送」（强制要求 `rpc-secret`）。
- **报错监测升级**：过滤并修复 ViewTransition 过渡中止噪声；业务 `catch` 内的真实解析/下载失败通过 `observe.js` 与 `BSReport` 主动上报，包含阶段、操作 ID（前后端关联）、上游真实 HTTP 码与域名；管理后台支持告警红点、指纹聚合、按 `operationId` 查看链路、用户一键反馈（返回 `FB-` 编号）与状态/公开回复处理。
- **家庭解析节点（解大陆地域版权）**：海外节点遇到明确地域版权限制（如番剧 `playurl` 返回 `-10403`「抱歉您所在地区不可观看」）或 EdgeOne 中转基础设施故障时，可经 **Cloudflare Tunnel + Access Service Token + HMAC** 回退安徽家中独立 Node 解析服务（使用家中本地扫码登录的独立小号 Cookie，绝不转发主站账号 Cookie）。详见 [`home-node/README.md`](home-node/README.md) 与 [`docs/OPERATIONS.md`](docs/OPERATIONS.md)。
- **B 站显式 302 直连**：默认仍走 Worker 代理。管理员在后台开启「允许 B 站 302 直连」后接口才下发 `/api/dl` 直连入口，直连失败自动回退代理。
- **MV3 侧载插件 PoC（可选）**：`extension/` 目录提供侧载自用下载助手（临时 DNR 补 Referer + 原生批量落盘 + 后台推送 aria2 RPC），不上架商店、不绕过会员或地域权限，详见 [`extension/README.md`](extension/README.md)。
- **本地测试**：`npm test` 运行单元与真实 SQLite 集成测试（需 Node 22.5+ / 24）。

---
# KingDove Studio

KingDove Studio 是一个基于 Cloudflare Workers 的自托管 Web 工作台，整合**网易云音乐**与**哔哩哔哩（B 站）**的解析、搜索、试听 / 预览、下载与浏览器内打包能力。它不依赖传统服务器：静态页面由 Workers Assets 提供，接口、代理与用量统计运行在 Cloudflare 边缘，音视频文件不落服务端，ZIP 打包与部分格式转换在浏览器内完成。

> 本项目仅供个人学习与备份自己有权访问的内容使用。请遵守网易云音乐、哔哩哔哩的用户协议与当地法律，不要用于公开分发或商业用途。本项目不提供绕过付费 / 会员权限的能力，解析结果受账号权限与上游接口限制。

## 功能

### 网易云音乐

- 歌曲、歌单、专辑、声音节目（电台）链接或 ID 解析；关键词搜索支持「综合 / 单曲 / 专辑 / 歌单」，专辑与歌单结果可点「查看专辑」「查看歌单」继续载入曲目。单曲最多返回 100 首。
- 音质档位：标准、极高、无损 FLAC、Hi-Res、高清环绕声、沉浸环绕声、超清母带、杜比全景声（取决于账号权益与曲目音源）。
- 歌词、试听播放器（播放 / 暂停、进度拖动、上一首 / 下一首、顺序播放 / 单曲循环 / 随机播放、音量 / 静音、歌词同步）。
- 单曲下载、歌单 / 专辑批量下载；MP3 / FLAC 可写入标题、歌手、专辑、歌词与封面；ZIP 可附歌词、封面与说明文件。
- 下载与打包音频直连优先：管理后台开启「下载 302 直连」后，网易云音频条目优先经 `/api/dl` 302 跳转直接读取上游 CDN，失败、超时或返回 HTML 时自动回退 `/api/proxy`；该开关默认关闭，B 站与试听仍走代理。
- 浏览器内格式转换：MP3 320 kbps、FLAC 24-bit、WAV 24-bit PCM，不上传音频。

### 哔哩哔哩

- BV / av / 短链 / 番剧 ep·ss / 合集 / 收藏夹 / UP 主投稿解析；视频 / 番剧搜索。
- 清晰度档位、单文件 MP4 与 DASH 高清流、字幕、弹幕。
- 单个 1080P 及以上视频可在浏览器内把 DASH 音视频轨重封装为 MP4（不重新编码）；批量高清使用 DASH ZIP 并附带 ffmpeg 合并说明。
- 可选 EdgeOne 海外中转，降低 B 站 API 的 412 风控概率。
- 可选独立下载代理：B 站视频 / 音频 / 字幕的代理下载可拆到独立 Worker 子项目（[`bili-proxy/`](bili-proxy/)）运行；在管理后台「设置 → B 站下载代理接口」填写其地址后，主项目通过 API 签发下载链接，未配置或调用失败时回退本站 `/api/proxy`。

### 通用

- **下载不落服务端**：接口返回上游直链、带 HMAC 签名的 `/api/dl` 302 跳转链接（需开启直连开关）与 `/api/proxy` 转发链接（支持 Range）；网易云下载优先 302 直连、失败回退代理，B 站仍走代理；保存位置由用户选择。
- **浏览器内 ZIP**：歌单、专辑、合集、多 P 批量打包，使用 `fflate` 流式生成；支持 File System Access API 时边下边写盘，否则回退 Blob 下载。
- **管理后台 `/admin`**：密码登录、用量看板（今日 / 近 14 天；流量为代理流量，网易云直连跳转按已发出 302 计数）、报错监测（前端错误日志）、多账号 Cookie 管理（手动 / 扫码 / 验证 / 默认 / 启停 / 重命名 / 删除）、服务开关、默认音质 / 清晰度、网易云下载 302 直连开关、B 站下载代理接口、公告发布与下线。
- **匿名访客统计**：管理后台概览展示今日 / 近 7 日 / 近 30 日活跃访客、今日访问次数、使用用户与访客趋势；访客 ID 为浏览器 localStorage 中的随机值，服务端只存 SHA-256 哈希，不存 IP / 原始 ID、不写 Cookie；排除管理员与常见爬虫，明细保留最近 90 天。
- **前端错误日志**：工作台、管理后台与内容页会捕获脚本异常、未处理的 Promise 拒绝、资源 / 模块加载失败、主脚本启动失败与旧浏览器兼容回退失败，上报到 `POST /api/client-error` 并存入 `Stats` Durable Object。只记录错误信息、堆栈、页面路径、最小化的设备环境摘要（屏幕 / 视口 / DPR / 平台 / 核心数 / 内存 / 网络 / 能力探测与 UA），不采集 Cookie、输入内容、账号信息；IP 仅以哈希形式参与每分钟限流且不落库。只上报同源脚本/样式和同源异常，跨域第三方脚本（如 Cloudflare Insights）被拦截不算站内错误。最多保留最近 1000 条，可在后台「报错监测」按类型 / 关键词查看、刷新、一键导出（JSON）与清空。
- **旧设备兼容**：工作台 ES Module 源码保持 ES2017 语法，并由 `public/assets/js/polyfills.js` 在模块之前补齐旧 WebView 缺失的 API（`Promise.allSettled`、`matchAll`、`replaceAll`、`getAnimations`、`AbortController` 等）；不支持 ES Module 的内核会加载 `*.legacy.js`（esbuild 打出的 IIFE 包）；若模块图在部分内核上仍无法解析或加载，页面会在 `load` 后自动回退到 legacy 包。已针对 Chromium 74 / 480×640 这类低分辨率旧设备修复 CSS（`inset`、`clamp()`、`:is()` / `:has()`、flex `gap` 等）并做小屏布局适配。
- **公告弹窗**：管理后台发布的公告会随 `/api/config` 返回，工作台每次进入时展示。
- **视觉与交互**：终末地（endfield）风格主题、深浅双主题、移动端底部标签栏；无外部字体 / 图表 / 图标 CDN。

## 技术栈

- **运行时**：Cloudflare Workers（TypeScript，Wrangler 打包部署）
- **前端**：Workers Assets + 原生 ES Modules（现代浏览器）与 esbuild 生成的 IIFE 兼容包（旧浏览器），无前端框架、无 jQuery / Bootstrap / CDN
- **存储**：Workers KV（账号库、设置）+ Durable Object（SQLite，用量统计 `Stats`）
- **浏览器端处理**：`fflate`（ZIP）、`Mediabunny`（DASH → MP4 重封装）、`@audio/decode-*` / `@audio/encode-*`（音频格式转换）、`qrcode-generator`（扫码登录 SVG）
- **加密**：WebCrypto + `js-md5`（网易云 eapi AES-ECB / 签名、管理员会话 HMAC）
- **界面主题**：endfield 风格；Saira 可变字体本地托管（SIL OFL 1.1）

## 架构

```text
浏览器
  ├─ 静态页面（Workers Assets）：工作台 / 管理后台 / 指南 / SEO 页面
  └─ /api/* → Cloudflare Worker
        ├─ 网易云 / B 站解析、搜索与播放地址
        ├─ /api/dl 网易云下载 302 直连跳转（开关关闭时 302 回 /api/proxy）
        ├─ /api/proxy 签名流式转发（支持 Range）
        ├─ 管理后台 API（HMAC 会话 Cookie）
        ├─ Workers KV：账号 Cookie、设置
        ├─ Durable Object（SQLite）：用量统计
        ├─ 可选：独立 B 站下载代理 Worker（bili-proxy/，经 /api/issue 签发，直接向浏览器提供 /api/proxy）
        └─ 可选：EdgeOne 海外 relay（B 站 API 中转）
```

- 页面是静态 HTML，只有 `/api/*` 进入 Worker 运行时（`run_worker_first`）；内容页不消耗 Worker 请求额度。
- Worker 没有持久磁盘，因此下载只做直链、带签名与域名白名单的 302 跳转，或带签名、带域名白名单的流式转发。
- SEO 元数据、结构化数据、sitemap 与 RSS 由 `seo/routes.mjs` 单一数据源生成。

## 快速开始

### 前置要求

- Node.js 22+ 与 npm
- Cloudflare 账号（Wrangler 已作为 devDependency 安装）
- 可选：EdgeOne Makers 账号（仅 B 站 API 中转需要）
- 可选：独立 B 站下载代理 Worker（同一个 Cloudflare 账号，部署说明见 [`bili-proxy/README.md`](bili-proxy/README.md)）

### 1. 安装

```bash
git clone https://github.com/YangZiyueZY/KingDoveStudio.git
cd KingDoveStudio/BetterStudio
npm ci
npx wrangler login
```

### 2. 创建 KV 并修改配置

```bash
npx wrangler kv namespace create KV
```

把返回的 `id` 填入 `wrangler.jsonc` 的 `kv_namespaces[0].id` 与 `preview_id`。按需修改 `name`（Worker 名称）与 `vars`。Durable Object 迁移 `v1` 会自动创建 SQLite 类 `Stats`，无需手工建表。

### 3. 配置密钥

```bash
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET
npx wrangler secret put PROXY_SECRET
```

- `ADMIN_PASSWORD`：管理后台登录密码（必填，未配置时管理接口不可用）
- `SESSION_SECRET`：会话 / 签名密钥，至少 32 位随机串
- `PROXY_SECRET`：代理签名密钥；不设置时回退到 `SESSION_SECRET`

本地开发可复制 `.dev.vars.example` 为 `.dev.vars` 后填写同名变量。

### 4. 部署

```bash
npx wrangler deploy
```

部署后访问 `<你的 Worker 域名>/` 是工作台，`/admin` 是管理后台。工作台不展示管理后台入口与账号状态，请直接访问 `/admin`。

首次使用：进入 `/admin` 登录 → 「账号」中添加网易云 / B 站账号（支持扫码登录）→ 返回工作台。

> 部署到自己的 Cloudflare 账号前，请确认 `wrangler.jsonc` 中的 KV id、Worker 名称与 `vars` 均已替换为自己的配置；仓库中的示例配置仅供演示。

### 自动部署（GitHub Actions）

推送到 `main` 会触发 [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)：`npm ci` → `npm run typecheck` → `npm run build:client` → `npm run check:client` → `npm run build:seo` → 生成物检查（含 legacy 包与 SEO 产物）→ `npm run check:seo` → `npx wrangler deploy` → IndexNow → 线上 SEO 冒烟。也可以在 GitHub Actions 页面手动 `workflow_dispatch`。
`bili-proxy/**` 变更还会触发 [`.github/workflows/deploy-bili-proxy.yml`](.github/workflows/deploy-bili-proxy.yml) 单独部署 B 站下载代理 Worker；首次部署后需手动给该 Worker 设置共享密钥（见下方「B 站独立下载代理」）。

仓库 Secrets 需要配置：

- `CLOUDFLARE_API_TOKEN`：可部署 Workers 的 Cloudflare API Token
- `CLOUDFLARE_ACCOUNT_ID`：目标 Cloudflare 账户 ID

## 配置说明

### 环境变量与绑定

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `ASSETS` | Workers Assets | `public/` 静态资源 |
| `KV` | KV Namespace | 账号 Cookie、设置、二维码会话 |
| `STATS` | Durable Object | 用量统计（SQLite） |
| `ADMIN_PASSWORD` | Secret | 管理后台密码 |
| `SESSION_SECRET` | Secret | 会话与签名密钥（≥ 32 位随机串） |
| `PROXY_SECRET` | Secret | 代理签名密钥（可选，默认回退 `SESSION_SECRET`） |
| `BILI_RELAY_URL` | Var | 可选，B 站 API 中转地址 |
| `BILI_RELAY_SECRET` | Secret | 可选，中转共享密钥；未设置时从 `PROXY_SECRET` 派生 |
| `BILI_PROXY_SECRET` | Secret | 可选，独立 B 站下载代理专用共享密钥（优先于 `PROXY_SECRET`；子项目 Worker 需设置同名值） |

### B 站 API 中转（可选）

Cloudflare Worker 出口直连 B 站 API 可能触发 412 风控。可以把最小中转函数部署在 EdgeOne Makers 海外区，只转发 B 站 API / 登录 / 弹幕 / 短链请求；媒体 CDN 仍由 Worker `/api/proxy` 直取。源码在 [`edgeone/bili-relay/`](edgeone/bili-relay/)，部署步骤见 [`edgeone/bili-relay/README.md`](edgeone/bili-relay/README.md)。

- 将 `wrangler.jsonc` 的 `vars.BILI_RELAY_URL` 设置为你的 relay 地址。
- 未单独设置 `BILI_RELAY_SECRET` 时，Worker 与 relay 使用同一派生值：`hex(HMAC-SHA256(PROXY_SECRET, "betterstudio-bili-relay-v1"))`；轮换 `PROXY_SECRET` 后需要同步更新 relay 并重新部署。
- relay 不可用或未配置时，Worker 会回退直连 B 站（可能重新遇到 412）。

### B 站独立下载代理（可选）

B 站视频 / 音频 / 字幕的代理下载可以拆到独立 Cloudflare Worker 运行，主项目通过 API 与它连接。源码在 [`bili-proxy/`](bili-proxy/)，部署与接口说明见 [`bili-proxy/README.md`](bili-proxy/README.md)。

- 主项目调用子项目的 `POST /api/issue`（HMAC 认证）批量签发 2 小时有效的下载链接；浏览器直接向子项目请求 `/api/proxy`（支持 Range 与跨域读取）。
- 在管理后台「设置 → B 站下载代理接口」填写子项目 Worker 根地址，例如 `https://betterstudio-bili-proxy.<你的子域>.workers.dev`（粘贴完整的 `/api/proxy` 接口地址也会自动还原为根地址）；保存后立即生效。
- 共享密钥：子项目 Worker 的 `PROXY_SECRET` 需要与主项目代理密钥一致（主项目未设置 `PROXY_SECRET` 时用其回退的 `SESSION_SECRET`）；也可以在两边同时设置相同的 `BILI_PROXY_SECRET` 作为专用密钥。
- 未填写、密钥不一致或 `POST /api/issue` 调用失败时，主项目自动回退本站 `/api/proxy`，旧行为不变。
- 可选用量回传：给子项目设置 `STATS_URL`（例如 `https://<主项目域名>/api/internal/bili-proxy/stat`）后，独立代理的下载数 / 流量才会出现在管理后台用量看板里；不设置不影响下载。

### 本地开发

```bash
cp .dev.vars.example .dev.vars   # 修改密码与密钥
npm run dev                       # http://127.0.0.1:8787
npm run typecheck
```

- `npm run dev:node`（`node tools/local-runner.mjs`）是用 Node 模拟 Workers 运行时的轻量预览器（内存 KV、内存统计，不持久化，不能替代真实 Cloudflare 运行时）。支持 `PORT` / `HOST`；设置 `SEED=1` 并配合 `NETEASE_COOKIE_FILE` / `BILIBILI_COOKIE_FILE` 可从本地 Cookie 文件加载测试账号。
- 修改 `public/assets/js/*.js` 或 `public/assets/endfield/{fx,dial}.js` 后运行 `npm run build:client` 重新生成 `public/assets/js/{app,content,admin}.legacy.js`（产物需提交）；`npm run check:client` 会用 TypeScript AST 检查旧浏览器禁用语法 / API，并校验 legacy 包与当前源码一致，CI 在部署前执行。
- 兼容基线：现代模块路径要求 Chromium 63+（含 `async generator` / `for await`）；Chromium 55–62 与不支持 ES Module 的内核走 legacy 包；Chromium 61–62 若无法解析模块，会自动由 `boot.js` 的 legacy 回退接管。`boot.js` / `polyfills.js` 必须在所有模块脚本之前同步加载。
- 修改 `src/client/audio-convert.js` 后运行 `npm run build:audio` 重新生成 `public/assets/vendor/audio-convert.js`。
- `npm run tail` 查看线上 Worker 日志。

### SEO 构建与校验

- `seo/routes.mjs` 是所有可索引页面的单一数据源（路径、标题、描述、日期、面包屑、JSON-LD 类型、sitemap / RSS 配置），并定义站点 `SITE_URL` 与工作台各视图标题。部署到自己的域名前，请修改 `SITE_URL`，以及 `public/robots.txt`、`tools/indexnow.mjs` 中的站点地址与 IndexNow 配置，然后重新运行构建。
- `npm run build:seo`：生成 / 更新每个页面 `<!-- seo:start -->` ~ `<!-- seo:end -->` 区块、`public/sitemap.xml`、`public/rss.xml`、`public/llms.txt`、`public/assets/js/seo-meta.js`。
- `npm run check:seo`：静态校验（唯一 title / description、canonical、OG / Twitter、JSON-LD、sitemap / RSS / llms、robots、死链、noindex 等）。
- `npm run check:seo:live`：线上冒烟（sitemap 页面、RSS、llms、404、robots 等）；`-- --strict` 会把 HTTPS / HSTS / 尾斜杠 301 也作为失败项。可用 `SEO_SITE_URL` 指定检查目标。
- 建议在 Cloudflare 开启 Always Use HTTPS、HSTS，并用 Redirect Rule 把带尾斜杠的 URL 301 到无尾斜杠版本；不要让管理后台或未完成页面进入索引。
- `npm run indexnow`：读取 sitemap 向 IndexNow 提交 URL；GitHub Actions 在部署后自动执行。IndexNow 校验文件为 `public/<key>.txt`，key 在 `tools/indexnow.mjs` 中配置。
- 详细方案与维护约定见 [`docs/SEO.md`](docs/SEO.md)。

## 获取 Cookie

- **管理后台扫码（推荐）**：`/admin` → 账号 → 「扫码添加」，网易云使用网易云音乐 APP、B 站使用哔哩哔哩 APP 扫码确认，账号自动入库并验证。
- **手动粘贴**：
  - 网易云：浏览器登录 music.163.com → 开发者工具 Network → 任意请求的 Cookie，整串粘贴；也支持只粘贴 `MUSIC_U` 的值。无损及以上音质需要黑胶会员账号。
  - B 站：浏览器登录 bilibili.com → 复制整串 Cookie（至少包含 `SESSDATA`），或只粘贴 `SESSDATA` 的值。清晰度档位由账号权限决定。
- 高音质 / 高清依赖账号权益；无版权或无权限曲目不会伪造音源。验证账号时请选择有版权且账号有权限的曲目。

## 下载与浏览器处理

Cloudflare Worker 没有持久磁盘，因此只提供以下交付方式：

1. **直链**：接口返回上游 CDN 原始地址；能否直接下载取决于上游 Referer / CORS 策略与网络环境。
2. **302 直连（网易云）**：开启管理后台「下载 302 直连」后，网易云接口会额外返回 `directUrl`（带 HMAC 签名与 2 小时过期时间的 `/api/dl?...`）。浏览器优先访问它，由 Worker 返回 302 跳转到上游 CDN，浏览器直接读取音频；直连首响应超过 12 秒、网络失败、返回非 2xx 或 HTML 时自动回退 `/api/proxy`。关闭开关时接口不返回 `directUrl`，全部走代理；B 站不提供 302 直连。
3. **Worker 转发**：返回带 HMAC 签名与过期时间（2 小时）的 `/api/proxy?...` 链接。Worker 校验签名与域名白名单后，带正确的 Referer / UA 流式转发，支持 Range，下载时附 `Content-Disposition`。试听 / 播放与封面仍使用本站代理；B 站在管理后台配置「B 站下载代理接口」后会改由独立 Worker 返回 `/api/proxy` 链接，未配置或调用失败时回退本站 `/api/proxy`。

### ZIP 打包

- 歌单 / 专辑：逐首取地址 → 网易云音频条目优先 302 直连、失败自动回退代理 → 按「序号 - 歌名 - 歌手.扩展名」写入 ZIP；附带 `.lrc` 歌词（有译文时一并附上）、专辑 / 歌单封面、`covers/` 曲目封面与 `歌单信息.txt`。
- B 站合集 / 多 P：每个视频一个目录；DASH 高清为 `.video.m4s` + `.audio.m4a`，附 `说明.txt` 与 ffmpeg 合并命令。
- 网易云音频条目在 ZIP 中同样优先 302 直连、失败自动回退 `/api/proxy`；B 站条目与封面仍经 `/api/proxy` / `/api/img` 读取。打包在浏览器内流式完成，Chrome / Edge 等支持 File System Access API 时边下边写盘，其他浏览器回退 Blob；ZIP 超过约 1.5GB 时可能失败。每个条目在 `zip.add` 前完成请求、校验与回退；一旦开始写入条目后失败则整包失败，不自动重试。

### 音频元数据与格式转换

- 逐文件下载时，MP3 写入 ID3v2.3 标签（`TIT2` / `TPE1` / `TALB` / `USLT` / `APIC`），FLAC 写入 `VORBIS_COMMENT` 与 `PICTURE`；WAV 不写标签。写标签只改文件头、音频帧原样拷贝，解析失败时原样透传。
- 工作台「设置」页（`#settings`）可选择网易云转发下载的保存格式：原始格式（默认）、MP3 320 kbps、FLAC 24-bit、WAV 24-bit PCM。转换在浏览器本地完成，不上传音频；设置只保存在当前浏览器（localStorage）。
- 该设置只作用于单曲「转发下载」与「逐文件下载选中」；ZIP 打包与「加入打包」保持原始格式。源格式已经是目标格式时直接保存。M4A / AAC 目标未提供；WAV 不写标签。
- 源格式 MP3 / FLAC / WAV 使用内置解码器，其他源格式（如 M4A / AAC、Ogg）尝试浏览器原生解码；不支持时请保持原始格式。

### B 站高清与试听

- 单文件 MP4（durl）最高通常为 720P；1080P 及以上通常只提供 DASH 分离流。单个 1080P+ 视频可在浏览器内用 Mediabunny 重封装为 MP4（不重新编码，支持 AVC + AAC；建议上限 400MB，低内存设备 200MB）；批量高清使用 DASH ZIP + ffmpeg。
- 试听使用自绘播放器（隐藏 `<audio>` + `/api/proxy` 内联流），不显示浏览器默认控件、不跳转；支持进度、上一首 / 下一首、播放模式、音量与歌词同步。

## 管理后台与安全

- 管理员会话：HMAC-SHA256 签名的 HttpOnly Cookie（7 天），密码来自 `ADMIN_PASSWORD`；未配置密码时管理接口不可用。
- 账号 Cookie 存于 KV：`account:{service}:{id}` 为完整 Cookie，`accounts:{service}` 只存脱敏元数据；所有公开接口与后台接口都不会返回完整 Cookie。
- 扫码登录的 B 站会话 Cookie 暂存在 KV `qr:bili:<key>`，300 秒过期并删除。
- 代理链接均经过 HMAC 签名与域名白名单（网易云 / B 站 CDN 域名），不是开放代理；`/api/img` 仅允许图片域名且校验 `content-type: image/*`。
- 独立 B 站下载代理使用同一套 HMAC 签名与 B 站 CDN 白名单，签名 2 小时过期；主项目与子项目通过共享密钥的 HMAC 请求认证（`/api/issue` 与内部统计回传），不要把密钥写进前端。
- 管理后台没有默认密码；请使用强随机 `ADMIN_PASSWORD`、`SESSION_SECRET`、`PROXY_SECRET`。
- KV 为最终一致存储：高并发下刚添加的账号 / 设置可能延迟数秒生效。
- 用量统计存于 Durable Object（单实例 `global`），按北京时间（UTC+8）切日；`recent` 保留最近 500 条。解析任务记录（`GET /api/admin/diagnostics`）单独保留最近 500 条；服务关闭时产生的 `service_disabled` 拒绝不计入统计。
- 访客活跃（DAU / WAU / MAU）与使用用户存于同一 Stats Durable Object 的 `visitor_days` 表，按上海日聚合、仅保留最近 90 天；`/api/visit` 为公开接口，按访客 ID 去重，管理员与常见爬虫不计；详细口径见 `docs/API.md`。
- 前端错误日志存于同一 Durable Object 的 `client_errors` 表：最多保留最近 1000 条，`GET /api/admin/client-errors` 默认返回最近 100 条（最大 300），`GET /api/admin/client-errors/export` 导出全部保留记录（≤1000 条），`DELETE` 可清空；公开上报接口按 IP 哈希限流每分钟 30 次，常见爬虫 / 空 UA 静默丢弃；字段全部截断并转义展示，不保存 IP / Cookie / 请求体原文。
- **公开部署提示**：工作台 API 默认使用账号库中的默认 Cookie，任何能访问站点的人都可以调用解析 / 下载接口。若只打算自己使用，建议将整站放到 Cloudflare Access（Zero Trust）之后，或在 WAF 中限制来源；管理后台本身已有密码保护。

## 项目结构

```text
BetterStudio/
├── wrangler.jsonc          # Worker / Assets / KV / Durable Object 绑定
├── package.json
├── seo/
│   └── routes.mjs          # 可索引路由元数据（单一数据源）
├── src/
│   ├── index.ts            # Worker 入口、/api/health、/api/config、路由分发
│   ├── env.ts              # Env 绑定类型
│   ├── types.ts            # 共享类型、音质 / 清晰度表、默认设置
│   ├── store.ts            # KV 账号库与设置
│   ├── auth.ts             # 管理员会话
│   ├── stats.ts            # 统计写入客户端
│   ├── lib/                # crypto、cookie、http、sign、proxy、qr、upstream、bili-relay、client-error
│   ├── services/           # netease.ts / bilibili.ts 上游客户端
│   ├── client/             # audio-convert.js：浏览器音频转换源码
│   ├── routes/             # netease / bilibili / admin / proxy / client-errors 路由
│   └── durable/stats.ts    # SQLite Durable Object
├── public/
│   ├── index.html          # 工作台
│   ├── admin.html          # 管理后台
│   ├── guides.html         # 全部指南聚合页
│   ├── faq.html / about.html / changelog.html / 404.html
│   ├── guide/              # 网易云 / 哔哩哔哩 / 打包等专题指南
│   ├── robots.txt / sitemap.xml / rss.xml / llms.txt
│   └── assets/             # endfield 主题、应用脚本与样式、vendor 资源、图标；js/ 含源码模块、boot.js、polyfills.js 与 *.legacy.js 兼容包
├── tools/
│   ├── local-runner.mjs    # Node 本地预览器
│   ├── build-client.mjs    # esbuild 生成 legacy IIFE 兼容包
│   ├── check-client.mjs    # 旧浏览器语法 / API 静态检查与产物一致性校验
│   ├── build-seo.mjs       # 生成 SEO 区块 / sitemap / RSS / llms
│   ├── check-seo.mjs       # 静态 SEO 校验
│   ├── check-seo-live.mjs  # 线上 SEO 冒烟
│   └── indexnow.mjs        # IndexNow 提交
├── edgeone/bili-relay/     # EdgeOne B 站 API 中转源码与部署说明
├── bili-proxy/             # 独立 B 站下载代理 Worker 子项目（源码 / 部署说明）
├── docs/
│   ├── API.md              # 接口契约
│   └── SEO.md              # SEO 方案与维护约定
└── .github/workflows/
    ├── deploy.yml           # 主项目自动部署
    └── deploy-bili-proxy.yml # B 站下载代理 Worker 自动部署
```

## API 概览

完整请求 / 响应结构见 [`docs/API.md`](docs/API.md)。所有接口返回 `{ ok: true, data }` 或 `{ ok: false, error: { code, message } }`。

| 分类 | 接口 |
| --- | --- |
| 公共 | `GET /api/health`、`GET /api/config`、`POST /api/client-error`（前端错误上报，匿名限流） |
| 网易云 | `POST /api/netease/search`、`POST /api/netease/parse`、`POST /api/netease/url`、`POST /api/netease/urls`、`POST /api/netease/lyrics`、`GET /api/netease/lyric` |
| 哔哩哔哩 | `POST /api/bilibili/resolve`、`GET /api/bilibili/playinfo`、`GET /api/bilibili/search`、`GET /api/bilibili/collections`、`GET /api/bilibili/subtitles`、`GET /api/bilibili/danmaku` |
| 代理 | `GET /api/dl`（网易云 302 直连，签名）、`GET /api/proxy`（签名）、`GET /api/img`（图片域名白名单） |
| 管理 | `POST /api/admin/login`、`POST /api/admin/logout`、`GET /api/admin/session`、`GET /api/admin/accounts`、`POST /api/admin/accounts/:service`、`POST /api/admin/accounts/:service/:id/{default,verify,toggle,rename}`、`DELETE /api/admin/accounts/:service/:id`、`POST /api/admin/qr/:service/create`、`GET /api/admin/qr/:service/poll`、`GET /api/admin/stats`、`GET /api/admin/diagnostics`、`GET/DELETE /api/admin/client-errors`、`GET /api/admin/client-errors/export`、`GET/POST /api/admin/settings` |
| 内部 | `POST /api/internal/bili-proxy/stat`（独立下载代理的用量回传，HMAC 认证） |

## 已知限制

- 需要 Cloudflare 账号；KV 命名空间需自行创建并填写 id。
- 网易云高音质依赖会员 Cookie；无版权 / 无权限曲目不会伪造音源。
- B 站 1080P+ / 4K / HDR / 杜比对账号与大会员有要求；游客通常只有 360P / 480P。单文件 MP4（durl）最高通常为 720P；1080P 及以上为 DASH，浏览器重封装支持 AVC + AAC，过大或编码不支持时请用 DASH 下载或 ffmpeg 合并。
- 播放 / 下载受上游 CDN 策略影响；网易云下载直连失败会自动回退代理，B 站始终走代理（可配置独立下载代理）；直链失效时请使用转发下载。
- B 站 API 可能对 Cloudflare 出口触发 412 风控；配置 EdgeOne relay 可缓解，未配置或 relay 不可用时会回退直连。EdgeOne 预设域名在中国大陆的可达性可能受限，可按需绑定自定义域名与 HTTPS。
- Worker 单次请求存在子请求与 CPU 时间限制；歌单最多 500 首、批量歌词 200 首，超出请分批；Workers 免费计划每次调用有 50 个子请求上限。
- 用量统计按请求写入 Durable Object：下载数包含 `download` 与 `redirect`（已发出的 302 直连跳转，bytes 记 0）；流量只统计代理转发的字节数，不统计 CDN 直链下载。启用独立 B 站下载代理且未配置其 `STATS_URL` 时，这部分下载不会计入主项目用量看板。
- 需要登录态 / 大会员 / 会员权益的清晰度或音质，以账号实际权限与上游返回结果为准。
- 浏览器兼容：现代模块路径最低 Chromium 63+；Chromium 55–62（以及不支持 ES Module 的旧 WebView）走 legacy 兼容包，脚本会在 `load` 后自动回退；Chrome 61–62 / 旧 Safari / Edge Legacy 也能自动落入 legacy 包。极旧内核（< Chrome 55）缺少 `Promise` / `fetch` / CSS 变量等基础能力，不在支持范围。
- legacy 包中「浏览器内合并 MP4」与「音频格式转换」依赖动态导入，Chromium <63 会提示「当前浏览器不支持按需加载模块，请升级浏览器后重试」；搜索、解析与原始格式下载不受影响。
- 前端错误上报是尽力而为：网络失败、被拦截器阻止或处于无痕/禁用存储环境时不上报，且不阻塞页面；报错监测页只展示最近 1000 条，清空后无法恢复。

## 贡献

欢迎提交 Issue 或 Pull Request。修改后请至少运行：

```bash
npm run typecheck
npm run build:client
npm run check:client
npm run build:seo
npm run check:seo
```

涉及可索引页面的改动，请同步更新 `seo/routes.mjs` 中对应路由的 `dateModified` / `lastmod` 与元数据；修改正文时不要手动改动 `<!-- seo:start -->` ~ `<!-- seo:end -->` 区块，应修改数据源后重新运行构建。

## 来源与致谢

- 网易云解析、eapi / 扫码登录逻辑参考 [Suxiaoqinx/Netease_url](https://github.com/Suxiaoqinx/Netease_url)（MIT）。
- 哔哩哔哩解析、WBI 签名、扫码与下载模型参考 BiliBiliDown（MIT）。
- 界面依据 [endfield-ui](https://github.com/hhikr/endfield-ui-skill) 规范实现；Saira 字体随仓库自托管（SIL OFL 1.1）。
- B 站高清 MP4 浏览器内重封装使用 [Mediabunny](https://mediabunny.dev)（MPL-2.0），许可文本见 `public/assets/vendor/mediabunny.LICENSE.txt`。
- 网易云本地音频转换使用 `@audio/decode-mp3`、`@audio/decode-flac`、`@audio/decode-wav`、`@audio/encode-mp3`、`@audio/encode-flac`、`@audio/encode-wav`（含 LAME、libFLAC、mpg123 等组件）；许可与版权文本见 `public/assets/vendor/audio-convert.LICENSES.txt`。
- 本项目在参考实现的基础上改写为 Cloudflare Workers + KV + SQLite Durable Object 架构：移除服务端落盘与任务队列，ZIP 打包与格式转换迁移到浏览器内完成，并增加统一管理后台、用量统计与 SEO 工具链。

## 许可

MIT，见 [LICENSE](LICENSE)。
