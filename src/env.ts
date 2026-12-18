// Cloudflare Worker 绑定与密钥。
export interface Env {
  ASSETS: Fetcher;
  KV: KVNamespace;
  STATS: DurableObjectNamespace;
  ADMIN_PASSWORD?: string;
  SESSION_SECRET?: string;
  PROXY_SECRET?: string;
}
