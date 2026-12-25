# Bilibili 下载代理（独立 Worker）

KingDove Studio 的 B 站媒体下载代理，独立部署为 Cloudflare Worker 子项目。
主项目仍负责 B 站解析、搜索、账号与页面；视频 / 音频 / 字幕的代理下载由本 Worker 完成，两者通过 API 连接。

## 调用关系

1. 主项目 `POST /api/bilibili/playinfo`、`GET /api/bilibili/subtitles` 生成下载目标后，由主项目 Worker 调用本 Worker 的 `POST /api/issue`（HMAC 认证），批量签发代理链接。
2. 返回的 `proxyUrl` 形如 `https://<本 Worker 域名>/api/proxy?...`，由浏览器直接请求；本 Worker 校验签名与 B 站 CDN 白名单后流式转发上游（支持 Range）。
3. 可选：本 Worker 每次代理完成（或失败）后，把用量回传给主项目的 `POST /api/internal/bili-proxy/stat`，用于管理后台统计。

主项目管理后台「设置 → B 站下载代理接口」填写本 Worker 地址（如 `https://betterstudio-bili-proxy.<your-subdomain>.workers.dev`）后生效。
未配置、未设置共享密钥或调用失败时，主项目自动回退到自有 `/api/proxy`，不影响旧行为。

## API

所有接口统一返回 `{ ok: true, data }` 或 `{ ok: false, error: { code, message } }`，并允许跨域读取（`Access-Control-Allow-Origin: *`，带签名的链接本身就是凭证）。

### `GET /api/health`

公开健康检查：`{ service, version, time, configured, stats }`。`configured` 表示是否已设置共享密钥，`stats` 表示是否配置了 `STATS_URL`。

### `POST /api/issue`（主项目调用）

请求头：

- `x-bili-proxy-ts`：当前毫秒时间戳，允许 ±5 分钟偏差。
- `x-bili-proxy-sig`：`hex(HMAC-SHA256(secret, ts + "\n" + 原始请求体))`。

请求体：

```json
{ "items": [{ "url": "https://…", "kind": "video|audio|file", "filename": "可选", "download": true, "backups": ["https://…"] }] }
```

- `items` 为 1–50 项；`url` 必须是 https 且属于 B 站 CDN 白名单（见 `src/sign.ts`），否则 `403 host_not_allowed`。
- `backups` 最多取 3 个通过白名单校验的地址，主地址不可用时依次尝试。

响应：`{ items: [{ proxyUrl: "/api/proxy?...", exp: 1760000000 }] }`，`proxyUrl` 为相对路径，有效期 2 小时。

### `GET / HEAD /api/proxy?...`（浏览器调用）

签名参数：`u`（base64url 目标地址）、`exp`（过期时间戳）、`dl`（`1` 下载 / `0` 内联）、`fn`（文件名）、`kind`、`svc=bilibili`、`bk`（base64url 备用地址数组）、`sig`（HMAC-SHA256）。
校验失败或过期返回 `403 bad_signature`；上游失败返回 `502 upstream_error`。支持 Range、返回 `Content-Disposition`、`Content-Range` 等响应头。

## 环境变量

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `PROXY_SECRET` | Secret（必填） | 与主项目共享的签名 / API 认证密钥，填主项目 `PROXY_SECRET` 的值（主项目未设置时用其回退的 `SESSION_SECRET`）。 |
| `BILI_PROXY_SECRET` | Secret（可选） | 专用共享密钥，优先于 `PROXY_SECRET`；主项目需同时设置相同的 `BILI_PROXY_SECRET`。 |
| `STATS_URL` | Var（可选） | 主项目用量回传接口完整地址，如 `https://betterstudio.example.workers.dev/api/internal/bili-proxy/stat`。不填则不回传统计，不影响下载。 |

## 部署

```bash
cd bili-proxy
npm ci
npx wrangler deploy
npx wrangler secret put PROXY_SECRET   # 填与主项目一致的密钥
# 可选：在 wrangler.jsonc 的 vars 中设置 STATS_URL 后重新 deploy
```

部署完成后：

1. 打开主项目管理后台 `/admin` → 设置 → 填写「B 站下载代理接口」为本 Worker 地址并保存。
2. 重新解析一个 B 站视频，返回的 `proxyUrl` 域名应为本 Worker；下载、试听、字幕与打包都走该域名。
3. 若需在主项目用量看板统计这部分下载，给本 Worker 设置 `STATS_URL`（指向主项目）。

仓库中的 GitHub Actions [`deploy-bili-proxy.yml`](../.github/workflows/deploy-bili-proxy.yml) 会在 `bili-proxy/**` 变更推送到 `main` 时部署本 Worker；首次仍需手动设置 Worker Secret。未使用 Actions 时按上面的命令手动部署即可。

## 本地开发

```bash
cp .dev.vars.example .dev.vars   # 修改 PROXY_SECRET 等
npm run dev                      # http://127.0.0.1:8787
npm run typecheck
```

## 安全说明

- 不是开放代理：所有 `/api/proxy` 请求必须带有效 HMAC 签名且目标在 B 站 CDN 域名白名单内，签名 2 小时过期。
- `/api/issue` 与统计回传均需 HMAC 请求签名（共享密钥），并校验时间戳。
- 代理不携带任何账号 Cookie；账号与解析仍只在主项目。
- 签名链接即凭证，请勿公开分享；如密钥泄漏，请同时轮换主项目与本 Worker 的共享密钥。
