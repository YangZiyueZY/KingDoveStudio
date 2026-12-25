// Cloudflare Worker 绑定与密钥。
export interface Env {
  ASSETS: Fetcher;
  KV: KVNamespace;
  STATS: DurableObjectNamespace;
  ADMIN_PASSWORD?: string;
  SESSION_SECRET?: string;
  PROXY_SECRET?: string;
  /** EdgeOne Bilibili 中转（可选）：URL 如 https://bili-relay.example.com；secret 缺省从 PROXY_SECRET 派生。 */
  BILI_RELAY_URL?: string;
  BILI_RELAY_SECRET?: string;
  /** 可选：B 站下载代理 Worker 的专用共享密钥；未设置时沿用 PROXY_SECRET / SESSION_SECRET / ADMIN_PASSWORD。 */
  BILI_PROXY_SECRET?: string;
}
