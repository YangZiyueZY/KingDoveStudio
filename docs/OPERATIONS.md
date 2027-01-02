# 下载兼容、报错监测与自建备用解析节点 —— 部署与运维手册

> 本文件配合 `home-node/README.md` 与 `extension/README.md` 使用。所有代码均已在本地完成，**默认不会自动改变现有线上行为**：
> - 用户端「下载方式」默认 `auto`（保持原有流式下载）；手动切到「浏览器兼容模式」才会启用原生下载并禁用专辑/ZIP；「下载工具模式」提供 IDM 接管与 aria2 清单导出。
> - B 站 302 直连后台开关 `bili.biliDirect` 默认关闭；B 站媒体下载默认仍走 `/api/proxy`。
> - 备用回退节点只有在配置了 `HOME_TUNNEL_URL` 与 `HOME_TUNNEL_SECRET` 且开启回退后才生效；未配置时主站维持海外 EdgeOne relay + Worker 代理的原有行为。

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

## 二、自建备用解析节点部署（解决“仅限中国大陆”番剧/视频）

### 原理（控制面与数据面分离）
- **控制面**：海外主 Worker 解析失败（大陆地域限制 `-10403` 等或 relay 基础设施故障）时，经 **Cloudflare Tunnel + Cloudflare Access Service Auth + 应用层 HMAC** 请求安徽内网节点所在机器 Node 解析服务（仅几 KB~几十 KB JSON，P50 约 250–450ms）。
- **数据面**：内网节点所在机器返回直链后，若用户显式开启 B 站直连，由用户浏览器直接连 B 站 CDN（或走用户本机下载工具），视频字节**不经过内网节点所在机器宽带、不经过海外 Worker**。若直连失败仍可用签名的 `proxyUrl` 兜底。
- **安全隔离**：内网节点所在机器 Node 服务只监听 `127.0.0.1`，只使用内网节点所在机器本地 `login.mjs` 扫码登录的**独立小号 Cookie**（`HOME_COOKIE_FILE`，权限 `0600`）或本地游客 buvid；Worker 只发送 `cookieMode`（`vip`/`guest`）与解析参数，**绝不把主站 KV 的 SESSDATA 发到内网节点**。遇到 412/`-352` 风控时也只在内网节点所在机器本地小号/游客上试一次并带冷却熔断。

### 快速部署清单
详细图文步骤、命令与验证脚本见 **[`../home-node/README.md`](../home-node/README.md)**。核心环境变量汇总：

Worker 端（在主项目目录 `BetterStudio` 执行，使用 `npx wrangler secret put <NAME>` 添加密钥；`HOME_TUNNEL_URL` 也可写入 `wrangler.jsonc` 的 `vars`）：
- `HOME_TUNNEL_URL`：Tunnel 自定义域地址，例如 `https://bili-home-tunnel.example.com`（不要用 `*.workers.dev`）。
- `HOME_TUNNEL_SECRET`：应用层 HMAC 共享密钥（`openssl rand -hex 32` 生成，Worker 与内网节点所在机器 `.env` 保持一致）。
- `HOME_ACCESS_CLIENT_ID` / `HOME_ACCESS_CLIENT_SECRET`：Cloudflare Access Service Token（推荐配置）。
- `HOME_NODE_ENABLED`（可选）：设为 `"true"` 或保持默认（配置了 URL+Secret 即可用，亦受 `settings.bilibili.homeNode.enabled` 控制）。

内网节点所在机器机器（`BetterStudio/home-node/`，需 Node 20+ 与 `cloudflared`）：
- 构建：`node build.mjs`（用 esbuild 把主项目 `src/services/bilibili.ts` 打包为同源 ESM 模块）。
- 扫码登录内网节点所在机器小号：`node login.mjs`（生成二维码 SVG 本地扫码，Cookie 存为 `0600` 权限文件）。
- 配置环境文件 `/etc/betterstudio-home/env`：`HOME_HMAC_SECRET=...`、`HOME_PORT=8788`、`HOME_BIND_HOST=127.0.0.1`。
- 安装 `cloudflared` 并指向 `http://127.0.0.1:8788`；在 Cloudflare Zero Trust 配置 Access 应用 + Service Auth。
- 安装 systemd 服务（见 `deploy/betterstudio-home.service`）保持 7×24 常驻。

