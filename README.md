# KingDove Studio

> 网站展示品牌为 **KingDove Studio**（原名 BetterStudio）。为避免破坏线上部署与已有数据，仓库目录 `BetterStudio/`、Worker 名 `betterstudio`、KV 名 `betterstudio-kv`、EdgeOne 项目名 `betterstudio-bili-relay-overseas`、relay 密钥派生标签 `betterstudio-bili-relay-v1` 以及浏览器 localStorage 键 `betterstudio.*` 均保持原样。

- 生产访问地址：`https://studio.sumuxi.cfd`（工作台），`https://studio.sumuxi.cfd/admin`（管理后台）。
- SEO 与收录：见 [`docs/SEO.md`](docs/SEO.md)。其中「Cloudflare Managed robots.txt 屏蔽 Baiduspider」是百度收录的前置阻塞项，需要在 Cloudflare 控制台放行。

KingDove Studio 整合**网易云音乐解析**与**哔哩哔哩解析**的 Cloudflare Worker 单页应用：浏览器直接解析、试听/预览、下载；不再把文件保存到服务端，合集由浏览器流式打包成 ZIP。附带一个终末地风格的管理后台，用来维护账号 Cookie 与查看用量统计。

> 仅供个人学习与备份自己有权访问的内容使用。请遵守网易云音乐、哔哩哔哩的用户协议与当地法律，不要用于分发或商业用途。

## 功能

- **网易云音乐**：歌曲 / 歌单 / 专辑 / 声音节目（电台）链接或 ID 解析、关键词搜索（最多返回 100 首）、音质切换（标准 / 极高 / 无损 / Hi-Res / 环绕 / 沉浸 / 母带 / 杜比）、歌词、试听（自绘播放器：播放/暂停、进度拖动、上一首/下一首、顺序播放 / 单曲循环 / 随机播放、歌单/专辑/搜索结果连播、音量/静音、歌词同步）、单曲下载、歌单/专辑批量下载（逐文件把封面/歌词写入音频元数据；或 ZIP 把歌词/封面作为文件一起打包）；新增工作台「设置」页，可选择转发下载的保存格式（原始 / MP3 / FLAC / WAV，默认原始），转换在浏览器本地完成。
- **哔哩哔哩**：BV / av / 短链 / 番剧 ep·ss / 合集 / 收藏夹 / UP 主投稿解析，清晰度档位、视频/番剧搜索、MP4 单文件（含音轨）与 DASH 高清流、字幕、弹幕；B 站 API 经 EdgeOne 海外中转（见下文），媒体 CDN 仍由 Worker 直接 Range 转发；1080P 及以上在浏览器内把 DASH 音视频轨重封装为 MP4（不重新编码）。
- **下载不落服务端**：每条流既返回上游直链，也返回带 HMAC 签名的 `/api/proxy` 转发链接；界面上的「直链」按钮可复制/打开上游 CDN 地址，「转发下载」走 Worker 流式转发（支持 Range），用户自行选择。
- **浏览器 ZIP**：歌单、专辑、合集、多 P 批量下载在浏览器内用 `fflate` 流式打包，优先 File System Access API 边下边写盘，不支持时回退为 Blob 下载；有进度、速度与取消。
- **管理后台 `/admin`**：密码登录、今日/近 14 天用量看板（请求、失败、下载、流量、动作分布、最近活动）、检测页（最近 100 个用户解析/搜索任务：原始输入、成功/失败、错误码、错误原因，支持结果/服务/关键词快速筛选）、多账号 Cookie 管理（添加、扫码登录、验证、设为默认、启用/停用、重命名、删除）、服务开关与默认音质/清晰度、公告发布与下线。
- **公告弹窗**：管理员在管理后台「公告」页发布/更新公告后，用户每次进入工作台都会看到最新公告弹窗；关闭弹窗只关闭本次显示，下一次进入仍会弹出。公告保存于 KV 设置，随 `/api/config` 返回（`cache-control: no-store`）。
- **多账号**：网易云、B 站各自独立账号库；Cookie 只存在 Cloudflare KV，浏览器只拿到脱敏预览，永不回显完整值。
- **视觉**：沿用终末地（endfield）主题——纸色/墨色 + 唯一强调黄 `#FFFA00`、切角按钮、宽体英文 + 黑体中文、真实数字、细线分区、深浅双主题、移动端底部标签栏。

## 技术栈

