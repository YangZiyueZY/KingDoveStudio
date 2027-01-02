# 下载兼容、报错监测与代理运维 —— 部署与运维手册

> 本文件配合 [`../edgeone/bili-relay/README.md`](../edgeone/bili-relay/README.md) 与 [`../extension/README.md`](../extension/README.md) 使用。所有代码均已在本地完成，**默认不会自动改变现有线上行为**：
> - 用户端「下载方式」默认 `auto`（保持原有流式下载）；手动切到「浏览器兼容模式」才会启用原生下载并禁用专辑/ZIP；「下载工具模式」提供 IDM 接管与 aria2 清单导出。
> - B 站 302 直连后台开关 `bili.biliDirect` 默认关闭；B 站媒体下载默认仍走 `/api/proxy`。
> - **API 代理节点（EdgeOne 中转 / 主 Worker 直连）全部在管理后台「API 代理」里配置**：仓库与 `wrangler.jsonc` 不写死任何代理地址与密钥，`wrangler.jsonc` 已无 `vars`。
> - v6（2027-01-02）起**家宽节点整套删除**：`src/lib/home-resolver.ts`、`home-node/`、`HOME_*` 五个环境变量、`settings.bilibili.homeNode`、`BILI_RELAY_URL` / `BILI_RELAY_SECRET`、`src/index.ts` 的 scheduled 检查都不存在了；不再有第二条解析通道。

## 一、管理后台新增能力

### 1. 报错监测（`/admin` → 报错监测）
- 不再被 `ViewTransition opt-in disabled` 等过渡动画中止噪声刷屏（前端 `boot.js` + `endfield/fx.js` 修复 + 后端 `client-errors.ts` 双端过滤，并在面板显示已过滤噪声计数）。
- 下载/解析/转换等被业务 `catch` 处理的真实失败，现在通过 `BSReport` 与 `observe.js` 主动上报，携带：
  - 阶段 `stage`（`parse` / `url_resolve` / `request` / `download_mode` / `transfer_write` / `remux` 等）
  - 本站 HTTP 状态 `httpStatus`、业务码 `bizCode`、上游真实状态码 `upstreamHttp`（区分“本站签名 2h 过期 403”与“上游 CDN 防盗链 403/567”）
  - 目标 CDN 域名 `targetHost` / 最终重定向域名 `finalHost`、CF 边缘机房 `edgeColo`、国家粗码 `country`
  - 保存模式 `saveMode`（`fs_picker` / `blob_buffer` / `native` 等）、下载通道 `channel` 与回退链路信息（如直连失败后回退代理成功只记 `warn/recovered`）。
- 列表支持按严重级别/大类/关键词筛选、「隐藏已知噪声」开关、指纹分组聚合、游标加载更多与按 `operationId` 查看整条前后端链路时间线。
- 存储保留：错误明细保留 14 天（最多 1 万条）、用户反馈保留 30 天、小时聚合保留 90 天；数据库升级通过 `PRAGMA user_version` + `table_info` 幂等迁移，重复启动不会报 `duplicate column`。
- v6 追加：管理侧错误信息 `taskErrorMessage` 过 `sanitizeTextSecrets` 脱敏；`hideNoise` 的 SQL 条件补了括号（原来会绕过其它筛选，审计 L4）。

### 2. 用户一键反馈与诊断闭环
- 下载任务失败卡片显示具体失败原因，并提供「一键反馈」按钮；设置页也有「问题反馈与自检」入口。
- 反馈内容只含脱敏后的错误上下文、最近 30 步操作轨迹与用户备注（**自动剥除 URL query、`sig`、`u=`、Cookie 等敏感串，不收集联系方式**）。
- 提交成功返回反馈编号 `FB-XXXXXX`，用户可凭编号在社区/群里报给作者查询；作者可在后台「用户反馈」里更新处理状态、写内部备注与公开回复。
- 用户侧「一键下载自检」提供轻量探针（不下载完整大文件），自动区分是浏览器能力不支持、本地网络、直连 CDN 被拦还是 Worker 出口被上游拒绝。