### 重要网络提示
- 若内网节点所在机器电脑开了全局代理（如 Clash TUN 模式），**必须把 `api.bilibili.com`、`bilivideo.com` 等域名设为直连（DIRECT）**，否则解析请求仍会走代理出海 IP，失去自建大陆 IP 的意义！
- 主站域名前目前有一层 AxisNow 边缘加速；新增接口均为 `/api/*`（`run_worker_first` 已包含），上线后请确认 AxisNow 未对 `/api/proxy` 的 `Content-Disposition` 或 `/api/client-error` 的 `204` 响应做异常缓存。

## 三、MV3 浏览器插件（侧载自用 PoC）

- 代码目录：`extension/`，详细安装说明见 [`../extension/README.md`](../extension/README.md)。
- 能力：从 `studio.sumuxi.cfd` 网页接收下载指令，临时为该 URL 添加 DNR `set` Referer 规则并调用 `chrome.downloads.download`（批量支持相对目录命名），下载完成自动清除规则；支持后台代推本机 aria2 RPC。
- 安全合规：**不上架商店**，不读取 Cookie，不调用 `IDMan.exe` 命令行（规避 IDM 官方禁令），不承诺绕过会员/版权/风控。

---

## 四、去水印解析（TV 源）部署与回滚

> 接口契约见 [`API.md`](API.md) 文末「去水印解析（TV 源，2027.01.02 新增）」；测试见 `tests/bilibili-tv.test.mjs`。

### 1. 行为与默认值（上线前先确认）

- 前端「去水印解析」是**显式按钮**（番剧隐藏），不会自动改变原有解析/下载路径；`channel` 缺省仍是 `web`。
- 开关 `settings.bilibili.unwatermark` 缺省 `true`（`/api/config` 下发 `services.bilibili.unwatermark`）。它同时控制：前端入口显隐 + `/api/dl` 的 `src=tv` 是否 302 直连（关闭时 302 回 `/api/proxy`，行为等价于走代理）。
- 未做 TV 扫码登录时用内置**游客 access_key**（最高 1080P）；登录后以 KV `bilitv:session` 里的账号 key 为准（高清/4K 需要大会员）。TV 端**不支持番剧**，且**只返回 DASH**（不返回 MP4 单文件）。

### 2. 部署顺序：**先部署 EdgeOne relay，再部署 Worker**（不要反序）

```bash
# 1) 先发 relay（支持新 host、新头透传、POST + 签名 v2）
cd edgeone/bili-relay
edgeone makers deploy --name betterstudio-bili-relay-overseas --area overseas

# 2) 再发 Worker
cd ../..
npm test && npm run typecheck
npx wrangler deploy
```

**为什么不能反序**：新 Worker 的 TV 请求会打到旧 relay 上，旧 relay 不认识 `api.snm0516.aisee.tv` / `passport.snm0516.aisee.tv`，会直接返回 `403 target not allowed`（带 `x-bili-relay: edgeone`，Worker 不会当 infra 故障去直连重试），结果是**去水印解析与管理后台 TV 扫码全部 502/403 失败**。
反之「先 relay 后 Worker」期间，新 relay 对老的 GET/v1 请求行为逐字节不变，**Web 端零影响**，可以放心先发。

回滚顺序相反：**先回滚 Worker（或先关开关），再回滚 relay**。

### 3. relay 侧变更（本次）

