# BetterStudio 端到端验证与故障注入最终报告（e2e-verifier）

任务：tree-8a24643f4881dd02 / ops-docs
报告目录：/home/kingdove/KingDoveStudio/.tmp/verify-e2e/
铁律遵守：未修改 BetterStudio 任何现有业务源码、HTML、package.json、tools/* 或 *.legacy.js（仅按任务要求执行 home-node/build.mjs 生成已被 .gitignore 忽略的 home-node/dist/bili-core.mjs）。测试产物全部位于本目录，结束时已关闭所有测试服务与浏览器（8795-8798、18795-18796、18795 home-node、19222 CDP 端口全部释放，无孤儿进程）。

## 总体结果：4 组验证全部通过（修复前发现 1 个 P0 + 3 个脱敏/时间戳缺陷，lead 已全部修复并复测通过）

---

## 验证 1：B 站番剧 ep511938「家中独立解析服务」真实公网链路 —— PASS
复现命令：`cd /home/kingdove/KingDoveStudio/.tmp/verify-e2e && node verify1-home.mjs`
原始 JSON：verify1-home.json

- 启动真实 home-node/server.mjs 监听 127.0.0.1:18795，HOME_COOKIE_FILE 指向不存在文件、HOME_GUEST_ONLY=true（游客模式）。
- /internal/health 返回 200 ok:true，activeCookieMode='guest'。
- 负向 HMAC 测试：错误签名直连 POST /internal/v1/playinfo 返回 **401**；经 Worker callHomePlayinfo 配错 secret 返回 401 并包装为 `upstream_unavailable`（未把鉴权失败误判为上游业务成功）。
- Worker 侧真实链路：esbuild 临时打包 `src/lib/home-resolver.ts` + 内存 KV mock，配置 HOME_TUNNEL_URL=http://127.0.0.1:18795 + 随机 HOME_TUNNEL_SECRET。
  - callHomePlayinfo({ params: { kind:'bangumi', ep_id:511938, cid:728686374, qn:80, format:'mp4' } }) 成功：
  - resolvedBy = **'home'**，HTTP 200，format='mp4'，durl 数量 = **1**。
  - 直链域名：`upos-sz-estghw.bilivideo.com`，path 前 30 字符：`/upgcxcode/74/63/728686374/728`（完整签名 query 已脱敏未输出）。
  - size = **29,268,125** 字节，length = **360,520** ms。
  - 耗时：首轮 544ms，末轮 991ms。
  - 说明：游客（无 SESSDATA）下 B 站 PGC 返回的 qn 被上游限制为 32（480P，payload 里 qn 字段在归一化后显示为 quality/qualityLabel，本地直连实测 qn=32、qualityLabel='480P 清晰'），这是 B 站对非登录番剧的常规清晰度策略，链路本身 code=0 有 durl，不受海外 -10403 地域限制。

---

## 验证 2：本地主服务 API 端到端集成测试 —— PASS（6/6 断言组全通过）
复现命令：`cd /home/kingdove/KingDoveStudio/.tmp/verify-e2e && node verify2-api.mjs`
原始 JSON：verify2-api.json

### 运行器说明
- `npx wrangler dev --port 8796 --local` 在本机 aarch64 无法启动 workerd：TCMalloc `MmapAligned() failed ... size=1073741824` → `CHECK in AllocSlow: FATAL ERROR: Out of memory trying to allocate internal tcmalloc data`（与 tools/local-runner.mjs 头部注释描述一致）。
- `tools/local-runner.mjs` 自带的 `makeStats()` 是内存桩（不含 SQL、不执行 DO 的反馈限流器），且 `ADMIN_PASSWORD` 只读 `.dev.vars` 不读 process.env。因此：
  - 主验证使用 esbuild 打包同一份 `src/index.ts`，STATS 挂载**真实的 `src/durable/stats.ts` Stats DO 类跑在 Node 24 `node:sqlite` 内存数据库上**（同一 DO SQLite 迁移与 SQL 语句），ASSETS 映射 public/，ADMIN_PASSWORD 通过环境注入 `E2eLocalTest!9527`（不写入仓库文件）。
  - 另单独冒烟跑了 `tools/local-runner.mjs`（端口 8798），可正常启动与处理请求。

### a) client-error ViewTransition 噪声与脱敏 —— PASS
- ViewTransition 噪声：POST /api/client-error 返回 **204**，响应头 `x-telemetry-accepted: 0`、`x-telemetry-dropped: 1`；管理端 GET /api/admin/client-errors 无论是否带 hideNoise=1 均**不含** ViewTransition 噪声，且 /api/admin/alerts 中 `noise.viewTransitionFiltered` 计数增加。
- 下载失败 v2 事件：stage='write-sink'、biz_code='QuotaExceededError'，message 含 `https://cdn.example.com/a.mp3?sig=secret&u=base64` → 返回 **204**，`x-telemetry-accepted: 1`。
- GET /api/admin/client-errors 查到该条：
  - message 存为：`写入文件失败 QuotaExceededError: https://cdn.example.com/a.mp3`（无 query、无 secret）。
  - stack、source 中的 URL query 同样被剥离。
  - 额外注入 `context.fallback.reason` 带 `?sig=secret&u=base64` 测试：lead 修复后存为 `https://cdn.example.com/b.mp4`，**secret 与完整 query 零泄漏**（全字段序列化匹配 secret / u=base64 / sig= 均为 false）。

### b) /api/feedback 提交、限流与管理端流转 —— PASS
- 第 1 条带 trace 数组提交：HTTP 200，返回 `{ ok: true, data: { feedbackCode: "FB-XXXXXX", feedback_code: "FB-XXXXXX", id: "1" } }`（两种命名都兼容）。
- 紧接着快速连发 6 次同来源（cf-connecting-ip 相同）：第 2~5 次 200，**第 6 次与第 7 次（总第 6/7 次请求）返回 HTTP 429**，error.code='rate_limited'（DO 限流策略为 5 次/小时滑动窗口）。
- 管理端 GET /api/admin/feedback 能查到该反馈（列表字段为驼峰 feedbackCode/trace）；POST /api/admin/feedback 更新 status='triaged' 返回 200；公开查询 /api/feedback/status?code=FB-... 返回 status='triaged'。
- 反馈 note 中的 `https://example.com/track?sig=noteSecret` 被二次脱敏为 `https://example.com/track`；trace 中 url 存为 `https://cdn.example.com/a.mp3`。

### c) alerts 与 diag —— PASS
- GET /api/admin/alerts → 200，data.alerts 为数组（4 条规则），含 noise 统计与 activeAlerts。
- GET /api/diag/ping → **204**（不报错）；GET /api/diag/edge → **200**（返回 colo/country/serverTime/version，不泄露 IP）。

### d) 未配置 HOME_TUNNEL_URL 的 /api/bilibili/playinfo —— PASS
- 本地安徽家宽直连（ep_id=511938, cid=728686374, qn=80, format=mp4）：HTTP **200**，durlCount=1，游客清晰度 qn=32（480P 清晰）。
- 模拟海外 EdgeOne relay 返回 code=-10403「抱歉您所在地区不可观看！」（本地 mock relay 带 x-bili-relay: edgeone 头）：返回 HTTP **502**，
  - body: `{ ok:false, error:{ code:"bilibili_region", message:"抱歉您所在地区不可观看！" } }`
  - 响应头：`x-biz-code: -10403`、`x-error-kind: region`（不再笼统只有 bilibili_error，结构化正确）。

---

## 验证 3：Chromium headless + Node 原生 WebSocket CDP 前端冒烟 —— PASS（5/5 全通过）
复现命令：`cd /home/kingdove/KingDoveStudio/.tmp/verify-e2e && node verify3-ui.mjs`
原始 JSON：verify3-ui.json
截图：
- 设置页：/home/kingdove/KingDoveStudio/.tmp/verify-e2e/screenshot-settings.png
- 管理端报错列表：/home/kingdove/KingDoveStudio/.tmp/verify-e2e/screenshot-admin-errors.png

- 首页 `window.__BS_BOOTED__ === true`，`#view-settings` 存在；`Runtime.exceptionThrown` = **0**、Console error = **0**（无 ?.、模块加载或 ReferenceError/TypeError 导致的脚本异常）。
- `typeof window.BSReport.sendEvent === 'function'` 为 true；调用 `window.BSReport.error(new Error('E2E test download failure https://a.com/b?sig=xyz'))` 后，CDP Network.getRequestPostData 抓到的 /api/client-error 上报体中 message 与 stack 均变为 `https://a.com/b`，**不含 sig=xyz**（第二条 sendEvent 带的 sig=browserSecret&u=xyz 同样被剥离）。
- 设置页含「浏览器兼容模式」「下载工具模式」单选控件及「开启兼容模式后无法专辑下载」相关提示文本。点击切到 native 后 `localStorage['betterstudio.download.mode']==='native'`；兼容模式下网易云批量按钮（data-ne-bulk=zip/download）disabled=true 且 title 为「浏览器兼容模式下无法专辑下载，请切回默认模式」；点击横幅「切回默认模式」后恢复 auto、存储为 'auto'、有选中曲目时按钮恢复可点。
- 管理端登录与截图：
  - 注：Chromium 默认 UA 含 `HeadlessChrome`，被服务端 isBotUserAgent 正常反爬拦截（POST /api/client-error 返回 204 但 accepted:0 dropped:0，这也是一开始后台空列表的原因，非代码缺陷）。改用 `Emulation.setUserAgentOverride` 模拟普通 Chrome UA 后：
  - 页面真实上报 ViewTransition 噪声 1 条 + 下载失败 v2（operationId=e2e-browser-ui-001）1 条：截图右上角显示「已过滤 ViewTransition 噪声 1 条」，列表仅显示 1 条干净的下载错误（URL 已脱敏为 https://cdn.example.com/e2e.mp3），`first_ts` 为正常当前毫秒时间戳（1798485653803，不再被截断为 99999）。
  - /admin 与首页运行期均无 JS 异常。

---

## 验证期间发现并已由 lead 修复的 Bug（均已复测通过）
1. 【P0】src/durable/stats.ts client_errors INSERT 37 列只写了 36 个 '?'：导致所有非噪声错误入库抛 `36 values for 37 columns` 并被 submitClientErrors catch 静默吞掉，返回 204 假成功（mock 测试忽略了多余参数故未拦截）。lead 已补齐并新增真实 SQLite 测试 tests/do-sqlite-e2e.test.mjs。
2. 【脱敏】src/lib/client-error.ts cleanClientErrorContext 的 fallback.reason 未走 sanitizeTextSecrets：恶意/异常 reason URL query 会原样入库。已修复，实测通过。
3. 【字段截断】public/assets/js/boot.js 用上限 99999 的 toInt 处理 first_ts 导致恒为 99999。lead 已改为毫秒级判断并重新 build:client，Chromium 实测 first_ts=1798485653803 正常。
4. 【脱敏加固】Stats DO 的 feedback note 增加 sanitizeTextSecrets 二次脱敏，实测 note 中 URL query 已去除。

## 其他非缺陷说明 / 环境观察
- `tools/local-runner.mjs` 的内存桩未实现反馈 5 次限流（连发不返回 429），且 ADMIN_PASSWORD 只读 .dev.vars；文档或本地预览说明里可注明本地预览与真实 DO 行为存在差异。
- 游客模式调用 B 站番剧 playurl 清晰度被 B 站限制在 qn=32（480P），要拿到 qn=80 需家中本地配置有效大会员 SESSDATA（HOME_COOKIE_FILE），本次按要求使用游客模式测试，链路本身验证通过。