### 3. 管理后台告警红点（不接外部 Webhook）
- 告警仅在管理后台显示红点与未恢复告警卡片，无需配置任何外部机器人密钥。
- 内置规则（30 分钟冷却 + 自动恢复标记）：
  1. `bad_signature` 10 分钟内突增（可能签名逻辑/密钥异常）；
  2. 上游 CDN `403/567` 15 分钟内集中爆发；
  3. 滚动 1 小时下载失败率超阈值（带样本量下限防误报）；
  4. 疑似页面 OOM/中断恢复事件 `suspected_interrupted` 短时多访客出现。

### 4. 管理后台登录锁定与设置脱敏（v6 安全加固）
- 登录失败按 IP 哈希计数（KV `login:fail:<sha256(ip)>`）：15 分钟内失败 **10 次** 后该 IP 直接 `429 too_many_attempts` + `Retry-After`；登录成功即清零。锁定期内正确密码也拒。
- `GET /api/admin/settings` 与 `POST /api/admin/settings` 的响应里，`api.proxies[].secret` 恒为 `''`，只附 `secretSet: true/false`；保存节点时 `secret` 留空 + `keepSecret: true` 表示「沿用原密钥」。
- 未登录访问 `GET /api/admin/session` 只回 `{ authenticated: false }`（不再暴露「是否已配置管理员密码」）。

## 二、API 代理（EdgeOne 中转）部署与运维

接口契约见 [`API.md`](API.md) 的「API 代理节点与平台路由（v6）」；测试见 `tests/api-relay.test.mjs`。

### 1. 代理链怎么工作（一句话版）

- 每个上游请求都按**平台**（`bilibili` / `netease`）走 `settings.api.routing[platform]` 的**有序节点链**。
- 节点类型两种：`relay` = 外部中转（EdgeOne 海外中转，需要 URL + 密钥）；`direct` = 主 Worker / Cloudflare 直接出网（不需要 URL）。
- 传输失败 / 5xx（relay 自身故障）→ 自动换下一个节点；**全链 infra 失败 → 直连兜底一次**（响应头 `x-api-node: direct-fallback`）。
- **412 / `-352` / `-10403` / `-688` / `-689` / `-509` → 只换下一个 `relay` 节点，绝不落到 `direct`**（Cloudflare 出口撞 B 站必被风控，去撞只会更糟）。链上没有下一个 relay 就直接把风控错误返回给调用方。
- 响应头 `x-api-node` 标明实际命中：`<节点 id>` / `direct` / `direct-fallback`；`BiliUpstreamError.node` 与路由的 `x-biz-code` / `x-error-kind` 一起用于排障。
- 熔断：某节点连续 **3 次** infra 失败 → **60s 内跳过它**（KV `cache:relay:fail:<nodeId>`），成功一次即清零。
- 缓存：`cache:bili:wbi` / `cache:bili:buvid`（30 分钟）、`cache:bili:search:*`（90s）、`cache:bili:resolve:*`（60s）、`cache:ne:search:*`（90s）、`cache:ne:url:*`（90s）、`cache:ne:lyric:<id>`（3 天）。命中缓存不打上游。

### 2. 后台配置（节点 + 平台路由）

登录 `/admin` → 设置 → 「API 代理（中转）」：
1. **节点列表**：名称 / 类型（`relay` | `direct`）/ 访问地址 / 密钥（password 框，留空表示不改）/ 启用 / 上移 / 下移 / 删除；底部「+ 添加节点」。
2. **平台路由**：`bilibili` 与 `netease` 各一条有序链，从节点里挑并排顺序。
3. 点保存（与其它设置一起 `POST /api/admin/settings` 的 `api` 字段）。

默认值（`DEFAULT_SETTINGS.api`）：

- `proxies = [edgeone(relay, url/secret 留空), direct(direct)]`；
- `routing = { bilibili: ['edgeone'], netease: ['direct'] }`。

**首次部署后必须做的一步**：EdgeOne relay 发好之后，把它的地址（例如 `https://<relay-domain>`）与 `BILI_RELAY_SECRET` 填进 `edgeone` 节点并保存。`edgeone` 节点 url 为空时会被 `apiNodes` 过滤掉，B 站请求会退化成 Cloudflare 直连（大概率 412 / `-352`）。