- 白名单新增 TV 端主机：`api.snm0516.aisee.tv`（`/x/tv/playurl`）、`passport.snm0516.aisee.tv`（TV 扫码登录）。注意这两个**不是** `api.bilibili.com` / `passport.bilibili.com`。
- 头透传新增 4 个：`x-bili-buvid→buvid`、`x-bili-app-key→app-key`、`x-bili-env→env`、`x-bili-content-type→content-type`（Worker 只在调用方给了对应头时才发，缺省不发）。
- 支持 **POST**（仅白名单主机）：Worker 仍以 `GET` 调 relay，用 `x-bili-method: POST` + `x-bili-body`（标准 base64，解码后 ≤64 KiB）表达；签名走 v2：
  `x-bili-sig2 = hex(HMAC-SHA256(secret, ts + "\n" + "POST" + "\n" + target + "\n" + sha256Hex(bodyBytes)))`。老 GET/v1（`x-bili-sig`）逐字节不变。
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

已有的 `BILI_RELAY_URL` / `BILI_RELAY_SECRET` / `PROXY_SECRET` 无需改动（未设 `BILI_RELAY_SECRET` 时仍由 `PROXY_SECRET` 派生）。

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
```

管理后台：`/admin` → 账号 → 「扫码添加」默认弹 **TV 二维码**（一次扫码同时拿 TV `access_key` 与网页 Cookie，即「双登」）；面板会显示 TV 会话摘要（`GET /api/admin/bilibili-tv/status`，**绝不回显 access_key**）。需要老流程时切到 Web 二维码。

### 6. 回滚方式（首选开关，不用回滚代码）

1. **只关去水印解析**：管理后台「设置」把 `bilibili.unwatermark` 关掉（或 `POST /api/admin/settings` body `{"bilibili":{"unwatermark":false}}`）。效果：前端隐藏「去水印解析」入口；`/api/dl` 的 `src=tv` 一律 302 回 `/api/proxy` + 原 query（等价于走代理）；`/api/config` 下发 `unwatermark:false`。**Web 解析/下载链路不受影响。**
2. **清掉 TV 账号会话**：KV 删除 `bilitv:session` 即可退回游客 access_key（`clearBiliTvSession`）；扫码会话 `qr:bilitv:<auth_code>` 有 300s TTL，会自然过期。
3. **回滚代码**：先回滚 Worker（`npx wrangler rollback` 或部署上一个版本），确认无 TV 流量后再回滚 relay。顺序反了会让旧 Worker 打到新 relay —— 老 GET/v1 路径不受影响，属于可接受状态，但仍建议按「先 Worker 后 relay」回滚。
4. **紧急止血**：删除 EdgeOne 的 `BILI_RELAY_SECRET` 会让 relay 直接 503，此时 Web 端也会受影响（Worker 对 503 不回退直连），**不要用这一招**；优先用第 1 条的开关。

### 7. 已知限制与排查

- TV 端**不认 Cookie**：带 Cookie 调 `/x/tv/playurl` 仍是 `is_login=false`、只有 80/64/32 三档；高清要走账号 `access_key`（TV 扫码登录）而不是网页 Cookie。
- TV 直链常是 `http://`（IP 节点 + 8000/4480 端口），这类链接**不能**经 `/api/proxy`（白名单 + 端口限制），只能走 `/api/dl` 302 或用下载工具直连；`/api/dl` 对 TV 目标额外做公网 IPv4 校验（拒绝私网/环回/CGNAT/链路本地/组播与 IPv6 字面量）。
- 浏览器内播放/合并对 TV 直链不适用（http 混合内容 + 无 CORS），去水印解析在工具模式（aria2）下交付：清单**省略 Referer**、`User-Agent` 用 BiliTV UA、**不改写镜像域名**（host 与签名绑定）。
- TV 通道**不走家中回退节点**（家中 relay 不认识 TV 端接口）；遇到 `-10403` 会直接返回 `bilibili_region`。
- 排查顺序：`/api/config` 看 `unwatermark` → 看 `/api/admin/bilibili-tv/status` 是否已登录 → 看 relay 是否返回 `403 target not allowed`（说明 relay 还是旧版，见第 2 节部署顺序）→ 看 `/api/dl` 的 403 错误码（`bad_port` / `bad_path` / `host_not_allowed` / `bad_signature`）。
