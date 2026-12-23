# KingDove Studio SEO 方案与实施记录

> 主域：`https://studio.sumuxi.cfd`　｜　目标：中文优先（百度、必应），核心词「网易云解析」「哔哩哔哩解析」
> 更新时间：2026-12-21

## 一、Baiduspider 被 Cloudflare 屏蔽的问题（已解决）

线上 `https://studio.sumuxi.cfd/robots.txt` 当前由 Cloudflare 注入了一段 Managed robots.txt，其中包含：

```txt
User-agent: Baiduspider
Disallow: /
```

**这会让百度爬虫直接放弃抓取整站**，是「百度搜不到本站」的直接原因之一。这段内容来自 Cloudflare 的 **AI Crawler and Agent access policies / Bot Preference Sync**（Training 策略设为 Disallow），即使站点自己的 `robots.txt` 写了 `Allow: /`，Cloudflare 也会把它前置合并，无法在代码改动中绕过。

> **状态更新（2026-12-21 22:50 已验证）**：Cloudflare 的托管段已移除。线上 `robots.txt` 现在只包含站点自己的规则：`User-agent: Baiduspider / Allow: /`、`User-agent: * / Allow: /`、`Disallow: /api/`、`/admin`、`/admin.html` 与 `Sitemap: https://studio.sumuxi.cfd/sitemap.xml`。Baiduspider、bingbot、Googlebot、PetalBot 的请求均返回 200。

### 已在 Cloudflare 控制台完成的操作（留档）

1. 打开 Cloudflare Dashboard → 选择域名 `sumuxi.cfd` → **Security** → **Settings**。
2. 在 **Bot traffic** 中找到 **AI Crawler and Agent access policies**（旧称 Configure AI bot policies）。
3. 把 **Training** 改为 **Allow (do not block)**（三个策略都为 Allow 时 Cloudflare 不再注入托管内容）。
4. 如果设置里出现 **Enable Bot Preference Sync**，将其关闭并保存。
5. 验证（浏览器打开或命令行）：

```bash
curl -s https://studio.sumuxi.cfd/robots.txt
```

确认返回内容中包含 `Sitemap: https://studio.sumuxi.cfd/sitemap.xml`，且**不再出现** `User-agent: Baiduspider` + `Disallow: /`。

同时确认：

- 没有开启覆盖整站的 Cloudflare Access（只应保护 `/admin`，或不使用 Access）。
- WAF / Bot Fight Mode / 速率限制没有拦截 Baiduspider、Bingbot。部署后可用 `curl -A "Baiduspider" -I https://studio.sumuxi.cfd/` 确认返回 200。
- 若以后需要华为 PetalBot 等其它搜索引擎，也要在同一个策略里放行（当前托管列表也会屏蔽 PetalBot）。

## 二、已实施（含 2026-12-23 SEO 重做）

### 技术 SEO 基线

- 主站固定 canonical 为 `https://studio.sumuxi.cfd`，所有页面（首页、`/guides` 与 10 个内容页，共 12 个可索引路由）各自拥有唯一的 `title`、`description`、`canonical`、Open Graph 与 Twitter Card。
- 首页 JSON-LD：`WebSite`（`alternateName: BetterStudio` 用于品牌过渡）+ `Organization` + `WebApplication`。
- JSON-LD（2026-12-23 重做）：首页 `WebSite` + `Organization` + `WebApplication`；FAQ 页 `FAQPage` + `BreadcrumbList`；指南页 `WebPage` + `TechArticle` + `BreadcrumbList`；关于 / 更新日志 / 全部指南为 `WebPage` + `BreadcrumbList`。
- `public/robots.txt`：允许抓取，禁止 `/api/`、`/admin`、`/admin.html`，声明 Sitemap；并显式加入 `User-agent: Baiduspider / Allow: /`。
- `public/sitemap.xml`：包含 12 个可索引 URL（首页、`/guides`、10 个内容页），绝对地址使用主域。
- `/admin` 与 `/admin.html` 加 `<meta name="robots" content="noindex, nofollow">`。
- `wrangler.jsonc` 的 `not_found_handling` 改为 `404-page`，未知路径返回带站内导航的 `404.html`（状态码 404，noindex）。
- 分享图 `public/assets/og-image.png`（1200×630，品牌视觉）。
- 首页：标题、描述、H1 更新为含核心关键词的文案；底部增加可见的「使用指南」入口与页脚内链（真实 `<a href>`，非 JS 路由）。

