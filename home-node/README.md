# BetterStudio 家中独立 B 站解析节点（home-node）

家中宽带出口独立解析 B 站接口，用于解决海外 Worker / EdgeOne 遇到的番剧与版权地域限制（如 `-10403 抱歉您所在地区不可观看`），与主站 Cookie 池**完全隔离**。

## 安全与隔离设计

- 家中服务只监听本机回环 `127.0.0.1:8788`（可用 `HOME_BIND_HOST` 改），通过 Cloudflare Tunnel 暴露。
- 双层鉴权：Cloudflare Access Service Token（推荐）+ 应用层 HMAC-SHA256 签名（时间戳 ±90s、随机 nonce 防重放、请求体 SHA256 摘要）。
- **Cookie 隔离**：家中只读本地 `home-cookie.txt`（家中小号 Cookie）或使用纯游客 buvid；代码显式丢弃 Worker 传来的任何外部 Cookie 字段，主站海外主账号 SESSDATA 永远不会发给家中。
- 家中直连 `api.bilibili.com`，不走 `BILI_RELAY_URL`、不走 Worker 代理。

## 一、家中部署步骤

### 1. 构建核心代码

在仓库根目录（需已 `npm install` 含 esbuild）执行：

```bash
node home-node/build.mjs
```

会生成 `home-node/dist/bili-core.mjs`（由 `src/services/bilibili.ts` 打包而来）。

把整个 `home-node/` 目录（含 `dist/bili-core.mjs`，**不需要 node_modules**）复制到家中 Linux 机器的 `/opt/betterstudio-home/`（家中需 Node.js 20 或以上版本）。

### 2. 扫码登录家中小号 Cookie（可选，不解游客画质/大会员限制可不登）

在家中的 `home-node` 目录执行：

```bash
node login.mjs
```

- 终端会提示 `login-qr.svg` 文件路径与登录链接，用手机 B 站 App 扫码并在手机上确认。
- 成功后自动把 Cookie 写入 `home-cookie.txt`，权限设为 `0600`。
- 也可以手动把 Cookie 字符串（含 `SESSDATA=...`）写入 `home-cookie.txt` 并 `chmod 600 home-cookie.txt`。
- **强烈建议用家中小号，不要放主站大号。**

### 3. 生成本地 HMAC 密钥并配置 systemd 自启动

```bash
openssl rand -hex 32   # 记下这串 64 位十六进制密钥
sudo mkdir -p /etc/betterstudio-home
sudo tee /etc/betterstudio-home/env >/dev/null <<'EOF'
HOME_HMAC_SECRET=粘贴上面生成的64位hex
HOME_BIND_HOST=127.0.0.1
HOME_PORT=8788
HOME_COOKIE_FILE=/opt/betterstudio-home/home-cookie.txt
# HOME_GUEST_ONLY=false
# HOME_MAX_CONCURRENCY=4
# HOME_RATE_PER_MIN=40
EOF
sudo chmod 600 /etc/betterstudio-home/env

sudo cp deploy/betterstudio-home.service /etc/systemd/system/
# 按实际部署用户与目录编辑 /etc/systemd/system/betterstudio-home.service 里的 User / WorkingDirectory / ExecStart
sudo systemctl daemon-reload
sudo systemctl enable --now betterstudio-home
curl http://127.0.0.1:8788/internal/health
```

### 4. 网络代理注意事项（重要）

家中服务直连 `api.bilibili.com` 必须走**家宽大陆 IP**。如果家中机器开了 Clash / mihomo / sing-box 等**全局 TUN 模式**代理，请把以下域名加入 `DIRECT` 规则，否则请求会绕回海外出口，`-10403` 依然会出现：

```
DOMAIN-SUFFIX,bilibili.com,DIRECT
DOMAIN-SUFFIX,bilivideo.com,DIRECT
DOMAIN-SUFFIX,b23.tv,DIRECT
```

## 二、配置 Cloudflare Tunnel 与 Access

### 5. 创建 Tunnel 并映射 Public Hostname

1. 打开 Cloudflare 控制台 → **Zero Trust** → **Networks** → **Tunnels** → **Create a tunnel** → 选 **Cloudflared**，命名如 `betterstudio-home`。
2. 复制 Tunnel Token，在家中执行 `sudo cloudflared service install <TUNNEL_TOKEN>`（安装 cloudflared 官方包见 `deploy/README-cloudflared.md`）。
3. 在该 Tunnel 的 **Public Hostname** 页添加：
   - Subdomain: `bili-home-tunnel`
   - Domain: 你的域名（如 `example.com`）
   - Service Type: `HTTP`，URL: `127.0.0.1:8788`（即 `http://127.0.0.1:8788`）。
   - 完整对外地址即 `https://bili-home-tunnel.example.com`（注意：家中服务本身不是 Worker，不需要 `.workers.dev`）。

### 6. 给 Tunnel 域名加 Cloudflare Access Service Auth（推荐）