- Cloudflare Workers（TypeScript，无构建步骤，Wrangler 负责打包）
- Workers Assets（静态前端，原生 ES Module，无 jQuery / Bootstrap / CDN）
- Workers KV（账号库、设置）
- Durable Object（SQLite 后端，用量统计 `Stats`）
- 前端 ZIP：`fflate`（已本地化到 `public/assets/vendor/fflate.js`）
- 浏览器音频转换：`@audio/decode-*` / `@audio/encode-*`（使用 esbuild 打包到 `public/assets/vendor/audio-convert.js`，按需动态加载）
- 二维码：`qrcode-generator`（服务端生成 SVG）
- 加密：WebCrypto + `js-md5`（网易云 eapi AES-ECB / 签名、管理员会话 HMAC）

## 部署到 Cloudflare（推荐流程）

```bash
cd BetterStudio
npm install

# 1. 登录 Cloudflare
npx wrangler login

# 2. 创建 KV 命名空间（记下返回的 id）
npx wrangler kv namespace create BS_KV
# 把返回的 id 填进 wrangler.jsonc 的 kv_namespaces[0].id（preview_id 可填同一个）

# 3. 设置密钥（三个都建议配置）
npx wrangler secret put ADMIN_PASSWORD      # 管理后台登录密码
npx wrangler secret put SESSION_SECRET      # 会话/代理签名密钥，≥32 位随机串
npx wrangler secret put PROXY_SECRET        # 可选；不设则回退到 SESSION_SECRET

# 4. 部署
npx wrangler deploy
```

- Durable Object 迁移 `v1` 会自动创建 SQLite 类 `Stats`，无需手工建表。**Workers 免费计划即可使用 SQLite-backed Durable Objects**；免费计划每次调用有 50 个子请求上限，批量操作请按前端提示分批。
- 当前 `wrangler.jsonc` 已填入本项目的生产 KV（`betterstudio-kv`，id 见文件）。如果你把仓库 fork 到自己的 Cloudflare 账号，需要重新创建 KV 并替换 `kv_namespaces[0].id` / `preview_id`。
- 部署后打开 `https://studio.sumuxi.cfd/` 是工作台，`https://studio.sumuxi.cfd/admin` 是管理后台（其它域名下为 `<你的 worker 域名>`）。工作台界面**不展示管理后台入口，也不展示账号/登录状态**；需要进入后台时请直接访问 `/admin`。
- 第一次使用：进入管理后台登录 → 「账号」里粘贴 Cookie 或扫码登录（网易云 / B 站各一块）→ 回到工作台。

### 自动部署（GitHub Actions）

推送到 `main` 会自动触发 [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)：`npm ci` → `npm run typecheck` → `npx wrangler deploy`；也可以在 GitHub Actions 页面手动 `workflow_dispatch`。

仓库 Secrets 需要配置：

- `CLOUDFLARE_API_TOKEN`：可部署 Workers 的 Cloudflare API Token
- `CLOUDFLARE_ACCOUNT_ID`：目标 Cloudflare 账户 ID

> Cloudflare 原生的 Workers Builds（Git 集成）API 需要**用户级（User-owned）API Token**并先在 Cloudflare 安装/授权 GitHub App；账户级 Token 会返回 `Invalid token`。因此本仓库使用 GitHub Actions 实现 push 自动部署。

### B 站 EdgeOne 中转

Cloudflare Worker 出口直连 B 站 API 可能被 412 风控；本项目把一个最小中转函数部署在 EdgeOne Makers 海外区，只负责把 B 站 API / 登录 / 弹幕 / 短链请求从 EdgeOne 出口发出，媒体 CDN 仍由 Worker `/api/proxy` 直取。