### 可索引内容页

| 页面 | 地址 | 目标意图 |
| --- | --- | --- |
| 全部指南 | `/guides` | 指南聚合页、站内导航与长尾入口 |
| 网易云使用指南 | `/guide/netease` | 网易云音乐解析、歌单下载、音质与格式转换 |
| B 站使用指南 | `/guide/bilibili` | 哔哩哔哩视频解析、清晰度、MP4/DASH 合并 |
| 歌单与专辑批量解析 | `/guide/netease-playlist` | 网易云歌单批量解析、专辑解析、批量下载与 ZIP |
| 网易云会员音质解析 | `/guide/netease-vip` | 无损 FLAC、Hi-Res、SVIP 档位与账号权限条件 |
| 哔哩哔哩番剧解析 | `/guide/bilibili-bangumi` | 番剧 ep / ss 链接、剧集列表、字幕与批量下载 |
| B 站大会员高清解析 | `/guide/bilibili-vip` | 1080P+、大会员权限、DASH 与浏览器重封装 |
| 打包与格式转换指南 | `/guide/pack` | 歌单打包 ZIP、MP3 / FLAC / WAV 转换 |
| 常见问题 | `/faq` | 解析失败、音质、隐私、版权 |
| 关于本站 | `/about` | 品牌词、功能与技术说明、免责声明 |
| 更新日志 | `/changelog` | 版本与功能变化，保持新鲜度 |

所有内容页均为静态 HTML（不依赖 JS 渲染正文），复用 endfield 主题与 `/assets/content.css`，并共享站内导航、面包屑与页脚内链。

### 2026-12-23 SEO 重做（参考 2x.nz 两篇文章）

- **单一数据源**：新增 `seo/routes.mjs`（12 个路由的标题、描述、日期、面包屑、结构化数据类型、sitemap/RSS 配置），新增 `tools/build-seo.mjs` 生成各页 `<!-- seo:start -->` ~ `<!-- seo:end -->` 区块、`sitemap.xml`、`rss.xml`、`llms.txt` 与客户端 `assets/js/seo-meta.js`；`app.js` 的视图标题也改由 `seo-meta.js` 提供。
- **结构化数据补全**：所有内容页补 `BreadcrumbList`；指南页增加 `TechArticle`（含日期、作者、发布者、主图）；FAQ 保留 `FAQPage`；首页保留 `WebSite`/`Organization`/`WebApplication`。
- **无 JS 可用性**：内容页禁用 JS 仍完整可读；首页加入 `<noscript>` 提示与 `/guides`、`/faq` 链接；`/guides` 聚合页列出全部 10 个内容页，首页与所有页面的 header/footer 增加真实链接。
- **RSS 与 llms.txt**：生成 `public/rss.xml`（8 条：7 个指南 + 更新日志）与 `public/llms.txt`；所有可索引页加入 RSS alternate 链接。
- **自动化校验**：新增 `npm run check:seo`（静态校验：唯一 title/description、canonical、JSON-LD、sitemap/rss/llms、死链、noindex）与 `npm run check:seo:live`（线上冒烟，支持 `--strict`）；GitHub Actions 在部署前运行 `build:seo` + 生成物检查 + `check:seo`，部署后运行 live smoke。
- **仍然不迁 SSR**：本站不是 React SPA，内容页已静态直出；不引入 React Router 7 / Next.js / VPS，也不做按 UA 分流（避免 cloaking 与运维复杂度）。采纳的是文章的方法论：单一元数据源、真实链接、无 JS 验收、结构化数据、构建期生成与自动化校验。
- **维护约定**：修改页面正文或元数据后，同步更新 `seo/routes.mjs` 中对应路由的 `dateModified` / `lastmod`，再运行 `npm run build:seo`；提交前运行 `npm run check:seo`。

### 参考「不用 SSR 不配有 SEO？」文章的落地

