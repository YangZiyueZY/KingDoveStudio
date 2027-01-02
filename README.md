# KingDove Studio

一个基于 Cloudflare Workers 的自托管 Web 工作台：把**网易云音乐**与**哔哩哔哩（B 站）**的解析、搜索、试听 / 预览、下载和浏览器内打包/转码整合在一起。

不需要传统服务器：静态页面由 Workers Assets 提供，接口、代理与用量统计运行在 Cloudflare 边缘；音视频文件不落服务端，ZIP 打包、DASH 重封装与音频格式转换都在浏览器里完成。

> 本项目仅供个人学习与备份自己有权访问的内容使用，请遵守网易云音乐、哔哩哔哩的用户协议与当地法律，不要用于公开分发或商业用途。本项目不提供绕过付费 / 会员权限的能力，解析结果受账号权限与上游接口限制。

## 功能

### 网易云音乐
- 歌曲、歌单、专辑、声音节目（电台）链接或 ID 解析；关键词搜索支持综合 / 单曲 / 专辑 / 歌单。
- 音质档位：标准、极高、无损 FLAC、Hi-Res、高清环绕声、沉浸环绕声、超清母带、杜比全景声（取决于账号权益与曲目音源）。
- 歌词、试听播放器（进度、上下曲、顺序 / 单曲循环 / 随机、音量、歌词同步）。
- 单曲与歌单/专辑批量下载；MP3 / FLAC 可写标题、歌手、专辑、歌词与封面；ZIP 可附歌词、封面与说明文件。
- 浏览器内格式转换：MP3 320 kbps、FLAC 24-bit、WAV 24-bit PCM（不上传音频）。

### 哔哩哔哩
- BV / av / 短链 / 番剧 ep·ss / 合集 / 收藏夹 / UP 主投稿解析；视频与番剧搜索。
- 清晰度档位、单文件 MP4 与 DASH 高清流、字幕、弹幕。
- 单个 1080P 及以上视频可在浏览器内把 DASH 音视频轨重封装为 MP4（不重新编码）；批量高清使用 DASH ZIP 并附 ffmpeg 合并说明。
- **去水印解析（TV 源，显式按钮）**：清晰度区多一个「去水印解析」按钮（番剧隐藏），点了才走 B 站 TV 端接口取 DASH 直链，不点则与默认解析完全一致。TV 源只返回 DASH、最高 1080P、不支持番剧与 MP4 单文件；直链面板列出主链与全部镜像并标注「可代理 / 需工具模式」。开关在管理后台（`bilibili.unwatermark`，默认开启）。
- **一次 TV 扫码双登**：管理后台扫码默认给 TV 端二维码，扫一次同时拿到 TV `access_key` 与网页 Cookie；也可切回 Web 二维码。
- **多节点 API 代理 + 平台路由**：B 站与网易云各有有序节点链（`relay` 中转如 EdgeOne，或 `direct` 主 Worker 直连），地址与密钥全部在管理后台配置，仓库里不写死任何代理 URL / 密钥；传输失败或 5xx 自动切下一个节点，**412 与风控 / 地区码只换 relay 节点、不落直连**；节点连续失败触发熔断；响应头 `x-api-node` 标明实际命中的节点。详见 [`docs/API.md`](docs/API.md)。

### 通用
- **下载不落服务端**：返回上游直链、带 HMAC 签名的 `/api/dl` 302 跳转链接与 `/api/proxy` 流式转发链接（支持 Range）；保存位置由用户选择。
- **浏览器内 ZIP**：歌单、专辑、合集、多 P 批量打包（`fflate` 流式）；支持 File System Access API 时边下边写盘，否则回退 Blob 下载。
- **管理后台 `/admin`**：密码登录、用量看板、报错监测、多账号 Cookie 管理（手动 / 扫码 / 验证 / 默认 / 启停 / 重命名 / 删除）、服务开关、默认音质 / 清晰度、API 代理节点与平台路由、网易云 302 直连开关、B 站去水印开关、公告发布。
- **匿名访客统计**：只存访客 ID 的 SHA-256 哈希，不存 IP、不写 Cookie；排除管理员与常见爬虫。
- **前端错误日志**：捕获脚本异常、Promise 拒绝、资源 / 模块加载失败并上报，不含 Cookie 与用户输入；最多保留最近 1000 条。
- **旧设备兼容**：现代浏览器走原生 ES Module；旧内核自动回退 esbuild 生成的 legacy 包（Chromium 55+ 可用部分功能）。
- **视觉**：endfield 风格主题、深浅双主题、移动端适配；无外部字体 / 图表 / 图标 CDN。