校验规则（保存失败会 400）：节点 ≤8 条；`relay` 的 URL 必须 http(s) 且**无 userinfo / 无 query / 无 hash**、≤300 字（保存时去末尾斜杠）；`direct` 忽略 URL；`secret` ≤200 字；`name` ≤40；`enabled` 必须布尔；每条平台路由 ≤8 个节点且 id 必须存在。

### 3. 密钥从哪来 / 怎么轮换

- **relay 侧**：EdgeOne 项目的环境变量 `BILI_RELAY_SECRET`。真实部署目录是 `../EdgeOneBiliRelay/`（不进 git，含 `.env`）；本仓库 `edgeone/bili-relay/` 是同一份源码，**两份必须一致**。
- **Worker 侧**：后台节点行的「密钥」（存 KV 设置）。两处必须一致，否则 relay 返回 401/403 —— 注意这类响应**带** `x-bili-relay: edgeone`，Worker 会当成 relay 的答复，**不会**误判成 infra 去直连重试。
- **向后兼容的派生值**：后台节点密钥留空时，Worker 用 `hex(HMAC-SHA256(PROXY_SECRET, 'betterstudio-bili-relay-v1'))` 当密钥（与历史部署值一致）。所以只要 Worker 的 `PROXY_SECRET` 没变，老 relay 仍能验签。
- **轮换建议**：直接在后台给节点设显式密钥，别依赖派生值。轮换顺序 —— 改 relay 环境变量并重新 deploy → **立刻**在后台把节点密钥改成同一个新值（中间的请求会 401）。只改 `PROXY_SECRET` 会同时改变派生值，等于同时换了 relay 密钥。

### 4. 部署顺序：**先部署 relay，再部署 Worker**（不要反序）

EdgeOne CLI（1.7.7）放在 `~/.local/eo-cli`，并已软链为 `~/.local/bin/edgeone`：

```bash
edgeone --version        # 期望 1.7.7；不在 PATH 就用 ~/.local/bin/edgeone
export PAGES_SOURCE=skills
edgeone whoami --json    # 未登录则 edgeone login（浏览器授权，需要人工给授权码）

# 1) 先发 relay（必须在真实部署目录，源码与本仓库 edgeone/bili-relay/ 保持一致）
cd ../EdgeOneBiliRelay
edgeone makers deploy --name betterstudio-bili-relay-overseas --area overseas --json

# 2) 再发 Worker
cd ../KingDoveStudio-Main
npm test && npx tsc --noEmit && npm run check:seo
npx wrangler deploy
```

**为什么不能反序**：新 Worker 会请求 relay 白名单里的新主机 —— 网易云 `music.163.com` / `interface3.music.163.com` / `interface.music.163.com`（v6 新增），以及 TV 端 `api.snm0516.aisee.tv` / `passport.snm0516.aisee.tv`。旧 relay 不认识它们，会直接返回 `403` `target not allowed`（**带** `x-bili-relay: edgeone`，Worker 不当成 infra 故障），结果是网易云解析（在 netease 路由被指到 relay 时）与去水印解析 / 管理后台 TV 扫码全部失败。
反过来「先 relay 后 Worker」期间，新 relay 对老的 GET/v1 请求行为逐字节不变，**老 Worker 零影响**，可以放心先发。回滚顺序相反：**先回滚 Worker（或先关开关），再回滚 relay**。

### 5. 上线验证清单