- relay 源码：[`edgeone/bili-relay/`](edgeone/bili-relay/)，部署在 EdgeOne 项目 `betterstudio-bili-relay-overseas`（overseas 区）。
- Worker 通过 `wrangler.jsonc` 的 `vars.BILI_RELAY_URL` 指向自定义域 `https://bilibili-proxy.sumuxi.cfd`（EdgeOne 项目 `betterstudio-bili-relay-overseas` 的海外区中转，HTTPS 已生效）。预设域名 `https://betterstudio-bili-relay-overseas.edgeone.dev` 仍可作为备用入口。
- EdgeOne relay 的 `BILI_RELAY_SECRET` 与 Worker 使用同一派生值：`hex(HMAC-SHA256(PROXY_SECRET, "betterstudio-bili-relay-v1"))`；Worker 自动派生，无需新增 Worker secret。轮换 `PROXY_SECRET` 后要重新设置 EdgeOne env 并重新部署 relay。
- 当前已验证：解析、搜索、playinfo（登录后 1080P+/DASH）、字幕、弹幕、扫码登录创建、b23 短链、CDN Range 转发。
- 本项目线上 B 站账号库中需要至少一个有效 B 站账号（Cookie 或扫码）才能拿到登录态高清；账号保存在 Cloudflare KV，不在仓库中。
- 若 relay 不可用或 `BILI_RELAY_URL` 未配置，Worker 会回退直连 B 站（可能重新遇到 412）。当前生产使用自定义域 `https://bilibili-proxy.sumuxi.cfd`，HTTPS 已生效；旧预设域名 `*.edgeone.dev` 在中国大陆可能 401，但 Worker 出口在海外可用。若自定义域异常，可临时把 `BILI_RELAY_URL` 切回预设域名。

详细信息与部署命令见 [`edgeone/bili-relay/README.md`](edgeone/bili-relay/README.md)。

### 本地开发

```bash
cp .dev.vars.example .dev.vars   # 修改里面的密码与密钥
npm run dev                       # http://127.0.0.1:8787
npm run typecheck
```

> 若本地机器内存紧张导致 `workerd` 启动失败（`tcmalloc MmapAligned ... failed`），属于运行环境问题，与项目代码无关；可改用内存充足的机器或直接 `wrangler deploy` 到 Cloudflare 验证。
>
> 本机应急预览可用 `SEED=1 PORT=8792 npm run dev:node`（即 `node tools/local-runner.mjs`）：它用 esbuild 打包同一份 `src/index.ts`，在 Node 上模拟 KV 与用量统计（内存，不持久化），仅用于本地/局域网预览，**不能替代真实的 Cloudflare 运行时**。`SEED=1` 会尝试从相邻的 `WangYiMusic/accounts/*.cookie`、`BiliBiliDown/accounts/*.cookie` 读取 Cookie 放入内存（也可用 `NETEASE_COOKIE_FILE` / `BILIBILI_COOKIE_FILE` 指定），这些 Cookie 不会写入仓库。

### SEO 构建与校验

- 元数据单一数据源：`seo/routes.mjs`（12 个可索引路由的标题、描述、日期、面包屑、JSON-LD 类型、sitemap/RSS 配置）。
- `npm run build:seo`：生成/更新各页 `<!-- seo:start -->` ~ `<!-- seo:end -->` 区块、`public/sitemap.xml`、`public/rss.xml`、`public/llms.txt`、`public/assets/js/seo-meta.js`。
- `npm run check:seo`：静态校验（唯一 title/description、canonical、JSON-LD、sitemap/rss/llms、死链、noindex）。
- `npm run check:seo:live`：线上冒烟；Cloudflare 的 HTTPS/HSTS/尾斜杠 301 配置完成后可用 `npm run check:seo:live -- --strict`。
- GitHub Actions 在部署前自动执行 `build:seo` + 生成物检查 + `check:seo`，部署后执行 live smoke。详见 [`docs/SEO.md`](docs/SEO.md)。

## 获取 Cookie

- **管理后台扫码（推荐）**：`/admin` → 账号 → 「扫码添加」，网易云用网易云音乐 APP、B 站用哔哩哔哩 APP 扫码确认，账号自动入库并验证。
- **手动粘贴**：
  - 网易云：浏览器登录 music.163.com → 开发者工具 Network → 任意请求的 Cookie，整串粘贴；也支持只粘贴 `MUSIC_U` 的值。需要黑胶会员才能解析无损及以上音质。
  - B 站：浏览器登录 bilibili.com → 复制整串 Cookie（至少包含 `SESSDATA`），或只粘贴 `SESSDATA` 的值。清晰度档位由账号权限决定。
- 网易云 Cookie 验证曲目是 `1330348068`（《起风了》）无损音质；不要用周杰伦曲目验证（无版权，任何账号都会返回空地址）。

## 下载模型（为什么没有「保存到服务器」）

Cloudflare Worker 没有持久磁盘，所以本项目只保留两种交付方式：