## 技术栈
- **运行时**：Cloudflare Workers（TypeScript，Wrangler 部署）
- **前端**：Workers Assets + 原生 ES Modules 与 esbuild 生成的 IIFE 兼容包，无前端框架
- **存储**：Workers KV（账号库、设置、缓存）+ Durable Object（SQLite，用量 / 错误 / 反馈）
- **浏览器端**：`fflate`（ZIP）、`Mediabunny`（DASH → MP4 重封装）、`@audio/decode-*` / `@audio/encode-*`（音频转码）、`qrcode-generator`（扫码登录 SVG）
- **加密**：WebCrypto + `js-md5`（网易云 eapi AES-ECB / 签名、链接与管理员会话 HMAC）

## 架构
```text
浏览器
  ├─ 静态页面（Workers Assets）：工作台 / 管理后台 / 指南 / FAQ 等内容页
  └─ /api/* → Cloudflare Worker
        ├─ 网易云 / B 站解析、搜索与播放地址
        ├─ /api/dl（签名 302 直连）与 /api/proxy（签名流式转发）
        ├─ /api/img（图片白名单代理）、/api/visit、/api/client-error、/api/feedback
        ├─ 管理后台 API（HMAC 会话 Cookie）
        ├─ Workers KV：账号 Cookie、设置、缓存；Durable Object：用量 / 错误 / 反馈
        └─ API 代理节点链（按平台配置）：relay 中转 → 失败切换 → direct 主 Worker 出口
```
- 只有 `/api/*` 进入 Worker 运行时（`run_worker_first`）；内容页不消耗 Worker 请求额度。
- Worker 无持久磁盘：下载只做直链、带签名与域名白名单的 302，或带签名与白名单的流式转发。
- SEO 元数据、结构化数据、sitemap 与 RSS 由 `seo/routes.mjs` 单一数据源生成。

## 快速开始
### 前置要求
- Node.js 22+ 与 npm
- Cloudflare 账号（Wrangler 已是 devDependency）
- 可选：EdgeOne Makers 账号（用于部署 B 站 API 中转，降低 412 风控）

### 1. 克隆与安装
```bash
git clone https://github.com/YangZiyueZY/KingDoveStudio.git
cd KingDoveStudio
npm ci
npx wrangler login
```

### 2. 创建 KV 并修改配置
```bash
npx wrangler kv namespace create KV
```
把返回的 `id` 填入 `wrangler.jsonc` 的 `kv_namespaces[0].id` / `preview_id`，并按需修改 Worker 名称 `name`。Durable Object 迁移 `v1` 会自动创建 SQLite 类 `Stats`。`wrangler.jsonc` 里**没有** `vars`：API 代理地址与密钥都存 KV 设置（后台维护）。

### 3. 配置密钥
```bash
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put SESSION_SECRET
npx wrangler secret put PROXY_SECRET
```
- `ADMIN_PASSWORD`：管理后台登录密码（必填）
- `SESSION_SECRET`：会话与签名密钥（≥ 32 位随机串）
- `PROXY_SECRET`：代理链接签名密钥；未设置时回退 `SESSION_SECRET`

本地开发可把 `.dev.vars.example` 复制为 `.dev.vars` 填写同名变量（不要提交 `.dev.vars`）。

### 4. 部署
```bash
npx wrangler deploy
```
部署后访问 `<你的 Worker 域名>/` 是工作台，`/admin` 是管理后台。

首次使用：进 `/admin` 登录 →「账号」添加账号（支持扫码）→「设置 → API 代理（中转）」把 relay 节点的地址与密钥填好保存 → 返回工作台。（不填节点时 B 站请求会直连 Cloudflare 出口，容易遇到 412 风控。）