该文章的核心思路是：**爬虫需要的是可读的静态 HTML，而不是 JS 渲染出来的空壳**；工具类页面只需要标题与描述即可满足 SEO，真正能拿流量的还是内容驱动的页面（文章 / 帖子），可以静态生成或由独立端点输出，不需要 SSR 框架。

对应到本站：

- 本站首页与所有内容页原本就是 Workers Assets 直出的静态 HTML，不经过 Worker 运行时（只计静态资源，不消耗 Worker 免费请求额度），因此**不需要 SSR，也不需要按 User-Agent 给爬虫返回另一套 HTML**。
- 没有采用「爬虫 / 浏览器返回不同内容」的动态重写：那属于动态渲染，维护成本高且存在 cloaking 风险；本站直接用同一份静态 HTML 服务用户和爬虫。
- 按文章「内容驱动页面才能拿搜索流量」的思路，本次新增 4 个专题内容页（歌单批量 / 专辑、网易云会员音质、番剧解析、B 站大会员高清），作为长尾关键词的落地页；首页「使用指南」卡片从 4 个扩展到 8 个，父级指南与相关链接也互相打通。
- 工具页面本身（解析表单、播放器）仍然依赖 JS 交互，这是工具属性决定的；按文章观点，这类页面有独立标题与描述即可，长尾内容交给上面的专题页承担。

### 关键词覆盖（已落到页面）

- **品牌词**：KingDove Studio；`BetterStudio` 作为曾用名保留在 JSON-LD 的 `alternateName` 中。
- **网易云音乐**：网易云音乐解析、网易云音乐会员解析 / 会员音质、专辑解析、歌单批量解析、无损音乐解析、MP3 / FLAC / WAV 转换。
- **哔哩哔哩**：Bilibili、哔哩哔哩视频解析、B 站视频解析、番剧解析、大会员视频解析（需账号具备对应权限）、合集批量下载、DASH 合并。
- **通用**：视频解析、歌单批量解析、浏览器 ZIP 打包。

这些关键词已自然分布在页面 `<title>`、meta description、H1 / H2、正文、JSON-LD 与站内链接锚文本中（未使用已失效的 meta keywords 标签）。涉及「会员 / 大会员」的内容均明确注明需要对应账号权限、不会绕过会员或大会员限制，避免误导和合规风险。每次推送部署后，GitHub Actions 的 IndexNow 步骤会自动把最新 sitemap URL 再次通知必应。

### IndexNow（必应，无需 Webmaster 账号）

- 校验文件：`public/55cb7a0f7e367e7781e8c5e41bb1f9e2.txt`。
- GitHub Actions 在 `wrangler deploy` 成功后执行 `node tools/indexnow.mjs`，读取 `public/sitemap.xml` 中的 URL 并提交到 `https://api.indexnow.org/indexnow`（Bing / Yandex / Seznam 等共享通知）。
- 本地可用 `npm run indexnow -- --dry-run` 查看将提交的负载；`npm run indexnow` 会实际发送。
- 部署失败或 IndexNow 失败不会影响已完成的部署（该步骤设置了 `continue-on-error`）。

## 三、还需你完成 / 建议做的事

### 1. Cloudflare 设置（已完成，见第一节）

已按第一节完成设置并验证：Cloudflare 托管段已移除，百度爬虫可按 robots.txt 抓取本站。

### 1b. Cloudflare 配置：HTTPS 强制、HSTS、尾斜杠 301（已完成）

> **状态更新（2026-12-23 23:43 已验证）**：三项配置已由域名所有者在 Cloudflare 控制台完成。`npm run check:seo:live -- --strict` 全部 PASS、无警告：`http://` 301 到 https，HSTS `max-age=15552000`，`/about/`、`/guide/netease/`、`/guides/` 等尾斜杠 URL 均 301 到无斜杠地址。以下操作步骤留档。

1. **Always Use HTTPS**：Cloudflare Dashboard → 域名 `sumuxi.cfd` → **SSL/TLS** → **Edge Certificates** → 开启 **Always Use HTTPS**。
   验证：`curl -sI http://studio.sumuxi.cfd/ | head -3` 应返回 301/308 且 `Location: https://studio.sumuxi.cfd/`。
