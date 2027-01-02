// Cloudflare Worker 绑定与密钥。
export interface Env {
  ASSETS: Fetcher;
  KV: KVNamespace;
  STATS: DurableObjectNamespace;
  ADMIN_PASSWORD?: string;
  SESSION_SECRET?: string;
  PROXY_SECRET?: string;
  /** 可选：B 站 TV 端（ott）接口的 appkey；公开常量，缺省用内置默认值，一般无需设置。 */
  BILI_TV_APPKEY?: string;
  /** 可选：B 站 TV 端接口签名密钥 appsec；公开常量，缺省用内置默认值（改了 appkey 才需要一起改）。 */
  BILI_TV_APPSEC?: string;
  /** 可选：TV 端账号/游客 access_key；缺省用内置游客 key。扫码登录后以 KV `bilitv:session` 里的账号 key 为准。 */
  BILI_TV_ACCESS_KEY?: string;
  /** 可选：TV 端固定 buvid（请求头 buvid）；缺省用内置默认值。 */
  BILI_TV_BUVID?: string;
}
