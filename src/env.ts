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
  /** 家中解析节点 Tunnel 自定义域（如 https://bili-home-tunnel.example.com，不能用 .workers.dev）。 */
  HOME_TUNNEL_URL?: string;
  /** 与家中服务 HOME_HMAC_SECRET 对应的应用层 HMAC 密钥（必填才启用家中回退）。 */
  HOME_TUNNEL_SECRET?: string;
  /** Cloudflare Access Service Token Client ID（家中 Tunnel 开了 Access Service Auth 时配置）。 */
  HOME_ACCESS_CLIENT_ID?: string;
  /** Cloudflare Access Service Token Client Secret。 */
  HOME_ACCESS_CLIENT_SECRET?: string;
  /** 家中回退开关：'false' 强制关闭；未设置或 'true' 时由 settings.bilibili.homeNode.enabled 决定。 */
  HOME_NODE_ENABLED?: string;
  /** 可选：B 站 TV 端（ott）接口的 appkey；公开常量，缺省用内置默认值，一般无需设置。 */
  BILI_TV_APPKEY?: string;
  /** 可选：B 站 TV 端接口签名密钥 appsec；公开常量，缺省用内置默认值（改了 appkey 才需要一起改）。 */
  BILI_TV_APPSEC?: string;
  /** 可选：TV 端账号/游客 access_key；缺省用内置游客 key。扫码登录后以 KV `bilitv:session` 里的账号 key 为准。 */
  BILI_TV_ACCESS_KEY?: string;
  /** 可选：TV 端固定 buvid（请求头 buvid）；缺省用内置默认值。 */
  BILI_TV_BUVID?: string;
}