2. **HSTS**：同一 **Edge Certificates** 页面 → **HTTP Strict Transport Security (HSTS)** → 启用；Max Age 建议先设 6 个月（15552000）；Include subdomains 请先确认 `bilibili-proxy.sumuxi.cfd` 等子域都支持 HTTPS 后再开；Preload 暂不勾选。
3. **尾斜杠 301**：Cloudflare Dashboard → **Rules** → **Overview** → **Create rule** → **Redirect Rule**。
   - 规则名：`Trailing slash to canonical`；匹配 **Request URL**：`https://studio.sumuxi.cfd/*/`；Target URL：`https://studio.sumuxi.cfd/${1}`；Status code：**301**；Preserve query string：开启。
   - 也可用静态重定向列表逐一配置 `/about/` → `/about` 等 12 个地址。
   - 验证：`curl -sI https://studio.sumuxi.cfd/about/ | grep -Ei 'HTTP/|location'` 返回 301 到 `/about`。
4. 可选：如 `betterstudio.*.workers.dev` 仍可直接访问，建议在 Workers 的 Domains & Routes 中关闭 workers.dev 路由，或 301 到主域，避免重复主机名。

### 2. 百度收录（可选但推荐，只需注册一次）

- 百度没有免账号的 IndexNow 等价接口。要让新站更快被百度发现，注册一次 **百度搜索资源平台**（`ziyuan.baidu.com`），验证域名后提交 `https://studio.sumuxi.cfd/sitemap.xml` 即可；后续可每月查看一次索引量。
- 如果不注册，百度仍会通过 `sitemap.xml`、外链和自然爬取发现本站，但速度更慢，且无法看到抓取异常。
- **Bing / Google 不需要注册**：Bing 已由 IndexNow 自动通知，Google 会通过 sitemap 与链接自行抓取。

### 3. 外链与品牌曝光（对排名真正重要）

- 在 GitHub 仓库 About/README、V2EX、知乎、掘金、少数派、B 站专栏等渠道发布 2–3 篇实用文章（例如「网易云歌单在浏览器里打包成 ZIP」「B站 DASH 音视频合并不用重编码」），链接到对应指南页。
- 所有渠道统一使用「KingDove Studio」；旧名 BetterStudio 写成「曾用名」。
- 不要购买链接或做站群。

### 4. 监测（每周 10 分钟）

- 百度搜索资源平台：抓取异常、索引量、普通收录提交；必应可用 Bing Webmaster（可选）或观察 IndexNow 提交结果。
- 关注长期词：「网易云解析」「哔哩哔哩解析」竞争激烈，新站需要时间与内容积累；先用长尾词获取首批流量。
- 可选接入 Cloudflare Web Analytics（无 Cookie、轻量）；现有 Durable Object 统计只覆盖 API。

## 四、后续内容规划（可选）

- 可继续新增「浏览器内音频格式转换」「B 站字幕与弹幕」等专题页，围绕具体问题写 600–1200 字实用内容。
- 根据真实查询词补充 FAQ；每 2–4 周更新一次内容页（更新 `lastmod` 与日期）。
- 如果希望工具各视图也能被单独检索，可后续把 `#netease`、`#bilibili` 改为 `/netease`、`/bilibili` 等服务端可达路径；当前优先做内容页。

## 五、风险与提醒

- **合规风险**：解析 / 下载第三方音视频可能触发版权投诉、域名拦截或搜索降权。页面与页脚已注明「仅供个人学习与备份自己有权访问的内容使用」，请勿公开宣传绕过付费或会员限制。若只打算自用，最稳妥的是整站 Cloudflare Access + noindex，而非做 SEO。
- **可达性**：`studio.sumuxi.cfd` 在 Cloudflare 海外节点；大陆访问速度与百度抓取稳定性需要持续观察。若百度抓取失败，优先检查 Cloudflare 是否放行 Baiduspider。
- **内部标识保持原样**：Worker 名 `betterstudio`、KV 名 `betterstudio-kv`、EdgeOne 项目名、relay 密钥派生标签、localStorage 键未改名，避免破坏部署与数据。