```bash
# 1) 节点配置是否生效：响应头必须出现期望的 x-api-node（节点 id / direct 之外的值说明走了 relay 或兜底）
curl -s -D - -o /dev/null 'https://<站点>/api/bilibili/playinfo?bvid=<BV号>&cid=<cid>&qn=80' | grep -i '^x-api-node'

# 2) 手工验 relay 本身（签名 GET）：应 200 且响应头带 x-bili-relay: edgeone
RELAY_URL=https://<relay-domain> RELAY_SECRET=<key> node -e "const c=require('crypto');const t='https://api.bilibili.com/x/web-interface/nav';const ts=String(Date.now());const sig=c.createHmac('sha256',process.env.RELAY_SECRET).update(ts+'\n'+t).digest('hex');fetch(process.env.RELAY_URL+'/api/relay',{headers:{'x-bili-target':t,'x-bili-ts':ts,'x-bili-sig':sig,'x-bili-ua':'probe'}}).then(async r=>console.log(r.status,r.headers.get('x-bili-relay'),(await r.text()).slice(0,80)))"

# 3) 去水印解析回归（应返回 channel=tv / durl:[] / userAgent）
curl -s 'https://<站点>/api/bilibili/playinfo?kind=video&channel=tv&aid=<aid>&cid=<cid>&qn=80' | head -c 400

# 4) 网易云接链回归（search 应正常，别再出现 -460/405 连续报错）
curl -s -D - -X POST 'https://<站点>/api/netease/search' -H 'content-type: application/json' -d '{"keywords":"测试","type":"song"}' -o /dev/null | grep -i '^x-api-node'
```

本机探测如需走代理，给 `curl` 加 `-x <proxy>`（Node 原生 fetch 不读 `HTTPS_PROXY`，需显式 dispatcher）。

### 6. 故障排查对照表

| 现象 | 先看什么 | 可能原因与处理 |
| --- | --- | --- |
| B 站解析报 412 / `bilibili_risk`，且 `x-api-node` 是 `direct` 或 `direct-fallback` | 后台节点与路由；KV `cache:relay:fail:<节点id>` | `edgeone` 节点 URL/密钥没填；节点被禁用；节点在 60s 熔断期内。填好地址与密钥、等冷却或删掉该 KV 键。 |
| relay 返回 401 / 403（响应头带 `x-bili-relay: edgeone`） | relay 环境变量 vs 后台节点密钥 | 两边密钥不一致（含轮换到一半）。改后台节点密钥，或重新 deploy relay。 |
| relay 返回 403 `target not allowed` | relay 版本 | relay 还是旧版（先发 relay！），或请求了非白名单主机。 |
| `x-api-node` 不是期望的节点 | 后台「平台路由」顺序与节点启用状态 | 路由顺序写错 / 该节点被禁用 / 该平台根本没配到这条链。 |
| 网易云频繁 `-460` / 405 | 是否绕过了 1.2s 自限速；KV 缓存是否命中 | 高并发批量请求会触发；必要时给 `netease` 路由加一个 relay 备节点，或降低前端批量大小。 |
| 所有站点请求样式/主题异常 | `public/_headers` 的 CSP | 改过 `public/*.html` 内联脚本却没重算 hash（见下一节）。 |

### 7. 回滚 / 紧急止血（优先用配置，不动代码）

1. **停用某个节点**：后台把节点行「启用」取消并保存 —— 立即生效（读 KV 设置，不用重新部署 Worker）。
2. **改路由**：把 `bilibili` / `netease` 的链改成可用节点组合（例如网易云 `direct` + 一个 relay 备节点）。注意 B 站链上没有 relay 就只能直连，很可能 412。
3. **回滚代码**：Worker 用 `npx wrangler rollback`（或重发上一版）；relay 用 `edgeone makers deploy` 重发上一版。**先回滚 Worker，再回滚 relay。**
4. **紧急止血不要做的事**：直接删掉 relay 的 `BILI_RELAY_SECRET` 会让 relay 直接 503，Worker 侧不会把它当 infra 故不会兜底，B 站会全挂。优先用第 1/2 条的开关。
5. **清熔断**：删 KV 键 `cache:relay:fail:<节点id>` 立即解除 60s 冷却。

## 三、CSP hash 同步规则（改 `public/*.html` 内联脚本或 `?v=` 必读）

`public/_headers` 的 CSP `script-src` **不使用 `'unsafe-inline'`**，改用 `sha256-<base64>` 白名单放行站内 5 段内联脚本（各页主题引导 + legacy 兜底）。**任何 `public/*.html` / `public/guide/*.html` 里可执行内联 `<script>` 的内容变了（哪怕只改 legacy 兜底脚本里的 `?v=` 版本号），hash 就会变**，必须同步更新 `public/_headers`，否则浏览器会直接拦掉该脚本（表现为主题闪烁 / 老内核兜底失效）。