### 自动部署（GitHub Actions）
推送到 `main` 触发 `.github/workflows/deploy.yml`：`npm ci` → `typecheck` → `build:client` → `check:client` → `build:seo` → 产物检查 → `check:seo` → `wrangler deploy` → IndexNow → 线上 SEO 冒烟。仓库 Secrets 需要 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`。

## 配置说明
### 环境变量与绑定
| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `ASSETS` | Assets | `public/` 静态资源 |
| `KV` | KV | 账号 Cookie、设置、缓存、二维码会话 |
| `STATS` | Durable Object | 用量 / 错误 / 反馈（SQLite） |
| `ADMIN_PASSWORD` | Secret | 管理后台密码 |
| `SESSION_SECRET` | Secret | 会话与签名密钥 |
| `PROXY_SECRET` | Secret | 代理链接签名密钥（可选，回退 `SESSION_SECRET`） |
| `BILI_TV_APPKEY` / `BILI_TV_APPSEC` | Secret（可选） | TV 端签名常量，缺省用内置公开值 |
| `BILI_TV_ACCESS_KEY` | Secret（可选） | TV `access_key`，没有 KV 会话时兜底 |
| `BILI_TV_BUVID` | Var（可选） | TV 请求头 `buvid`，缺省内置 |

### API 代理节点与平台路由（可选但推荐）
Cloudflare 出口直连 B 站 API 容易触发 412 风控。可在 EdgeOne Makers 海外区部署最小中转函数（源码 [`edgeone/bili-relay/`](edgeone/bili-relay/README.md)），只转发白名单主机（B 站 API / 登录 / 弹幕 / 短链 / TV 端 / 网易云 API），媒体 CDN 仍由 Worker `/api/proxy` 直取。

配置在管理后台「设置 → API 代理（中转）」里：
- `api.proxies`: `{ id, name, type: 'relay' | 'direct', url, secret, enabled }[]`，最多 8 条；`direct` 表示主 Worker 直连（无需 URL）。
- `api.routing`: 每个平台一条有序节点链，如 `{ bilibili: ['edgeone'], netease: ['direct'] }`；后续扩展平台加 key 即可。
- 默认 `bilibili` 只走中转（直连在 B 站必被风控），`netease` 走直连；可按需给网易云加中转备节点。
- 失败切换：传输失败 / 5xx → 下一个节点；412 与风控 / 地区码 → 只换下一个 relay 节点，不落 direct；全链 infra 失败 → 直连兜底一次。节点连续 3 次失败冷却 60 秒。
- 密钥两处一致：relay 侧是环境变量 `BILI_RELAY_SECRET`，Worker 侧是后台节点行的「密钥」。节点密钥留空时回退 `HMAC(PROXY_SECRET, 'betterstudio-bili-relay-v1')`。
- **部署顺序：先 relay，再 Worker**（新 Worker 会请求 relay 白名单里的新主机）。详见 [`docs/OPERATIONS.md`](docs/OPERATIONS.md)。

### 本地开发
```bash
cp .dev.vars.example .dev.vars
npm run dev            # 本地 wrangler dev
npm run typecheck
npm test              # node --test tests/*.test.mjs
npm run dev:node      # Node 模拟运行器（内存 KV/统计，:8792）
```
- 改 `public/assets/js/*.js` 后必须运行 `npm run build:client` 重新生成 `*.legacy.js`（产物需提交）；`npm run check:client` 校验旧浏览器语法与产物最新。
- 改 `src/client/audio-convert.js` 后运行 `npm run build:audio`。
- 改 `public/*.html` 的内联脚本后需要重算 `public/_headers` 里 CSP 的脚本 hash（`tests/headers-csp.test.mjs` 会校验）。
- SEO：`npm run build:seo` 生成页面 SEO 区块 / sitemap / RSS / llms；`npm run check:seo` 静态校验；`npm run check:seo:live` 线上冒烟；`npm run indexnow` 提交 URL。部署到自己的域名前请修改 `seo/routes.mjs` 的 `SITE_URL` 与 `tools/indexnow.mjs`。详见 [`docs/SEO.md`](docs/SEO.md)。

## 获取 Cookie
- **管理后台扫码（推荐）**：`/admin` → 账号 →「扫码添加」；网易云用网易云音乐 App、B 站用哔哩哔哩 App 扫码确认。B 站默认用 TV 端二维码（一次扫码同时登 TV 与网页），需要只登网页端时可切 Web 二维码。
- **手动粘贴**：网易云可粘贴整串 Cookie 或只粘贴 `MUSIC_U`；B 站粘贴整串 Cookie 或只粘贴 `SESSDATA`。无损音质需黑胶会员，B 站高清晰度需账号 / 大会员权益。

## 下载与浏览器处理
Worker 没有持久磁盘，交付方式有三种：
1. **直链**：接口返回上游 CDN 原始地址（能否直接下载取决于上游 Referer / CORS 与网络环境）。
2. **302 直连**：开启后台对应开关后返回带 HMAC 签名（2 小时过期）的 `/api/dl?...`，由 Worker 302 到上游 CDN；失败 / 超时 / 返回 HTML 时自动回退 `/api/proxy`。
3. **Worker 转发**：带 HMAC 签名与域名白名单的 `/api/proxy?...`，Worker 注入正确请求头流式转发，支持 Range，下载时附 `Content-Disposition`。

### 去水印解析（TV 源）
- TV 直链是 `http://`，常带 `8000` / `4480` 端口（CDN 节点），**不能**经 `/api/proxy` 代理；接口只为「可代理候选」（域名 + 80/443）签发 `proxyUrl`，其余只作为直链出现在面板上并标注「需工具模式」。
- 下载方式继承工作台设置：默认 / 兼容模式在不可代理时禁用 DASH 转发并提示；下载工具模式（aria2 / IDM）直接使用直链，TV 任务会不带 Referer、使用 BiliTV UA 且不改写镜像地址。
- 「转发下载 MP4」对 TV 源同样可用：与普通解析的高清档一致，先下载视频轨与音频轨，再在浏览器内重封装为 MP4（不重新编码，需该视频至少有一条可经站点代理的轨）。页内播放与 `format=mp4`（单文件 MP4 直链）仍不适用于 TV 源；下载工具模式可导出 aria2 清单，音视频轨也可用 ffmpeg 合并。

### ZIP 打包与浏览器内处理
- 歌单 / 专辑：逐首取地址 → 优先 302 直连、失败回退代理 → 打包「序号 - 歌名 - 歌手」；附 `.lrc` / 译文 / 封面 / `歌单信息.txt`。
- B 站合集 / 多 P：每个视频一个目录，DASH 为 `.video.m4s` + `.audio.m4a`，附 `说明.txt` 与 ffmpeg 合并命令。
- ZIP 在浏览器内流式生成；支持 File System Access API 时边下边写盘；超过约 1.5GB 可能失败。
- 音频标签：MP3 写 ID3v2.3（标题 / 歌手 / 专辑 / 歌词 / 封面），FLAC 写 VORBIS_COMMENT 与 PICTURE，WAV 不写标签。
- B 站单文件 MP4（durl）最高通常 720P；1080P 及以上是 DASH 分离流，可在浏览器内重封装（不重新编码，建议 ≤400MB）。

## 管理后台与安全
- 管理员会话：HMAC-SHA256 签名的 HttpOnly Cookie（7 天），密码来自 `ADMIN_PASSWORD`；登录失败按 IP 哈希限流（15 分钟内 10 次 → 429）。
- 账号 Cookie 存于 KV：`account:{service}:{id}` 为完整 Cookie，`accounts:{service}` 仅存脱敏元数据；接口不返回完整 Cookie。
- 代理链接均经 HMAC 签名与域名白名单，不是开放代理；`/api/img` 仅允许图片域名并校验 `content-type: image/*`。
- 重定向逐跳复核：`/api/img`、`/api/proxy` 与 relay 都手动跟随跳转（≤3–5 跳）并逐跳校验白名单，跨主机时剥离 Cookie / 敏感头。
- 限流：`/api/visit`、`/api/img`、`/api/bilibili/*`、`/api/netease/*` 均有每 IP 哈希的 60 秒滑窗配额（超限 429）；管理登录另有 15 分钟锁定；限流桶只存 IP 的 SHA-256 哈希。
- 请求体上限：所有 JSON POST 入口 `readJson` 限 64KB（413），诊断采样只读前 2KB。
- CSP 与响应头：`public/_headers` 下发 `X-Content-Type-Options: nosniff`、`Referrer-Policy`、`X-Frame-Options: DENY`、HSTS 与基础 CSP（`frame-ancestors 'none'` 等）；`script-src` 用脚本 hash 白名单而非 `'unsafe-inline'`。
- 密钥不入库：`.gitignore` 覆盖 `.env` / `.env.*` 与 `.dev.vars`；后台读取设置时节点密钥一律脱敏（`secret:''` + `secretSet`）。
- **公开部署提示**：工作台接口默认使用账号库中的默认 Cookie，任何能访问站点的人都能调用解析 / 下载接口。只打算自己用时，建议把整站放到 Cloudflare Access（Zero Trust）之后或在 WAF 限制来源。
- KV 为最终一致存储：高并发下刚改的账号 / 设置可能延迟数秒生效。

## 项目结构
```text
.
├── AGENTS.md             # 面向协作者 / Agent 的精简上手说明
├── wrangler.jsonc        # Worker / Assets / KV / Durable Object 绑定
├── package.json
├── seo/routes.mjs        # 可索引路由元数据（单一数据源）
├── src/
│   ├── index.ts          # Worker 入口、/api/config、路由分发
│   ├── env.ts / types.ts / store.ts / auth.ts / stats.ts
│   ├── lib/              # api-relay、sign、proxy、bili-tv、http、ratelimit、crypto、cookie、qr…
│   ├── services/         # netease.ts、bilibili.ts
│   ├── client/           # audio-convert.js（浏览器端音频转码源码）
│   ├── routes/           # netease / bilibili / admin / proxy / dl / visit / client-errors / feedback / diag
│   └── durable/stats.ts  # SQLite Durable Object
├── public/
│   ├── index.html / admin.html / 指南与内容页 / robots.txt / sitemap.xml / rss.xml
│   ├── _headers          # 站点响应头（CSP 脚本 hash 白名单等）
│   └── assets/           # 主题样式、JS 模块与 legacy 包、vendor 资源、图标
├── tools/                # local-runner / build-client / check-client / build-seo / check-seo / indexnow
├── edgeone/bili-relay/   # EdgeOne 中转（API 代理节点）源码与部署说明
├── tests/                # node --test
├── docs/                 # API.md、OPERATIONS.md、SEO.md
└── .github/workflows/    # deploy.yml
```

## API 概览
返回 `{ ok: true, data }` 或 `{ ok: false, error: { code, message } }`；完整契约见 [`docs/API.md`](docs/API.md)。

| 分类 | 接口 |
| --- | --- |
| 公共 | `GET /api/health`、`GET /api/config`、`POST /api/visit`、`POST /api/client-error` |
| 网易云 | `POST /api/netease/{search,parse,url,urls,lyrics}`、`GET /api/netease/lyric` |
| 哔哩哔哩 | `POST /api/bilibili/resolve`、`GET /api/bilibili/{playinfo,search,collections,subtitles,danmaku}` |
| 代理 | `GET /api/dl`（302 直连）、`GET /api/proxy`（流式）、`GET /api/img` |
| 管理 | `POST /api/admin/{login,logout}`、`GET /api/admin/session`、账号 / 扫码 / 设置 / 统计 / 报错 / 反馈 / 诊断等（需会话） |
| 反馈 | `POST /api/feedback`、`GET /api/feedback/status` |

## 已知限制
- 需要自备 Cloudflare 账号并创建 KV。
- 网易云高音质依赖会员 Cookie；B 站 1080P+ / 4K / HDR / 杜比需要大会员；无版权 / 无权限时不会伪造音源。
- B 站 API 与网易云都会对共享出口返回风控（412 / `-352` / `-460` / 405）；配置中转节点、开启缓存与限速可缓解，但不能保证 100% 不触发。
- 网易云请求有每出口 1.2 秒的自我限速（削峰）；冷批量会变慢，属预期取舍。
- 去水印解析（TV 源）只支持普通视频（不支持番剧）、只返回 DASH、最高 1080P；未登录时用内置游客 `access_key`。
- Worker 有子请求与 CPU 时间限制：歌单最多 500 首、批量歌词 200 首（后端上限 100 / 50），超出自适应分批；免费计划每次调用 50 个子请求。
- 浏览器兼容：现代模块路径最低 Chromium 63+，更低版本走 legacy 包（部分依赖动态导入的功能不可用）。
- 前端错误上报是尽力而为，网络失败 / 无痕模式下不上报；报错监测只保留最近 1000 条。
- 第三方接口随时可能变更或失效，本项目不承诺长期可用性。

## 贡献
欢迎 Issue / PR。提交前请至少运行：
```bash
npx tsc --noEmit
npm test
npm run build:client
npm run check:client
npm run build:seo
npm run check:seo
```
修改 `public/*.html` 的内联脚本后要同步 `public/_headers` 的 CSP hash；修改可索引页面内容后请更新 `seo/routes.mjs` 的元数据并重新生成 SEO 区块。

## 来源与致谢
- 网易云解析、eapi 与扫码登录逻辑参考 [Suxiaoqinx/Netease_url](https://github.com/Suxiaoqinx/Netease_url)（MIT）。
- 哔哩哔哩解析、WBI 签名、扫码与下载模型参考 BiliBiliDown（MIT）。
- 界面依据 [endfield-ui](https://github.com/hhikr/endfield-ui-skill) 规范实现；Saira 字体自托管（SIL OFL 1.1）。
- B 站浏览器内重封装使用 [Mediabunny](https://mediabunny.dev)（MPL-2.0）；音频转换使用 `@audio/decode-*` / `@audio/encode-*`（含 LAME、libFLAC、mpg123 等，许可文本见 `public/assets/vendor/`）。
- 本项目在参考实现基础上改写为 Cloudflare Workers + KV + SQLite Durable Object 架构：移除服务端落盘与任务队列，ZIP 打包与格式转换移到浏览器，并增加统一管理后台、用量统计与 SEO 工具链。

## 许可
MIT，见 [LICENSE](LICENSE)。