1. **直链**：接口返回上游 CDN 的原始 URL（网易云音频 CDN、B 站 CDN）。能否直接下载取决于上游的 Referer/CORS 策略与网络环境。
2. **Worker 转发**：返回带签名与过期时间的 `/api/proxy?...` 链接。Worker 校验签名与域名白名单后，带正确的 Referer/UA 流式转发，支持 Range；下载时附 `Content-Disposition`。签名使用 `PROXY_SECRET`（或回退密钥），2 小时过期。

**界面选择**：网易云歌曲卡与 B 站视频详情都有「直链」入口，列出当前音质/清晰度下可用的上游地址；「转发下载 / 转发下载 DASH」才走 Worker。ZIP 打包必须走 Worker 转发（浏览器跨域与 Referer 限制），这些说明也写在界面里。工作台「设置」页（`#settings`）可设置网易云转发下载的保存格式：默认「原始格式」不转换；可选 MP3（320 kbps）、FLAC（24-bit）、WAV（24-bit PCM），在浏览器内本地转换，设置只保存在当前浏览器（localStorage）。

ZIP 打包全部在浏览器内完成：

- 歌单 / 专辑：逐首取播放地址 → 通过代理流式读取 → 按 `序号 - 歌名 - 歌手.扩展名` 写入 ZIP；同时附带 `.lrc` 歌词（有译文时一并附上）、专辑/歌单封面（`专辑封面.jpg` / `歌单封面.jpg`）、`covers/` 曲目封面（400px，可选，获取失败会跳过）与 `歌单信息.txt`。
- 逐文件下载（单曲「转发下载」与「逐文件下载选中」）：不再另存 `.lrc` / 封面文件，而是把 `TITLE / ARTIST / ALBUM`、完整歌词、封面图片写进音频元数据本身。MP3 用 ID3v2.3（`TIT2`、`TPE1`、`TALB`、`USLT`、`APIC`）；FLAC 用 `VORBIS_COMMENT`（`TITLE`、`ARTIST`、`ALBUM`、`LYRICS`）与 `PICTURE`。写标签只改文件头、音频帧原样流式拷贝；解析失败时原样透传，不影响下载。当前支持 MP3 / FLAC；其它容器（如 Dolby MP4）会跳过写入，可改用 ZIP 模式附带独立歌词与封面。
- 在工作台「设置」页选择非原始保存格式时，单曲「转发下载」与「逐文件下载选中」会先在浏览器内解码源音频、重编码为目标格式，再写入元数据。MP3 / FLAC 仍走上面的标签流程；WAV 不写标签。ZIP 打包与「加入打包」保持原始格式，不应用该设置。源格式已经是目标格式时直接保存原文件，不重复编码。M4A/AAC 目标未提供（涉及额外 AAC 专利与 GPL 解码组件）；实际支持目标为 MP3 / FLAC / WAV。
- 单曲：歌曲卡另提供「ZIP（含封面/歌词）」；「加入打包」的网易云条目也会附带歌词与封面（若可用）。
- 逐文件与 ZIP 的音频、歌词、封面文件名统一使用「序号 - 歌名 - 歌手」等可读名称（单曲为「歌名 - 歌手」），不再暴露 `netease_<id>` 占位名。
- 试听：试听面板是自绘播放器（隐藏 `<audio>` + `/api/proxy` 的 `dl=0` 内联流），不显示浏览器默认控件、不跳转、不弹新标签页；提供播放/暂停、进度拖动、上一首/下一首（专辑/歌单）、音量与静音，并同步高亮歌词。
- B 站合集 / 多 P：逐条解析并下载。默认用 `format=mp4` 的单文件 MP4（含音轨，清晰度受账号权限限制）；选择「高清 DASH」时，视频轨与音频轨会分别放入同一个文件夹（如 `001_标题/001_标题.video.m4s` + `.audio.m4a`），并在 `说明.txt` 里给出 ffmpeg 合并命令。单个视频选择 1080P 及以上点「转发下载 MP4」时，浏览器会用纯 JS 重封装 DASH 为 MP4；批量高清仍用 DASH ZIP + ffmpeg 说明。
- 大文件建议优先用浏览器自带的单文件下载（直链或代理），ZIP 受浏览器内存限制。
- 网易云本地格式转换：目标格式 MP3 / FLAC / WAV；转换在浏览器内完成（WASM/JS），不上传音频。源格式 MP3 / FLAC / WAV 使用内置解码器，其他源格式（如 M4A/AAC、Ogg）尝试浏览器原生解码；不支持时请保持原始格式。首次转换会加载约 0.6MB 本地脚本；大文件在移动端可能耗时较长。修改 `src/client/audio-convert.js` 后需运行 `npm run build:audio` 重新生成 `public/assets/vendor/audio-convert.js`。