重算命令（仓库根执行）：

```bash
node -e "const fs=require('fs'),c=require('crypto');for(const f of process.argv.slice(1)){const h=fs.readFileSync(f,'utf8');for(const m of h.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)){const a=m[1]||'';if(/\bsrc\s*=/i.test(a)||/ld\+json/i.test(a)||!m[2].trim())continue;console.log(f,'sha256-'+c.createHash('sha256').update(m[2],'utf8').digest('base64'));}}" public/*.html public/guide/*.html | sort -u
```

然后用输出的**唯一 hash 集合**替换 `public/_headers` 里 `Content-Security-Policy` 的 `script-src` 部分（保留 `'self'` 与 `'unsafe-eval'`），并同步文件顶部「内联脚本 hash 对应关系」那几行注释。

规则与要点：
1. 只哈希**可执行内联脚本**：排除带 `src=` 的外链标签、`application/ld+json` 数据块与空内容；
2. 哈希对象是标签内的**原始文本**（含缩进/换行，按 UTF-8）；
3. **校验在 `npm test`**：`tests/headers-csp.test.mjs` 会把「页面实际 hash 集合」与「CSP 白名单集合」**双向比对，缺失或多余都 fail**（它只校验、不自动改写 `_headers`）；
4. 推荐流程：改 HTML → 跑上面的重算命令 → 更新 `_headers` → `npm test`；
5. 其它 CSP 放宽项都是有意为之（`style-src 'unsafe-inline'` 因为 `index.html` 的 `style=` 属性与 `admin.html` 内联 `<style>`；`'unsafe-eval'` 因为 `common.js` 的 `loadModule()` 用 `new Function`；`worker-src blob:` 因为 fflate/mediabunny 建 Blob Worker；`connect-src` 放行本机 aria2 RPC）。理由与移除条件都写在 `public/_headers` 的顶部注释里。

## 四、MV3 浏览器插件（侧载自用 PoC）

- 代码目录：`extension/`，详细安装说明见 [`../extension/README.md`](../extension/README.md)。
- 能力：从 `studio.sumuxi.cfd` 网页接收下载指令，临时为该 URL 添加 DNR `set` Referer 规则并调用 `chrome.downloads.download`（批量支持相对目录命名），下载完成自动清除规则；支持后台代推本机 aria2 RPC。
- 安全合规：**不上架商店**，不读取 Cookie，不调用 `IDMan.exe` 命令行（规避 IDM 官方禁令），不承诺绕过会员/版权/风控。

---

## 五、去水印解析（TV 源）部署与回滚

> 接口契约见 [`API.md`](API.md) 的「去水印解析（TV 源，2027.01.02 新增）」；测试见 `tests/bilibili-tv.test.mjs`。

### 1. 行为与默认值（上线前先确认）

- 前端「去水印解析」是**显式按钮**（番剧隐藏），不会自动改变原有解析/下载路径；`channel` 缺省仍是 `web`。
- 开关 `settings.bilibili.unwatermark` 缺省 `true`（`/api/config` 下发 `services.bilibili.unwatermark`）。它同时控制：前端入口显隐 + `/api/dl` 的 `src=tv` 是否 302 直连（关闭时 302 回 `/api/proxy`，行为等价于走代理）。
- 未做 TV 扫码登录时用内置**游客 access_key**（最高 1080P）；登录后以 KV `bilitv:session` 里的账号 key 为准（高清/4K 需要大会员）。TV 端**不支持番剧**，且**只返回 DASH**（不返回 MP4 单文件）。

### 2. 部署顺序：先 relay 再 Worker

与上面「二、4」同一条流水线：TV 端主机 `api.snm0516.aisee.tv` / `passport.snm0516.aisee.tv` 必须先由新 relay 放行，顺序反了会让去水印解析与 TV 扫码全部 `403 target not allowed`。完整命令见「二、4」。