1. Zero Trust → **Access** → **Applications** → **Add an application** → **Self-hosted**。
2. Application domain 填 `bili-home-tunnel.example.com`。
3. 添加 Policy：Action 选 **Service Auth**，添加一个 **Service Token**（名字如 `betterstudio-worker`）。
4. 记下该 Service Token 的 **Client ID** 和 **Client Secret**（注意：一旦开启 Access，所有访问者必须带 `CF-Access-Client-Id` / `CF-Access-Client-Secret` 请求头，Worker 端会自动附带）。
   - 如果暂时不想配 Access 也可以跑通，因为还有 HMAC 签名兜底，但强烈建议两层都开。

## 三、配置主站 Worker

在 `BetterStudio/` 目录执行：

```bash
# 家中自定义 Tunnel 地址（vars 或 secret 均可，推荐 vars 或明文 env 便于查看）
npx wrangler secret put HOME_TUNNEL_URL        # 输入 https://bili-home-tunnel.example.com
npx wrangler secret put HOME_TUNNEL_SECRET     # 输入家中 HOME_HMAC_SECRET（完全相同的 64 位 hex）
npx wrangler secret put HOME_ACCESS_CLIENT_ID  # 输入 Access Service Token Client ID
npx wrangler secret put HOME_ACCESS_CLIENT_SECRET # 输入 Access Service Token Client Secret
# 可选：紧急强制关闭家中回退
# npx wrangler secret put HOME_NODE_ENABLED   # 设为 'false' 立即停用（无需改代码）
```

然后重新部署主站 Worker（`npx wrangler deploy`）。注意：仓库 `wrangler.jsonc` 默认【未开启】Cron 定时探测（避免无隧道时空跑 Worker）。未开启 Cron 时主站会在需要回退时按需检查节点健康状态并写入 KV `home:health`；若你以后配置了隧道并希望每分钟主动探活，可手动在 `wrangler.jsonc` 加回 `"triggers": { "crons": ["*/1 * * * *"] }` 再部署（Worker 的 `scheduled` 处理函数已内置）。

## 四、验证两端连通

家中本机先确认健康检查：

```bash
curl -s http://127.0.0.1:8788/internal/health
```

再从任意终端模拟 Worker 签名请求（把变量换成实际值）验证 Tunnel 公网链路：

```bash
BASE="https://bili-home-tunnel.example.com"
SECRET="你的64位hex"
TS=$(date +%s%3N)
NONCE=$(openssl rand -hex 16)
BODY='{"params":{"ep_id":511938,"cid":728686374,"kind":"bangumi","qn":80,"format":"dash"},"cookieMode":"guest"}'
BODY_SHA=$(printf '%s' "$BODY" | openssl dgst -sha256 -hex | awk '{print $2}')
SIG=$(printf '%s\n%s\n%s\n%s\n%s' "$TS" "$NONCE" "POST" "/internal/v1/playinfo" "$BODY_SHA" | openssl dgst -sha256 -hmac "$SECRET" -hex | awk '{print $2}')
curl -s -X POST "$BASE/internal/v1/playinfo" \
  -H "content-type: application/json" \
  -H "x-home-ts: $TS" -H "x-home-nonce: $NONCE" -H "x-home-sig: $SIG" \
  -H "CF-Access-Client-Id: 你的AccessClientId" -H "CF-Access-Client-Secret: 你的AccessSecret" \
  -d "$BODY"
```

返回 `{"ok":true,"data":{...,"resolvedBy":"home"}}` 即代表 Tunnel + Access + HMAC + 家中解析全链路打通。

## 五、Cookie 模式说明

Worker 回退时只发送 `cookieMode` 标识，家中按下表选择 Cookie：

| cookieMode | 家中行为 | 响应头 x-home-cookie-mode |
| --- | --- | --- |
| `vip` | 读本地 `HOME_COOKIE_FILE` 的小号 Cookie；若文件不存在/无 SESSDATA 自动回退纯游客 | `vip` 或 `guest_fallback` |
| `auto` | 同上（有本地小号就用小号，无则游客） | `auto` 或 `guest_fallback` |
| `guest` | 强制纯游客（家中本地 buvid3/buvid4，不带 SESSDATA） | `guest` |

## 六、运维辅助接口

- `POST /internal/account/status`（或 GET，均需 HMAC 签名）：返回家中当前是否有本地 Cookie、`isLogin`、`vipStatus`、`vipLabel`、脱敏用户名 `unameMasked`，绝不返回完整 Cookie。
- `POST /internal/v1/qr/create`、`POST /internal/v1/qr/poll`：远端生成二维码轮询（注意：二维码会话保存在家中内存 KV 桩里，重启即失效；扫出的 Cookie 由运维手动写入本地文件，服务端不会自动落盘）。

## 七、测试

在仓库根目录执行：

```bash
node --test home-node/test/*.test.mjs
```