## 界面主题

沿用终末地（endfield-ui）视觉规范，变体卡：**standard**（强调 yellow / 纸色 neutral / 切角 standard / 等高线 / 密度 standard / 动效 full）。页面类型：工作台为控制台，管理后台为登录页 + 控制台。主视觉：服务/任务概览 + 网易云与 B 站双解析台 + 打包清单与任务队列；管理后台为真实用量大数字 + 自绘请求/失败趋势。所有数字来自真实接口与统计，无外部字体/图表/图标 CDN。工作台不展示账号状态与后台入口；移动端底部标签栏固定为 **网易云 / B 站 / 打包 / 任务 / 设置** 五项，不提供「更多」抽屉。设置页（`#settings`）用于网易云转发下载保存格式；设置只存于当前浏览器 localStorage。

- 表单控件：`<select>` 保留原生元素与表单语义，由 `theme-controls.css` + `theme-select.js` 改造成主题触发的自绘下拉菜单（细线边框、原生箭头替换为 CSS 折角、当前项与悬停项用墨块/强调黄区分、支持键盘、触屏、定位翻转与外部点击关闭）。工作台与管理后台共用；复选框、分段单选与开关沿用 `bs-check`、`ef-seg`、`ef-switch`。

## 管理后台与安全

- 管理员会话：HMAC-SHA256 签名的 HttpOnly Cookie（7 天），密码来自 `ADMIN_PASSWORD` 密钥；未配置密码时管理接口不可用。
- 账号 Cookie 存于 KV：`account:{service}:{id}` 为完整 Cookie，`accounts:{service}` 只是脱敏元数据（`MUSIC_U=abcd...wxyz` / `SESSDATA=...`）。所有公开接口与后台接口都不会返回完整 Cookie。
- 扫码登录的 B 站会话 Cookie 暂存在 KV `qr:bili:<key>`，300 秒过期并删除。
- 代理链接全部经过 HMAC 签名与域名白名单（网易云 / B 站 CDN 域名），不是开放代理；`/api/img` 仅允许图片域名且校验 `content-type: image/*`。
- 管理后台没有默认密码；请使用强随机 `ADMIN_PASSWORD`、`SESSION_SECRET`、`PROXY_SECRET`。
- KV 是最终一致存储：高并发下刚添加的账号/设置可能延迟数秒生效。单人使用无感。
- 用量统计存在 Durable Object 内（单实例 `global`），按北京时间（UTC+8）切日；`recent` 只保留最近 500 条。检测页的解析任务单独保留最近 500 条、展示最近 100 条（原始输入 + 结果 + 错误码/原因）；服务开关关闭时产生的 `service_disabled` 拒绝不计入统计、最近活动与检测任务。
- **公开部署提示**：工作台 API 默认使用账号库的默认 Cookie，任何能访问 Worker 域名的人都可以调用解析/下载接口。若只打算自己用，建议把整个站点放到 Cloudflare Access（Zero Trust）之后，或在 WAF 中限制来源；管理后台本身已有密码保护。

## 目录结构

```
BetterStudio/
├── wrangler.jsonc          # Worker / Assets / KV / Durable Object 绑定
├── package.json
├── src/
│   ├── index.ts            # Worker 入口、/api/health、/api/config、路由分发
│   ├── env.ts              # Env 绑定类型
│   ├── types.ts            # 共享类型、音质/清晰度表、默认设置
│   ├── store.ts            # KV 账号库与设置
│   ├── auth.ts             # 管理员会话
│   ├── stats.ts            # 统计写入客户端
│   ├── lib/                # crypto、cookie、http、sign、proxy、qr、upstream
│   ├── services/           # netease.ts / bilibili.ts 上游客户端
│   ├── client/             # audio-convert.js：浏览器音频转换源码（esbuild 打包到 vendor）
│   ├── routes/             # netease / bilibili / admin / proxy 路由
│   └── durable/stats.ts    # SQLite Durable Object
├── edgeone/bili-relay/     # EdgeOne B 站 API 中转源码与部署说明
├── public/
│   ├── index.html          # 工作台
│   ├── admin.html          # 管理后台
│   └── assets/             # endfield 主题、应用样式与脚本、settings、fflate/Mediabunny/audio-convert、图标
└── docs/API.md             # 完整接口契约（团队协作基准）
```