### 3. relay 侧变更（TV 相关）

- 白名单新增 TV 端主机：`api.snm0516.aisee.tv`（`/x/tv/playurl`）、`passport.snm0516.aisee.tv`（TV 扫码登录）。这两个**不是** `api.bilibili.com` / `passport.bilibili.com`。v6 又把网易云 3 个主机加进同一份 `ALLOWED_HOSTS`（`edgeone/bili-relay/cloud-functions/api/relay.js` 与 `src/lib/api-relay.ts` 的 `RELAY_HOSTS` 必须同步）。
- 头透传新增 4 个：`x-bili-buvid→buvid`、`x-bili-app-key→app-key`、`x-bili-env→env`、`x-bili-content-type→content-type`（Worker 只在调用方给了对应头时才发，缺省不发）。
- 支持 **POST**（仅白名单主机）：Worker 仍以 `GET` 调 relay，用 `x-bili-method: POST` + `x-bili-body`（标准 base64，解码后 ≤64 KiB）表达；签名走 v2：
  `x-bili-sig2 = hex(HMAC-SHA256(secret, ts + "\n" + "POST" + "\n" + target + "\n" + sha256Hex(bodyBytes)))`。老 GET/v1（`x-bili-sig`）逐字节不变。
- v6 安全加固（审计 M3）：`visit()` **每跳**重新 `allowedTarget`，**跨主机时剥离 `cookie` / `authorization` / `x-bili-*`**（避免把账号 Cookie 送给跳转目标），跳数上限 5。
- `fail()` 分类：relay 自身失败里**只有 `502 upstream fetch failed` 不带 `x-bili-relay: edgeone`**（Worker 据此回退直连一次）；`400/401/403/405/413/503` 仍带该头，Worker 视作 relay 的答复、不回退。
- 细节与示例见 [`../edgeone/bili-relay/README.md`](../edgeone/bili-relay/README.md)。

### 4. Worker 端环境变量 / secret

TV 端凭据全部有内置默认值（appkey/appsec 是公开常量），**正常情况下无需配置**；只有需要换 key 或用固定账号 key 时才设置。用 `npx wrangler secret put <NAME>` 写入（不要写进仓库、不要写进 `wrangler.jsonc` 的 vars）：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `BILI_TV_APPKEY` | 否 | TV 端 appkey，缺省内置 `4409…`（公开常量）。改了它必须同时改 `BILI_TV_APPSEC` |
| `BILI_TV_APPSEC` | 否 | TV 端签名密钥 appsec，缺省内置（公开常量） |
| `BILI_TV_ACCESS_KEY` | 否 | TV 端 access_key。**按 secret 处理**（`wrangler secret put BILI_TV_ACCESS_KEY`），只在没有 KV 账号会话时兜底；优先级：KV `bilitv:session`.accessKey → 本变量 → 内置游客 key |
| `BILI_TV_BUVID` | 否 | TV 请求头 `buvid`，缺省内置固定值 |

**relay 地址与密钥不在环境变量里**：v6 起它们只存在后台「API 代理（中转）」的节点配置（KV 设置），`wrangler.jsonc` 已无 `vars`；`BILI_RELAY_URL` / `BILI_RELAY_SECRET` 两个 env 已删除。`PROXY_SECRET` 仍有用途 —— 签名代理链接，以及（节点密钥留空时）relay 密钥派生。

### 5. 上线验证清单

