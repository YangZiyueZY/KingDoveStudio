# cloudflared 安装与运行说明

1. 安装 Cloudflare 官方 `cloudflared`（Debian/Ubuntu）：
   ```bash
   curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
   echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/cloudflared.list
   sudo apt-get update && sudo apt-get install -y cloudflared
   ```

2. 方式 A（推荐，Cloudflare 后台托管 ingress）：在 Zero Trust → Networks → Tunnels 创建 Cloudflared tunnel，复制 token 后：
   ```bash
   sudo cloudflared service install <TUNNEL_TOKEN>
   ```
   然后在 Zero Trust 控制台为该 tunnel 添加 Public Hostname：`bili-home-tunnel.<你的域名>` → Service `http://127.0.0.1:8788`。

3. 方式 B（本地 config.yml 管理）：参考上级目录 `cloudflared-config.example.yml` 放到 `/etc/cloudflared/config.yml`，再 `sudo cloudflared service install`（无 token 参数）。
