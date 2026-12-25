// Cloudflare Worker 绑定与密钥。
export interface Env {
  /** 与主项目共享的代理签名 / API 认证密钥（必填）。 */
  PROXY_SECRET?: string;
  /** 可选：B 站下载代理专用共享密钥（优先于 PROXY_SECRET；主项目需设置相同的 BILI_PROXY_SECRET）。 */
  BILI_PROXY_SECRET?: string;
  /** 可选：主项目用量回传接口完整地址，例如 https://betterstudio.example.workers.dev/api/internal/bili-proxy/stat。 */
  STATS_URL?: string;
}