```bash
# 1) 配置是否下发（应为 true）
curl -s https://<站点>/api/config | grep -o '"unwatermark":[a-z]*'

# 2) 去水印解析（公开接口，游客 key 即可）——应返回 channel=tv / durl:[] / userAgent
curl -s 'https://<站点>/api/bilibili/playinfo?kind=video&channel=tv&aid=<aid>&cid=<cid>&qn=80' \
  | head -c 400

# 3) 三种 400（应分别是「去水印解析暂不支持番剧」「缺少 aid」「去水印解析只返回 DASH」）
curl -s 'https://<站点>/api/bilibili/playinfo?kind=bangumi&ep_id=1&cid=1&channel=tv&aid=1'
curl -s 'https://<站点>/api/bilibili/playinfo?kind=video&bvid=BV1xx411c7mD&cid=1&channel=tv'
curl -s 'https://<站点>/api/bilibili/playinfo?kind=video&bvid=BV1xx411c7mD&cid=1&channel=tv&aid=1&format=mp4'

# 4) Web 缺省回归（不应出现 channel / userAgent 字段）
curl -s 'https://<站点>/api/bilibili/playinfo?bvid=BV1xx411c7mD&cid=<cid>&qn=80' | grep -c '"channel"'

# 5) 走的哪个节点（v6 新增）
curl -s -D - -o /dev/null 'https://<站点>/api/bilibili/playinfo?kind=video&channel=tv&aid=<aid>&cid=<cid>&qn=80' | grep -i '^x-api-node'
```

管理后台：`/admin` → 账号 → 「扫码添加」默认弹 **TV 二维码**（一次扫码同时拿 TV `access_key` 与网页 Cookie，即「双登」）；面板会显示 TV 会话摘要（`GET /api/admin/bilibili-tv/status`，**绝不回显 access_key**）。需要老流程时切到 Web 二维码。

### 6. 回滚方式（首选开关，不用回滚代码）

1. **只关去水印解析**：管理后台「设置」把 `bilibili.unwatermark` 关掉（或 `POST /api/admin/settings` body `{"bilibili":{"unwatermark":false}}`）。效果：前端隐藏「去水印解析」入口；`/api/dl` 的 `src=tv` 一律 302 回 `/api/proxy` + 原 query（等价于走代理）；`/api/config` 下发 `unwatermark:false`。**Web 解析/下载链路不受影响。**
2. **清掉 TV 账号会话**：KV 删除 `bilitv:session` 即可退回游客 access_key（`clearBiliTvSession`）；扫码会话 `qr:bilitv:<auth_code>` 有 300s TTL，会自然过期。
3. **回滚代码**：先回滚 Worker（`npx wrangler rollback` 或部署上一个版本），确认无 TV 流量后再回滚 relay。顺序反了会让旧 Worker 打到新 relay —— 老 GET/v1 路径不受影响，属于可接受状态，但仍建议按「先 Worker 后 relay」回滚。
4. **紧急止血**：不要删 relay 的 `BILI_RELAY_SECRET`（relay 会 503，Worker 不当 infra 处理，B 站全挂）；优先用第 1 条的开关或后台 API 代理的节点/路由开关。

### 7. 已知限制与排查

- TV 端**不认 Cookie**：带 Cookie 调 `/x/tv/playurl` 仍是 `is_login=false`、只有 80/64/32 三档；高清要走账号 `access_key`（TV 扫码登录）而不是网页 Cookie。
- TV 直链常是 `http://`（IP 节点 + 8000/4480 端口），这类链接**不能**经 `/api/proxy`（白名单 + 端口限制），只能走 `/api/dl` 302 或用下载工具直连；`/api/dl` 对 TV 目标额外做公网 IPv4 校验（拒绝私网/环回/CGNAT/链路本地/组播与 IPv6 字面量）。
- 浏览器内播放/合并对 TV 直链不适用（http 混合内容 + 无 CORS），去水印解析在工具模式（aria2）下交付：清单**省略 Referer**、`User-Agent` 用 BiliTV UA、**不改写镜像域名**（host 与签名绑定）。
- **v6：TV 与 Web 共用同一条 `settings.api.routing.bilibili` 节点链**（家宽回退节点已删除）。遇到 `-10403` 直接返回 `bilibili_region`，不会再去试别的通道；要换出口只能在后台给 bilibili 路由加 relay 节点。
- 排查顺序：`/api/config` 看 `unwatermark` → 看响应头 `x-api-node` → 看 `/api/admin/bilibili-tv/status` 是否已登录 → 看 relay 是否返回 `403 target not allowed`（说明 relay 还是旧版，见「二、4」部署顺序）→ 看 `/api/dl` 的 403 错误码（`bad_port` / `bad_path` / `host_not_allowed` / `bad_signature`）。
