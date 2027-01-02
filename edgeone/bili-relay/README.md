# EdgeOne Bilibili relay

KingDove Studio 的 B 站 API / 登录 / 弹幕 / 短链中转（EdgeOne Makers Cloud Function，Node.js 20）。
除 Web 端 GET 之外，也支持白名单主机的 POST（B 站 TV 端扫码登录 / TV playurl 用）。

## 当前部署

- 项目名：`betterstudio-bili-relay-overseas`（overseas 区）
- Worker 中转 URL：`https://bilibili-proxy.sumuxi.cfd`（自定义域，HTTPS 已生效）
- 备用预设域名：`https://betterstudio-bili-relay-overseas.edgeone.dev`
- Worker 端通过 `wrangler.jsonc` 的 `vars.BILI_RELAY_URL` 使用自定义域。
- EdgeOne 环境变量 `BILI_RELAY_SECRET` 必须存在，否则中转返回 503。

> **部署目录注意**：线上这个项目当初是从仓库外的 `KingDoveStudio/EdgeOneBiliRelay/` 部署的（那里有 `.edgeone/project.json`：
> `Name=betterstudio-bili-relay-overseas`、`ProjectId=makers-hwta8jhydwqd`，以及 `.env` 里的 `BILI_RELAY_SECRET`）。
> 本目录是仓库内的源码镜像，两份 `cloud-functions/api/relay.js` 必须保持一致。
> 改完代码后请把本目录的 `relay.js` 同步过去，再从那个目录执行 `edgeone makers deploy --name betterstudio-bili-relay-overseas --area overseas`（不要在别处新建项目）。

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

**部署顺序：先 relay，后 Worker。** Worker 端（`src/lib/bili-relay.ts`）与 relay 的签名/头契约必须匹配：
先发新 relay（支持新 host、新头透传、POST + 签名 v2），再发 Worker；反序会让新 Worker 的
TV 请求打到旧 relay 上（旧 relay 不认识 `api.snm0516.aisee.tv` / `passport.snm0516.aisee.tv`，
会直接 403 `target not allowed`）。旧 relay 对老的 GET/v1 请求行为不变，所以「先 relay 后 Worker」
期间 Web 端零影响。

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

- relay 自身只接受 `GET /api/relay`；上游方法由头 `x-bili-method` 指定（缺省 `GET`）。
- 只转发白名单主机（`https` only）：
  `api.bilibili.com`、`passport.bilibili.com`、`comment.bilibili.com`、`b23.tv`、`bili2233.cn`、`www.bilibili.com`，
  以及 TV 端的 `api.snm0516.aisee.tv`、`passport.snm0516.aisee.tv`（POST 同样只允许这些主机）。
- 只透传必要的 B 站请求头，不回显 Cookie。请求头映射：

  | 入站头 | 出站头 |
  |---|---|
  | `x-bili-cookie` | `cookie` |
  | `x-bili-ua` | `user-agent`（缺省补桌面 Chrome UA） |
  | `x-bili-referer` | `referer` |
  | `x-bili-origin` | `origin` |
  | `x-bili-accept` | `accept` |
  | `x-bili-accept-language` | `accept-language` |
  | `x-bili-buvid` | `buvid` |
  | `x-bili-app-key` | `app-key` |
  | `x-bili-env` | `env` |
  | `x-bili-content-type` | `content-type` |

  后 4 个（TV 设备指纹 / 表单头）由 Worker 从调用方 `init.headers` 的 `buvid` / `app-key` /
  `env` / `content-type` 取值透传，调用方没给就不发。
- 返回上游状态、Set-Cookie、响应体和 `x-bili-final-url`（供 b23 短链展开使用）。
- 为规避 EdgeOne 运行时只保留第一个 Set-Cookie 的问题，relay 另外用 `x-bili-set-cookie` 头携带精简后的 `name=value` Cookie 列表（按名称去重、保留最后一个）；Worker 的 `getSetCookies()` 优先读取该头。
- **`x-bili-relay: edgeone` 语义**：成功响应带该头。relay 自己的失败响应分两类：
  - **客户端 / 策略类错误带该头**：`400 bad body`、`401 expired` / `bad signature`、`403 target not allowed`、
    `405 method not allowed`、`413 body too large`、`503 relay not configured`。Worker 的 `isRelayInfraFailure()`
    见到它就认定「这是 relay 的答复」而不是上游 B 站响应，于是**不**把它当 infra 故障去直连重试。
  - **上游基础设施类错误不带该头**：只有 `502 upstream fetch failed`（relay 自己连不上 B 站）。
    此时 Worker 判为 infra → 回退直连一次（relay 到 B 站不通时直连兜底有价值）。
  - 换句话说：relay 返回的 502 是唯一会触发 Worker 直连回退的 relay 失败响应；400/401/403/405/413/503 都不会。
- 生产 Worker 使用自定义域 `bilibili-proxy.sumuxi.cfd`；`*.edgeone.dev` 预设域名在非中国大陆网络可直连，可作为备用。若需中国大陆直连，请给项目绑定自定义域名并配置 HTTPS 证书/备案。

## POST 与签名 v2

老的 GET 路径（签名 v1）逐字不变：`x-bili-target` + `x-bili-ts` + `x-bili-sig`。

POST 走签名 v2，Worker 仍以 `GET` 调 relay，用头表达上游方法：

| 头 | 说明 |
|---|---|
| `x-bili-method` | `POST`（缺省/省略 = GET，走 v1） |
| `x-bili-body` | 表单体的 **标准 base64**（解码后上限 64 KiB） |
| `x-bili-sig2` | 签名 v2（hex） |
| `x-bili-ts` | 仍是毫秒时间戳，5 分钟时间窗 |

签名 v2：

```
x-bili-sig2 = hex(HMAC-SHA256(secret,
    ts + "\n" + "POST" + "\n" + target + "\n" + sha256Hex(bodyBytes)))
```

其中 `secret` 与 v1 相同（`BILI_RELAY_SECRET` 或派生的那个值），`target` 是完整目标 URL，
`bodyBytes` 是 base64 解码后的原始字节、`sha256Hex` 为其 sha256 小写 hex。
relay 端对 POST 只校验 `x-bili-sig2`（不要求 `x-bili-sig`；Worker 会同时带上，无害）。

- POST 只在白名单主机上放行，且**不跟随 3xx 跳转**（直接把跳转响应回给 Worker），避免把表单体转发到未知主机；
  GET 仍按原逻辑最多跟随 5 跳。
- POST 会给上游补 `content-length`；没给 `content-type` 时默认 `application/x-www-form-urlencoded; charset=utf-8`。
- Worker 侧入口：`biliFetch(env, url, init, timeoutMs, { method: 'POST', body })`（`src/lib/bili-relay.ts`）。
  未配置 relay 或主机不在白名单时，退化为直连上游的原生 POST。
