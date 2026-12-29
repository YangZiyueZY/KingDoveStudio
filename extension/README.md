# KingDove Studio 下载助手（MV3 侧载实验插件）

> 定位：个人下载辅助 PoC（用户已确认二期侧载自用，不上架商店）。
> 能力边界：辅助有权限内容的下载（临时补 Referer、原生批量落盘、推送本机 aria2），**不绕过大会员、付费、地域版权或风控限制**。

## 功能
- 只接受 `https://studio.sumuxi.cfd/*`（及本地调试 `localhost`）网页通过 `chrome.runtime.sendMessage(extensionId, ...)` 发来的外部消息。
- `ping`：检测插件是否安装与可用。
- `download`：单文件原生下载。自动为该条 URL 创建一条临时 DNR `modifyHeaders` 规则（`set` Referer 与桌面 UA），通过 `chrome.downloads.download` 保存；下载完成或中断后立即删除规则。
- `batchDownload`：批量原生下载（单次最多 50 个），文件名支持相对目录（如 `专辑名/01-歌名.mp3`，自动过滤 `..` 和绝对路径）。
- `pushAria2`：扩展后台向本机 `http://127.0.0.1:6800/jsonrpc` 发送 JSON-RPC（强制要求 rpc-secret，拒绝非本机回环 RPC 地址），绕过网页的 Mixed Content / PNA / CORS 障碍。

## 为什么这样做
1. Chrome 的 `chrome.downloads.download` `headers` 参数禁止传 `Referer`，所以用 DNR `operation: "set"` 改 Referer（`append` 不支持 Referer）。
2. DNR 匹配条件**不限制 `initiatorDomains`**：扩展后台发起的下载 initiator 是扩展自身，限定 `initiatorDomains: ["bilibili.com"]` 会漏匹配。
3. `urlFilter` 使用目标 URL，规则随下载生命周期创建/销毁，不污染日常浏览器访问 B 站的行为。
4. 避开 IDM 官方禁令：本插件**不调用 `IDMan.exe` 命令行**。若用户安装了 IDM 官方集成扩展，IDM 是否接管原生下载由 IDM 自己决定。

## 侧载安装（Chrome / Edge）
1. 打开 `chrome://extensions`，右上角开启「开发者模式」。
2. 点「加载已解压的扩展程序」，选择本目录（`BetterStudio/extension`）。
3. 复制扩展卡片上的 ID，在 `studio.sumuxi.cfd` 页面控制台执行：
   `chrome.runtime.sendMessage("你的扩展ID", { type: "ping" }, console.log)`
4. 如需 `pushAria2`：本地启动 `aria2c --enable-rpc --rpc-listen-all=false --rpc-secret=你的密钥`，并在扩展详情 → Service Worker 控制台执行 `chrome.storage.local.set({ kdRpcSecret: "你的密钥" })`（也可由消息参数传入）。

## 已知边界
- 侧载每次启动浏览器会提示「是否禁用开发者模式扩展」，无自动更新。
- DNR 改头不能解决 IP 绑定不符、URL `deadline` 过期或解析接口风控（412 / -352）。

