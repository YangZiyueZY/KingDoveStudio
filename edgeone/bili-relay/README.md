# EdgeOne Bilibili relay

KingDove Studio 的 B 站 API / 登录 / 弹幕 / 短链中转（EdgeOne Makers Cloud Function，Node.js 20）。

## 当前部署

- 项目名：`betterstudio-bili-relay-overseas`（overseas 区）
- Worker 中转 URL：`https://bilibili-proxy.sumuxi.cfd`（自定义域，HTTPS 已生效）
- 备用预设域名：`https://betterstudio-bili-relay-overseas.edgeone.dev`
- Worker 端通过 `wrangler.jsonc` 的 `vars.BILI_RELAY_URL` 使用自定义域。
- EdgeOne 环境变量 `BILI_RELAY_SECRET` 必须存在，否则中转返回 503。

## Secret 约定

没有单独设置 `BILI_RELAY_SECRET` 时，Worker 和 relay 使用同一个派生值：

```
hex(HMAC-SHA256(PROXY_SECRET, "betterstudio-bili-relay-v1"))
```

- Worker 端由 `src/lib/bili-relay.ts` 自动派生（或使用 Worker 自己的 `BILI_RELAY_SECRET`）。
- EdgeOne 端把同一个派生值写入 `BILI_RELAY_SECRET`（不要提交到仓库）。
- 轮换 `PROXY_SECRET` 后，重新设置 EdgeOne 的 `BILI_RELAY_SECRET` 并重新部署 relay。
- 如果要让 Worker 与 relay 使用完全独立的 secret，可同时在 Worker 和 EdgeOne 设置相同的 `BILI_RELAY_SECRET`。

## 部署

```bash
cd edgeone/bili-relay
edgeone makers deploy --name betterstudio-bili-relay-overseas --area overseas
```

设置环境变量：

```bash
edgeone makers env set BILI_RELAY_SECRET "<derived secret or explicit shared secret>" -e production
# 重新部署让 env 生效
edgeone makers deploy --name betterstudio-bili-relay-overseas --area overseas
```

## 行为

- 只接受带 HMAC 签名的 `GET /api/relay`（`x-bili-target` / `x-bili-ts` / `x-bili-sig`）。
- 只转发白名单主机：`api.bilibili.com`、`passport.bilibili.com`、`comment.bilibili.com`、`b23.tv`、`bili2233.cn`、`www.bilibili.com`。
- 只透传必要的 B 站请求头，不回显 Cookie。
- 返回上游状态、Set-Cookie、响应体和 `x-bili-final-url`（供 b23 短链展开使用）。
- 为规避 EdgeOne 运行时只保留第一个 Set-Cookie 的问题，relay 另外用 `x-bili-set-cookie` 头携带精简后的 `name=value` Cookie 列表（按名称去重、保留最后一个）；Worker 的 `getSetCookies()` 优先读取该头。
- 生产 Worker 使用自定义域 `bilibili-proxy.sumuxi.cfd`；`*.edgeone.dev` 预设域名在非中国大陆网络可直连，可作为备用。若需中国大陆直连，请给项目绑定自定义域名并配置 HTTPS 证书/备案。