## API 概览

完整请求/响应结构见 [`docs/API.md`](docs/API.md)。所有接口返回 `{ ok: true, data }` 或 `{ ok: false, error: { code, message } }`。

| 分类 | 接口 |
| --- | --- |
| 公共 | `GET /api/health`、`GET /api/config` |
| 网易云 | `POST /api/netease/search`、`POST /api/netease/parse`、`POST /api/netease/url`、`POST /api/netease/urls`、`POST /api/netease/lyrics`、`GET /api/netease/lyric` |
| 哔哩哔哩 | `POST /api/bilibili/resolve`、`GET /api/bilibili/playinfo`、`GET /api/bilibili/search`、`GET /api/bilibili/collections`、`GET /api/bilibili/subtitles`、`GET /api/bilibili/danmaku` |
| 代理 | `GET /api/proxy`（签名）、`GET /api/img`（图片域名白名单） |
| 管理 | `POST /api/admin/login`、`POST /api/admin/logout`、`GET /api/admin/session`、`GET /api/admin/accounts`、`POST /api/admin/accounts/:service`、`POST /api/admin/accounts/:service/:id/{default,verify,toggle,rename}`、`DELETE /api/admin/accounts/:service/:id`、`POST /api/admin/qr/:service/create`、`GET /api/admin/qr/:service/poll`、`GET /api/admin/stats`、`GET/POST /api/admin/settings` |

## 已知限制

- 需要 Cloudflare 账号；KV 命名空间需手动创建并填 id。
- 网易云高音质依赖会员 Cookie；无版权/无权限曲目不会伪造音源。
- B 站 1080P+ / 4K / HDR / 杜比对账号与大会员有要求；游客通常只有 360P/480P。B 站单文件 MP4（durl）最高只提供 720P；1080P 及以上只有 DASH 分离流，界面会用浏览器内纯 JS 重封装（Mediabunny，不重新编码）合并成 MP4，默认建议上限 400MB（低内存设备 200MB），过大或编码不支持时请用「转发下载 DASH」或「加入打包」。
- 播放/下载受上游 CDN 策略影响；直链失败时用 Worker 转发链接。
- **B 站 API 的 Cloudflare 出口可能被 412 风控**：已通过 EdgeOne 海外中转解决。需要正确配置 `BILI_RELAY_URL` 与 relay 的 `BILI_RELAY_SECRET`；relay 不可用或未配置时会回退直连。EdgeOne 预设域名在中国大陆可能 401（Worker 海外出口可用）；若需大陆直连 relay，需要自定义域名 + HTTPS 证书/备案。B 站 CDN 媒体目前由 Cloudflare 直取（已实测 Range 206）；如果 CDN 也被封，需要再增加媒体中转。
- Worker 单次请求有子请求与 CPU 时间限制；歌单最多 500 首、批量歌词 200 首，超出请分批。
- 用量统计按请求写入 Durable Object，不计 CDN 直链下载的字节数（只统计代理转发的 `Content-Length`/实际流字节）。
## 来源与致谢

- 网易云解析、eapi/扫码登录逻辑移植自同工作区的 `WangYiMusic`（原始项目 [Suxiaoqinx/Netease_url](https://github.com/Suxiaoqinx/Netease_url)，MIT）。
- 哔哩哔哩解析、WBI 签名、扫码与下载模型移植自同工作区的 `BiliBiliDown`（MIT）。
- 界面依据 [endfield-ui](https://github.com/hhikr/endfield-ui-skill) 规范实现，Saira 字体随仓库自托管（SIL OFL 1.1）。
- B 站高清 MP4 浏览器内重封装使用 [Mediabunny](https://mediabunny.dev)（MPL-2.0），许可文本见 `public/assets/vendor/mediabunny.LICENSE.txt`。
- 网易云本地音频转换使用 `@audio/decode-mp3`、`@audio/decode-flac`、`@audio/decode-wav`、`@audio/encode-mp3`、`@audio/encode-flac`、`@audio/encode-wav`（含 LAME、libFLAC、mpg123 等组件）；许可与版权文本见 `public/assets/vendor/audio-convert.LICENSES.txt`。
- 本项目的改造点：把两套 Flask 服务改写成 Cloudflare Worker + KV + SQLite Durable Object；移除服务器落盘/任务队列；所有 ZIP 改为浏览器流式生成；新增统一管理后台与用量统计。
