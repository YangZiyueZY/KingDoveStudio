# KingDove Studio 接口契约（团队协作基准）

> 适用版本：v2.0.0（更新于 2027-01-02）

KingDove Studio 是部署在 Cloudflare Workers 上的单 Worker 项目：静态前端（Workers Assets） + JSON API + KV 账号库 + 一个 SQLite Durable Object 做用量统计。没有服务器本地文件，所有「下载」要么走浏览器直链，要么走 Worker 流式转发（`/api/proxy`）；网易云下载另有 302 直连入口（`/api/dl`）优先、失败回退 `/api/proxy`；B 站媒体下载默认走本站 `/api/proxy`，合集由浏览器打包 ZIP。

## 目录与分工（写作用域）

| 范围 | 文件 |
| --- | --- |
| 负责人（lead） | `src/index.ts` `src/env.ts` `src/types.ts` `src/store.ts` `src/auth.ts` `src/stats.ts` `src/lib/*` `src/routes/proxy.ts` `docs/*` `README.md` `wrangler.jsonc` `package.json` |
| NetEase 后端 | `src/services/netease.ts` `src/routes/netease.ts` |
| Bilibili 后端 | `src/services/bilibili.ts` `src/routes/bilibili.ts` |
| 管理后端 | `src/durable/stats.ts` `src/routes/admin.ts` |
| 主工作台前端 | `public/index.html` `public/assets/app.css` `public/assets/js/*`（不动 `admin*` 与 `vendor/`） |
| 管理后台前端 | `public/admin.html` `public/assets/admin.css` `public/assets/js/admin.js` |

不要改动别人作用域内的文件；发现契约需要变更，先通知 lead。

## 公共约定

- 响应统一信封：成功 `{ ok: true, data: ... }`，失败 `{ ok: false, error: { code, message } }`。
- 使用 `src/lib/http.ts` 的 `ok(data)` / `fail(message, status, code)` / `readJson<T>(request)` / `HttpError` / `int` / `str` / `sanitizeFilename`。路由抛出的错误由 `src/index.ts` 统一转成失败信封。
- `readJson` 有 **64KB** 请求体上限（先看 `content-length`，再按实际读取字节截断；超限抛 `HttpError(413, 'payload_too_large')`，超 `content-length` 预检时不读请求体）。只要前 2KB 做诊断采样时用 `readTextPrefix(request)`（超限不抛错、自动取消余流）；`readTextLimited(request, maxBytes)` 是严格版。
- 路由模块导出：
  ```ts
  export async function handleNeteaseRoutes(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response | null>
  ```
  `handleBilibiliRoutes`、`handleAdminRoutes` 同理。不匹配自己的前缀就返回 `null`；匹配但方法不对返回 `fail('请求方法不允许', 405, 'method_not_allowed')`。
- 出站请求统一使用 `src/lib/upstream.ts` 的 `fetchUpstream(url, init, timeoutMs)`、`UA_PC`、`readJsonResponse`、`getSetCookies`、`applySetCookies`。
- 密钥从 `env` 读取，绝不硬编码、绝不写入日志或返回给浏览器。
- 存储分工：所有状态读写统一经 `src/lib/cache-store.ts` 进 SQLite Durable Object（实例名 `cache`：`/cache/get`、`/cache/set`、`/cache/delete`、`/counter/incr`，表 `cache_kv`，`exp = 0` 表示永不过期）—— 短缓存（`cache:ne:*` / `cache:bili:*` / `cache:relay:fail:*`）与限流计数（`rl:*`）用 `cacheGetJson` / `cacheSetJson` / `counterIncr`；设置（`settings`）、账号（`accounts:<svc>`）、Cookie（`account:<svc>:<id>`）、默认账号（`default:<svc>`）、管理员登录失败锁定、扫码会话 / TV 会话用 `storeGetText` / `storeSetText` / `storeDelete`（写入后再镜像一份到 KV 作备份）。没有 DO 绑定（本地 / 测试）或 DO 调用失败才回退 KV。原因：KV 免费额度只有 1000 次写/天，而限流是「每请求写一次」、每张封面经 `/api/img` 也写一次，会直接打满额度导致接口报错；迁移后 KV 只作备份，其额度用尽不再影响后台保存。运维自检：`GET /api/diag/cache` 会跑一遍写入 / 读取 / 自增 / 删除并回报可用性。
- 每个公开 API 处理完成后调用 `recordStat(env, ctx, { service, action, ok, ms, bytes?, detail? })`（`src/stats.ts`）。`service` 取 `'netease'` / `'bilibili'`；失败也算一次，`ok:false`。`ms` 用 `Date.now() - started`。
- 下载/流代理由 `src/routes/proxy.ts` 统计（`action: 'download' | 'stream'`）；网易云 302 直连由 `src/routes/dl.ts` 在发出 302 时记 `action: 'redirect'`、`bytes: 0`（仅 GET 成功时），业务路由不用重复记 bytes。
- 公开业务路由始终使用「默认启用账号」的 Cookie：`const cookie = await getDefaultCookie(env, 'netease')`（`src/store.ts`）。没有账号也要返回清晰错误（例如 `fail('尚未配置网易云账号，请到管理后台添加', 503, 'no_account')`），游客可用的接口（B 站搜索/解析/低清）无 Cookie 也能继续。
- 编解码用 `src/lib/crypto.ts`：`md5Hex`、`aesEcbEncrypt`、`toHex`、`hmacSha256Hex`、`base64UrlEncode/Decode`。
- 代理链接（下载）必须用 `signProxyUrl`（`src/lib/sign.ts`）。不要把未签名的上游 URL 暴露成下载入口。下载直连入口 `/api/dl` 复用同一签名 query，由 `directUrlFromProxyUrl(proxyUrl)` 从签名代理链接派生（`/api/proxy?` → `/api/dl?`），不额外暴露未签名 URL。
- 类型可用 `src/types.ts` 的 `NeteaseLevel`、`NETEASE_LEVELS`、`BILI_QUALITY_LABELS`、`BILI_QUALITY_SHORT`。

## NetEase 后端（`src/services/netease.ts` + `src/routes/netease.ts`）

参考实现：`../WangYiMusic/music_api.py`、`../WangYiMusic/qr_login_web.py`、`../WangYiMusic/account_store.py`。
关键点：
- 请求 `https://interface3.music.163.com/eapi/...` 的 `params` 用 AES-ECB（key `e82ckenh8dichen8`，PKCS#7，hex 输出）。加密原文：`urlPath.replace('/eapi/', '/api/') + '-36cd479b6b5-' + JSON.stringify(payload) + '-36cd479b6b5-' + md5hex('nobody' + apiPath + 'use' + JSON.stringify(payload) + 'md5forencrypt')`。
- eapi 请求头：`User-Agent`（`UA_PC`）、`Referer: https://music.163.com/`、`Origin: https://music.163.com`、`Cookie`（账号 Cookie 合并设备字段，见下）、`Content-Type: application/x-www-form-urlencoded`，body `params=<hex>`。**请求指纹：彻底去掉第三方库特征 `deviceId=pyncm!`**，设备指纹改为模块级随机固定值（同一 isolate 内不变）：`os=pc`、`appver=8.9.70`、`osver=10.0.19045`、`deviceId`（16 位 hex）、`NMTID`（32 位 hex）、`_ntes_nuid`（32 位 hex）、`_ntes_nnid=nuid,毫秒时间戳`、`WNMCID`（16 位 hex）、`WEVNSM=1.0.0`、`channel=netease`；账号自带 Cookie 的值优先（覆盖默认值）；`eapiHeader()` 的 `os/appver/osver/deviceId` 必须与 Cookie 三处完全一致（`requestId` 仍是 `2` 开头的 8 位数字串）。
- 公开接口（可直接普通 POST 表单）：搜索 `https://music.163.com/api/cloudsearch/pc`（`s,type,limit`；`type=1` 单曲、`10` 专辑、`1000` 歌单，一次请求只搜一类，返回对应分类的 `result.songs` / `result.albums` / `result.playlists`）；歌单 `https://music.163.com/api//playlist/detail`（`id`）；歌曲详情 `https://interface3.music.163.com/api/v3/song/detail`（`c=[{"id":ID,"v":0}]`）；专辑 `https://music.163.com/api/v1/album/{id}`；歌词 `https://interface3.music.163.com/api/song/lyric`（`id,cp=false,tv=0,lv=0,rv=0,kv=0,yv=0,ytv=0,yrv=0`）；账号资料 `https://music.163.com/api/nuser/account/get`（带 Cookie）。
- 歌曲详情/搜索的歌曲对象：`{ id:number, name:string, artists:string /* 'A/B' */, album:string, picUrl:string, duration:number /* 毫秒 */ }`。封面直接取 `al.picUrl` / `album.picUrl`，没有再走加密图片 ID。
- 歌单需要先用 `trackIds` 拿全部 id，再按 100 个一批调用歌曲详情。歌单返回 `{ id,name,cover,creator,trackCount,description,tracks }`；专辑返回 `{ id,name,cover,artist,publishTime,description,songs }`。`trackCount` 用接口给的数，tracks 数量可能少于它（无版权），以实际返回为准。
- 搜索结果对象：单曲即上面的 `NeteaseSong`；专辑 `NeteaseAlbumSummary` 为 `{ id,name,cover,artist,songCount,publishTime,company }`（`cover` 取 `picUrl`，没有则用 `picId_str` / `pic` 加密拼接；`artist` 兼容 `artist[]`（对象或字符串）、`artist` 字符串、`artist.name` 与 `artists[]`，多歌手以 `/` 拼接；`songCount` 取上游 `size`；`publishTime` 为毫秒时间戳；`company` 为发行公司）；歌单 `NeteasePlaylistSummary` 为 `{ id,name,cover,creator,trackCount,playCount }`（`cover` 取 `coverImgUrl`，`creator` 取 `creator.nickname`，`playCount` 为播放数）。三类搜索都会丢弃 `id <= 0` 的条目并按 `limit` 截断，`cover` 统一升级为 `https://`。
- 音质列表：`standard, exhigh, lossless, hires, jyeffect, sky, jymaster, dolby`。`dolby` 时 eapi payload `encodeType:'mp4'`，其它 `'flac'`；payload 另有 `ids:[id]`、`level`、`header: JSON.stringify({os:'pc',appver:'8.9.70',osver:'10.0.19045',deviceId:'<16 位 hex>',requestId:'2xxxxxxx'})`（：`appver/osver/deviceId` 与 Cookie 相同，不再是 `''`/`pyncm!`）；`sky` 加 `immerseType:'c51'`。歌曲播放地址接口：`https://interface3.music.163.com/eapi/song/enhance/player/url/v1`。
- 网易云返回的 code 可能是 200 但 `data[].url` 为 null（无版权/无会员）：返回 `url:''`，不要编造。`code` 字段是 HTTP 层；业务失败用 `code` 或 message。

### 服务导出（管理后台也会调用，名字固定）
```ts
export interface NeteaseSong { id:number; name:string; artists:string; album:string; picUrl:string; duration:number; }
export type NeteaseSearchType = 'all'|'song'|'album'|'playlist';
export interface NeteaseAlbumSummary { id:number; name:string; cover:string; artist:string; songCount:number; publishTime:number; company:string; }
export interface NeteasePlaylistSummary { id:number; name:string; cover:string; creator:string; trackCount:number; playCount:number; }
export async function searchNeteaseSongs(env: Env, cookie: string, keywords: string, limit: number): Promise<NeteaseSong[]>;
export async function searchNeteaseAlbums(env: Env, cookie: string, keywords: string, limit: number): Promise<NeteaseAlbumSummary[]>;
export async function searchNeteasePlaylists(env: Env, cookie: string, keywords: string, limit: number): Promise<NeteasePlaylistSummary[]>;
export async function getNeteaseSong(env: Env, cookie: string, id: number): Promise<NeteaseSong>;
export async function getNeteasePlaylist(env: Env, cookie: string, id: number): Promise<{ id:number; name:string; cover:string; creator:string; trackCount:number; description:string; tracks:NeteaseSong[] }>;
export async function getNeteaseAlbum(env: Env, cookie: string, id: number): Promise<{ id:number; name:string; cover:string; artist:string; publishTime:number; description:string; songs:NeteaseSong[] }>;
export async function getNeteaseUrls(env: Env, cookie: string, ids: number[], level: string): Promise<{ id:number; url:string; size:number; br:number; type:string; level:string; md5?:string }[]>;
export async function getNeteaseLyric(env: Env, cookie: string, id: number): Promise<{ lrc:string; tlyric:string }>;
export async function getNeteaseProfile(env: Env, cookie: string): Promise<{ uid?:number|string; name?:string; vipType?:number; vipLabel?:string }>;
export async function verifyNeteaseCookie(env: Env, cookie: string): Promise<{ ok:boolean; message:string; level?:string; bitrate?:number; size?:number; fileType?:string }>;
export async function createNeteaseQr(env: Env): Promise<{ key:string; url:string }>; // url = https://music.163.com/login?codekey=<key>
export async function pollNeteaseQr(env: Env, key: string): Promise<{ state:'waiting'|'scanned'|'success'|'expired'|'error'; message:string; cookie?:string }>;
export function parseNeteaseSource(source: string, kind?: 'song'|'playlist'|'album'): { kind:'song'|'playlist'|'album'; id:number };
```

- 搜索：`NeteaseSearchType` 是公开接口的字符串类型，`all` 由路由层并发调用 `searchNeteaseSongs` / `searchNeteaseAlbums` / `searchNeteasePlaylists` 实现；三个服务函数各自只发一次 cloudsearch 请求（上游数字 `type` 分别为 1 / 10 / 1000），返回 `result.songs` / `result.albums` / `result.playlists` 归一化后的数组。服务层对 `limit` 兜底：非正/非法按 10，上限 100（路由侧另有严格校验，见下）。
- `verifyNeteaseCookie` 用测试曲目 `1330348068`、`lossless` 请求播放地址：拿到 url 则 `ok:true, message:'Cookie 可用，已成功解析无损音质'`；否则 `ok:false` 并说明（不要用周杰伦曲目做验证）。
- `getNeteaseProfile`：请求 `/api/nuser/account/get`，取 `profile.nickname`、`profile.userId`、`account.vipType`；`vipType===11` → `黑胶VIP`，`0` → `非会员`，其它 → `会员(vipType=N)`。网络失败返回 `{}`，不抛错。
- `createNeteaseQr` 走 eapi `https://interface3.music.163.com/eapi/login/qrcode/unikey`（payload `{type:1,header}`）；`pollNeteaseQr` 走 `https://interface3.music.163.com/eapi/login/qrcode/client/login`（payload `{key,type:1,header}`）；`code 801` waiting、`802` scanned、`803` success 并从该响应头 `Set-Cookie` 取 `MUSIC_U`，拼出 `MUSIC_U=<value>;os=pc;appver=8.9.70;` 作为 `cookie` 返回。`800`/其它 → expired/error。
- 二维码 unikey 约 200 秒有效；`pollNeteaseQr` 不需要服务端保存会话。
- `parseNeteaseSource`：从输入（纯数字 ID、`music.163.com/song?id=`、`/#/playlist/`、`album?id=`、`163cn.tv` 短链）提取；短链要 fetch 跟随跳转到最终地址再解析。`kind` 明确传入时以它为准（纯数字默认 song）。无法识别抛 `HttpError('无法识别的网易云链接或 ID', 400, 'bad_source')`。

### 路由
| 方法 | 路径 | 请求 | 成功 `data` |
| --- | --- | --- | --- |
| POST | `/api/netease/search` | `{ keywords:string, type?:'all'|'song'|'album'|'playlist', limit?:number }`（type 缺省 song；limit 须为 1–100 的整数，默认 10，按分类计数；type=all 时同时搜索三类） | `{ type, songs: NeteaseSong[], albums: NeteaseAlbumSummary[], playlists: NeteasePlaylistSummary[] }`（`type` 为实际生效类型；未选分类为空数组） |
| POST | `/api/netease/parse` | `{ source:string, kind?:'song'|'playlist'|'album' }` | `{ kind, song?, playlist?, album? }` |
| POST | `/api/netease/url` | `{ id:number, level?:string, filename?:string }` | `{ id, level, url, proxyUrl, playUrl, directUrl, size, br, type, md5?, qualityLabel }`；无 url 时 404 `no_url` |
| POST | `/api/netease/urls` | `{ ids:number[], level?:string }`（最多 500 个） | `{ level, items: [{id,url,proxyUrl,directUrl,size,br,type,level,error?}] }`；单曲无源不整体失败 |
| POST | `/api/netease/lyrics` | `{ ids:number[] }`（最多 200） | `{ items: [{id,lrc,tlyric,error?}] }` |
| GET | `/api/netease/lyric?id=` | — | `{ lrc, tlyric }` |

- `level` 缺省用 `getSettings(env).netease.defaultLevel`；校验在 `NETEASE_LEVELS` 中，非法则 400。
- 搜索：`keywords` 必填（取前 100 字）；`type` 缺省或空串按 `song`，非法值 400 `bad_request`「type 只支持 all / song / album / playlist」；`limit` 必须是 1–100 的整数（越界/非整数 400 `bad_request`，不会夹取），缺省 10。`type=all` 时并发搜索三类，每类最多 `limit` 条；详见文末「网易云搜索类型」。
- `filename` 仅用于签名的 `Content-Disposition`；扩展名按返回 `type`（如 `mp3`/`flac`/`m4a`）追加。`proxyUrl` 用 `signProxyUrl(env, { url, service:'netease', kind:'audio', filename: safeName, download:true })`。
- 路由要确保 `url` 是 `https://` 才签代理；否则 proxyUrl 给空字符串。
- `directUrl`：仅当 `getSettings(env).netease.direct === true` 且上游音频 URL 的 host 通过 `isAllowedDirectHost(host, 'netease')`（仅 `music.126.net` 及其子域）时，由 `directUrlFromProxyUrl(proxyUrl)` 把 `/api/proxy?` 换成 `/api/dl?` 得到；否则为空字符串。`url` / `proxyUrl` / `playUrl` 字段语义不变；`playUrl` 仍指向 `/api/proxy`（试听不走直连）。

### 下载直连入口 `/api/dl`（GET / HEAD）

`/api/dl` 是网易云下载的 302 直连入口，与 `/api/proxy` 共用同一份签名 query（签名载荷不含 path，`/api/proxy?` 与 `/api/dl?` 通用）：

1. 仅允许 `GET` / `HEAD`，其它方法 405 `method_not_allowed`。
2. 用 `verifyProxyUrl(env, url)` 验签；失败 403 `bad_signature`（签名规则与 2 小时 TTL 与 `/api/proxy` 完全相同）。
3. 仅允许 `service === 'netease'` 且 `download === true`：B 站 403 `not_supported`；`dl=0` 403 `not_download`。
4. 目标 URL 额外校验（均 403）：解码后长度 ≤ 8192、`https:`、无 userinfo、端口为空或 443、无 CR/LF 等控制字符、host 通过 `isAllowedDirectHost(host, 'netease')`（仅 `music.126.net` 及子域；`163.com`、`b23.tv` 等代理白名单域名不放行）。
5. 读 `getSettings(env)`：
   - `netease.direct !== true`：302 到 `/api/proxy` + 原始 `url.search`（query 原样），不记 `redirect` 统计。
   - `netease.direct === true`：302 到签名里的原始 `target.url`（不重建 query，保留 `+` / `=` / `%`）。
   两种情况都带安全头 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`Content-Length: 0`。
6. 仅 `GET` 且已发出 302 时 `recordStat(env, ctx, { service:'netease', action:'redirect', ok:true, ms, bytes:0, detail:'<kind>:<hostname>' })`（经 `ctx.waitUntil`，不阻塞响应）；`HEAD` 不记。验签/校验失败返回 `{ ok:false, error }` JSON，不记统计。
7. 不返回 CORS 头、不读写 Cookie、不打印 token。

`/api/proxy` 与 `/api/img` 的行为不变；直连只影响网易云下载（单文件下载与 ZIP 打包的音频条目），试听/播放与 B 站仍走 `/api/proxy`。
`/api/proxy` 与 `/api/img` 的行为不变；直连只影响网易云下载（单文件下载与 ZIP 打包的音频条目），试听/播放与 B 站媒体下载仍走本站 `/api/proxy`。

## Bilibili 后端（`src/services/bilibili.ts` + `src/routes/bilibili.ts`）

参考实现：`../BiliBiliDown/bili_api.py`、`../BiliBiliDown/qr_login.py`、`../BiliBiliDown/account_store.py`。完整移植其中的归一化字段与链接规则（BV/av/b23.tv 短链/ep/ss/合集 `collectiondetail?sid=&mid`/收藏夹 `favlist?fid=`）。

关键点：
- WBI 签名：`https://api.bilibili.com/x/web-interface/nav` 取 `data.wbi_img.img_url/sub_url` 文件名（在 module 内按 30 分钟缓存）；`mixin = (img+sub)` 按 `MIXIN_KEY_TAB` 重排取前 32 位；参与签名的参数加 `wts`，过滤值中的 `! ' ( ) *`，按 key 排序后用 `encodeURIComponent` 拼 `k=v&...`，`w_rid = md5(query + mixin)`。**不要用 `URLSearchParams` 做签名串**（空格编码不同）；发给接口的 query 也用同一编码。TS 实现可自己写 `encodeRfc3986` 或 `encodeURIComponent`（B 站 JS 用 `encodeURIComponent`）。
- 所有请求带 `User-Agent: UA_PC`、`Referer: https://www.bilibili.com/`、`Origin: https://www.bilibili.com`；账号 Cookie 拼到 `Cookie` 头。游客也可用（除非接口需要登录）。
- buvid：若 cookie 里没有 `buvid3`，可调用 `https://api.bilibili.com/x/frontend/finger/spi` 拿 `data.b_3/data.b_4` 加入本次客户端的 Cookie；不要在响应里返回它们。可简单起见每次需要时获取或模块缓存 10 分钟。
- 请求失败重试 2 次（间隔 500ms/1000ms）；HTTP 412 返回可读错误 `请求被 B 站风控拦截，请稍后重试`。`code !== 0` 抛出 `HttpError(message, 502, 'bilibili_error')`（保留 `-403` 特殊分支：playurl 收到 -403 时改用无 wbi 的 `https://api.bilibili.com/x/player/playurl`）。

### 服务导出（管理后台也会调用，名字固定）
```ts
export async function biliResolve(env: Env, cookie: string, source: string): Promise<any>; // 归一化详情，含 kind: 'video'|'bangumi'|'season'|'fav'
export async function biliPlayinfo(env: Env, cookie: string, params: { bvid?:string; cid?:number; qn?:number; kind?:string; ep_id?:number; format?:'dash'|'mp4'; title?:string }): Promise<any>;
export async function biliSearch(env: Env, cookie: string, params: { keyword:string; type?:string; page?:number; order?:string; duration?:string }): Promise<any>;
export async function biliCollection(env: Env, cookie: string, query: Record<string,string|number|undefined>): Promise<any>;
export async function biliSubtitles(env: Env, cookie: string, params: { aid:number; cid:number; bvid?:string }): Promise<any>;
export async function biliDanmaku(env: Env, cid: number): Promise<string>;
export async function biliNav(env: Env, cookie: string): Promise<{ ok:boolean; isLogin:boolean; message?:string; name?:string; mid?:number|string; face?:string; vipStatus?:number; vipLabel?:string; level?:number }>;
export async function createBiliQr(env: Env): Promise<{ key:string; url:string; qrSvg:string }>;
export async function pollBiliQr(env: Env, key: string): Promise<{ state:'waiting'|'scanned'|'success'|'expired'|'error'; message:string; cookie?:string; profile?:{mid?:number|string; name?:string; vipStatus?:number; vipLabel?:string; level?:number} }>;
```

- 归一化字段与 `BiliBiliDown/bili_api.py` 保持一致（`video_detail/bangumi_detail/season_archives/series_archives/fav_items/fav_folders/space_videos/search/playinfo` 的返回结构）。
- `biliPlayinfo`：`format==='mp4'` 时 `fnval=1`，否则 `fnval=4048`。返回 `{ qn, qualityLabel, qualities:[{qn,label,short,available,vip}], dash:{video,audio,dolby,flac}, durl:[{order,url,backupUrls,length,size}], loggedIn, format }`；stream 字段：`{id,baseUrl,backupUrls,bandwidth,codecs,width,height,frameRate,mimeType}`。`qualityLabel` 用 `BILI_QUALITY_LABELS`，`short` 用 `BILI_QUALITY_SHORT`。番剧用 PGC playurl。
- `bangumiDetail`（`ss`/`ep` 链接）：顶层 `result.episodes` 非空时保持原有映射；为空（活动 / 未开播番剧，如 `ss318350`）时合并 `result.section[].episodes` 中 `ep_id`、`cid` 均有效的 PGC 剧集并按 `ep_id` 去重，每个剧集带 `section` 分栏标题；`ep_id` 定位同时覆盖合并后的剧集。UGC 分栏（`ep_id=0`、只有 `aid`/BV 链接）不并入。
- `biliCollection` 支持的 `kind`：`season`（`season_id,mid,page,page_size`）、`series`（`series_id,mid`）、`fav`（`media_id,page`）、`fav_folders`（`mid?`，缺省从 cookie 对应账号或 nav 取 mid）、`space`（`mid,page,keyword?`）、`bangumi`（`season_id` 或 `ep_id`）。返回结构与参考实现一致（season: `{kind:'season',title,cover,description,total,page,page_size,items}`；fav: `{kind:'fav',title,total,page,items}`；fav_folders: `{folders:[...]}`；space: `{kind:'space',title,total,page,items}`；bangumi: `bangumi_detail` 结构）。
- 多个出站请求尽量并行（`Promise.all`），注意 Worker 单次调用子请求上限（免费版 50）。歌单/合集分页不要递归无限循环。
- `biliDanmaku` 请求 `https://comment.bilibili.com/{cid}.xml`（带 Referer），若返回非 XML 尝试 `DecompressionStream('deflate')` 或直接按文本返回。
- 扫码登录：`createBiliQr` 调 `https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header`，把**该响应头里的 Set-Cookie** 和创建时间存 KV：key `qr:bili:<key>`，TTL 300s；`url` 用 `renderQrSvg(url)`（`src/lib/qr.ts`）生成 `qrSvg`。`pollBiliQr` 从 KV 读回 cookie，带 Cookie 调 `.../qrcode/poll?qrcode_key=<key>&source=main-fe-header`；`data.code===0` 时从响应 Set-Cookie 提取全部 Cookie（至少 SESSDATA），再调用 SPI 补 buvid3/4，再 `biliNav` 取资料，返回 `{state:'success', message, cookie:'k=v; ...', profile:{...}}`；`86090` → scanned，`86101` → waiting，`86038` → expired；其他 → error。成功后 KV.delete。

### 路由
| 方法 | 路径 | 参数 | 成功 `data` |
| --- | --- | --- | --- |
| POST | `/api/bilibili/resolve` | body `{ source }` | 归一化详情（`kind` 区分） |
| GET | `/api/bilibili/playinfo` | query `bvid,cid,qn,kind,ep_id,format=dash|mp4,title?,channel=web|tv,aid?` | playinfo 结构 + 每个 stream 的 `proxyUrl` 与 `qualityShort`；durl 每项也有 `proxyUrl`。`channel=tv` 为「去水印解析」（见文末「去水印解析」一节） |
| GET | `/api/bilibili/search` | query `keyword,type=video|bangumi|pgc,page,order?,duration?` | `{page,pages,total,items}` |
| GET | `/api/bilibili/collections` | query `kind=...` 及其参数 | 对应归一化结果 |
| GET | `/api/bilibili/subtitles` | query `aid,cid,bvid?` | `{needLogin,loggedIn,items:[{id,lan,lanDoc,type,aiStatus,url,proxyUrl}]}`；`proxyUrl` 经 `signProxyUrl` 签发（`kind:'file', filename:<lan>.json`），格式与 playinfo 相同 |
| GET | `/api/bilibili/danmaku` | query `cid` | `{ xml:string }` |

- `playinfo` 与 `subtitles` 的 `proxyUrl` 统一经 `signProxyUrl(env, { ...target, service: 'bilibili' })` 生成本站 `/api/proxy?...`；每个目标都会附带 `backups`（最多 3 个）。
- `title` query 只用于文件名，必须 `sanitizeFilename`。`qn` 默认取 `getSettings(env).bilibili.defaultQn`（缺省 80）。
- `channel` 缺省 `web`（老链路逐字不变）；只有显式 `channel=tv` 才走「去水印解析」，见文末「去水印解析（TV 源）」。
- 注意：B 站 `search` 返回的 `type` 映射（`video`→`video`，`bangumi`→`media_bangumi`，`pgc`→`media_ft`）与原项目一致。

## 管理后端（`src/durable/stats.ts` + `src/routes/admin.ts`）

`src/durable/stats.ts` 导出 `export class Stats implements DurableObject`，由 `wrangler.jsonc` 以 `new_sqlite_classes: ['Stats']` 绑定为 `STATS`，入口 `src/index.ts` 已 `export { Stats }`。

### DO 契约
- `POST https://stats/inc` body `{ service:string, action:string, ok:boolean, ms:number, bytes:number, detail:string }` → 写入并 `{ok:true}`。
- `POST https://stats/visit` body `{ visitor:string, event:'open'|'use', ts?:number }` → 写入 `visitor_days` 并返回 `{ok:true, day}`。`visitor` 必须为 16–64 位十六进制（公开路由传入 `sha256Hex(id)` 的 64 位结果）；`event` 仅 `open`/`use`；`ts` 缺省 `Date.now()`（非法返回 400 `bad_ts`，未来时间截断到当前）。同一 `(day, visitor)` 一行：`open` 累加 `visits`，`use` 累加 `uses`；`first_ts` 取最小、`last_ts` 取最大。写入在事务中完成。
- `GET https://stats/snapshot?days=14` → 返回（不要包 `ok`）：
  ```ts
  { days, generatedAt, today: 'YYYY-MM-DD',
    totals: { requests, errors, downloads, bytes, clientRejected, cancelled },
    daily: [{ day:'YYYY-MM-DD', requests, errors, downloads, bytes, netease, bilibili, proxy, clientRejected, cancelled }],
    visitors: { today:'YYYY-MM-DD', dau, dauYesterday, wau, mau, visitsToday, toolDau, toolWau,
                daily: [{ day:'YYYY-MM-DD', visitors, visits, toolUsers }] },
    actions: [{ service, action, count, errors, bytes, clientRejected, cancelled }],
    recent: [{ ts, service, action, ok, outcome, ms, detail }] }
  ```
- `requests` = 所有 inc 的次数；每条 inc 归一化为 `outcome`：`success`（ok=true）、`error`（服务端/上游故障，计入 `errors`）、`client`（HTTP 4xx、`method_not_allowed`、`bad_request` 等请求方拒绝，计入 `clientRejected`，不计入 `errors`）、`cancelled`（如 `stream_cancel` 客户端主动取消流，计入 `cancelled`，不计入 `errors`）。后台“有效成功率” = (requests - clientRejected - cancelled - errors) / (requests - clientRejected - cancelled)。历史 `daily.errors` 保留旧口径不重算，新 `recent.outcome` 对空值会按 `detail` 前缀兼容派生（如旧 `stream_cancel` 显示为“已取消”）。
- `detail` 对失败请求记录「错误码 · 具体原因」（如 `method_not_allowed · 仅支持 POST，实际为 GET`、`netease_error · 获取播放地址失败：网易云返回 HTTP 502`），最多 200 字。上游流中途读取失败（`stream_abort`）仍归为服务端/上游故障计入 `errors`。
- `visitors`（访客活跃，全部为 number）：`today` 为上海日；`dau` = 当天 `visitor_days` 行数（每个 visitor 一行），`dauYesterday` = 昨天行数，`wau` = 最近 7 天（含今天，`today-6..today`）的 `COUNT(DISTINCT visitor)`，`mau` = 最近 30 天（`today-29..today`）的 `COUNT(DISTINCT visitor)`；`visitsToday` = 当天 `SUM(visits)`；`toolDau` = 当天 `uses > 0` 的行数，`toolWau` = 最近 7 天 `uses > 0` 的 `COUNT(DISTINCT visitor)`；`visitors.daily` 覆盖 `[start, today]`，`visitors=COUNT(*)`、`visits=SUM(visits)`、`toolUsers=SUM(CASE WHEN uses>0 THEN 1 ELSE 0 END)`，无数据补 0，按日期升序。`visitor_days` 只保留 90 天（`day < today-89` 的行在读取 snapshot 时清理）；不保存原始访客 ID 与 IP。
- 日期按 `Asia/Shanghai`（UTC+8）切日；`daily` 必须补齐最近 `days` 天的空格子（从 `today-(days-1)` 到 today），按日期升序。`days` 限制 1–90。
- `actions` 按 count 倒序，最多 30 行。`recent` 为最近 50 条，时间倒序。`recent` 表只保留最近 500 行。
- 用 `this.ctx.storage.sql.exec(...)`（SQLite DO）建表（`CREATE TABLE IF NOT EXISTS ...`），`state.blockConcurrencyWhile` 里初始化表。访客表：`visitor_days(day TEXT, visitor TEXT, visits INTEGER DEFAULT 0, uses INTEGER DEFAULT 0, first_ts INTEGER, last_ts INTEGER, PRIMARY KEY(day, visitor))`，并建索引 `visitor_days(visitor)`。

### 路由（`src/routes/admin.ts`，前缀 `/api/admin`）
公共（无需登录）：
- `GET /api/admin/session` → 已登录 `{ authenticated:true, configured:boolean }`（`isAdmin(request, env)`、`adminConfigured(env)`）；**未登录只返回 `{ authenticated:false }`**（审计 L6：不再泄露「是否已配置管理员密码」）。
- `POST /api/admin/login` body `{ password }` → 校验 `verifyAdminPassword`；成功 `Set-Cookie: await createAdminSession(env, isHttps)`（`isHttps = new URL(request.url).protocol === 'https:'`），返回 `ok({authenticated:true})`；失败 delay 400ms 后 401 `bad_password`；未配置 `ADMIN_PASSWORD` 时 503 `admin_not_configured`。**审计 M1：按 IP 哈希做失败滑窗**——KV `login:fail:<sha256(ip)>` 存 `{ count, firstAt }`（TTL 15 分钟）；15 分钟内失败满 **10 次** 后该 IP 的后续登录直接 `429 too_many_attempts` + `Retry-After`（锁定期内不再校验密码，正确密码也拒）；每次失败 `count+1`，登录成功即删除该键清零；窗口过期后旧计数不再拦人。IP 取 `cf-connecting-ip`（缺失时退 `x-forwarded-for` 首跳，再退 `unknown`）的 `sha256Hex`。
- `POST /api/admin/logout` → 清除 Cookie（`clearAdminSession(isHttps)`），返回 `ok({authenticated:false})`。
其余全部要求 `await isAdmin(request, env)`，否则 `fail('未登录管理后台', 401, 'unauthorized')`。

账号（`service` 只允许 `netease`/`bilibili`）：
- `GET /api/admin/accounts` → `{ netease: AccountMeta[], bilibili: AccountMeta[] }`（`listAccounts`，永不返回 Cookie 原文）。
- `POST /api/admin/accounts/netease` body `{ cookie, name? }` → `normalizeCookie` → `getNeteaseProfile` + `verifyNeteaseCookie`；两者都失败则 400；否则 `upsertAccount(env,'netease', cookie, profile, name)` 并 `updateAccountVerify`；返回 `ok(account)`。
- `POST /api/admin/accounts/bilibili` body `{ cookie, name? }` → `biliNav`；`!nav.ok` 则 400 返回原因；否则 `upsertAccount(env,'bilibili', cookie, {mid:nav.mid,name:nav.name,vipStatus:nav.vipStatus,vipLabel:nav.vipLabel,level:nav.level}, name)`；返回 `ok(account)`。
- `POST /api/admin/accounts/:service/:id/default` → `setDefaultAccount`；返回 `ok({id})` 或 404。
- `POST /api/admin/accounts/:service/:id/verify` → 取 `getAccountCookie`；网易云调 `getNeteaseProfile`+`verifyNeteaseCookie`，B 站调 `biliNav`；`updateAccountVerify`；返回 `ok({ ok, message, vipLabel?, level?, name? })`。
- `POST /api/admin/accounts/:service/:id/toggle` body `{ enabled:boolean }` → `setAccountEnabled`；`ok({id,enabled})`。
- `POST /api/admin/accounts/:service/:id/rename` body `{ name }` → `renameAccount`；`ok({id,name})`。
- `DELETE /api/admin/accounts/:service/:id` → `deleteAccount`；`ok({id})` 或 404。

扫码登录：
- `POST /api/admin/qr/:service/create` → 网易云：`createNeteaseQr(env)` + `renderQrSvg(url)`；B 站：`createBiliQr(env)`（已带 `qrSvg`）。返回 `ok({ key, url, qrSvg, expiresIn: 200 })`。B 站支持 `?mode=tv|web`，**缺省 `tv`**（TV 端双登二维码，`expiresIn: 180`，多返回 `mode:'tv'`），见文末「去水印解析（TV 源）」。
- `GET /api/admin/qr/:service/poll?key=`（B 站可加 `&mode=tv|web`，缺省 `tv`）→ 调对应 `pollNeteaseQr` / `pollBiliQr` / `pollBiliTvQr`。成功时（网易云拿到 `cookie`；B 站拿到 `cookie` + `profile`）保存账号：网易云用 `getNeteaseProfile` 拿资料 + `upsertAccount`；B 站直接 `upsertAccount(..., profile)`；随后返回 `ok({ state:'success', message, account })`。未成功返回 `ok({ state, message })`。**绝不返回 cookie**。

用量与设置：
- `GET /api/admin/stats?days=14` → 调 DO `GET https://stats/snapshot?days=N`，返回 `ok(snapshot)`；`snapshot` 现已包含 `visitors`（见上文 DO 契约与文末「访客活跃统计」）。
- `GET /api/admin/settings` → `ok(await getSettings(env))`，包含 `announcement: { title, content, active, updatedAt }` 与 `api: { proxies, routing }`；**各代理节点密钥脱敏：`api.proxies[].secret = ''` 并追加 `secretSet: boolean`**（密钥永不回显，POST 的响应走同一套脱敏）。
- `POST /api/admin/settings` body `{ netease?: { enabled?:boolean, defaultLevel?:string, direct?:boolean }, bilibili?: { enabled?:boolean, defaultQn?:number, biliDirect?:boolean, unwatermark?:boolean }, api?: { proxies?: ApiProxyNode[], routing?: Record<string,string[]> }, announcement?: { title?:string, content?:string, active?:boolean } }` → 校验后 `saveSettings`，返回 `ok(settings)`（**脱敏**：`api.proxies[].secret=''` + `secretSet`）。
  - `netease`：`defaultLevel` 必须在 `NETEASE_LEVELS` 内，`direct` 必须为布尔值；`bilibili`：`defaultQn` 必须为正整数，`biliDirect` / `unwatermark` 必须为布尔值。**已删除 `bilibili.homeNode` 与 `bilibili.proxyUrl`**：家宽节点整套砍掉，relay 地址改由 `api.proxies[]` 管理，旧字段提交会被忽略。
  - `api`：见下节「API 代理节点与平台路由」的完整校验规则。
  - `announcement`：标题 ≤100 字、正文 ≤4000 字，`active:true` 时标题和正文不能为空；内容/状态变化时 `updatedAt` 递增。
- `GET /api/config` 包含 `announcement: { title, content, updatedAt } | null`（仅 `active` 且标题/正文非空时返回，`cache-control: no-store`），以及 `services.netease: { enabled, defaultLevel, direct }`、`services.bilibili: { enabled, defaultQn, biliDirect, unwatermark }`（`unwatermark = settings.bilibili.unwatermark !== false`，缺省 `true`）。

## 前端约定（主工作台 + 管理后台）

- 视觉：必须加载 `endfield-ui` skill，并沿用已拷贝的 `public/assets/endfield/`（`endfield.css`、`fonts.css`、`fx.js`、字体、等高线）。主色 `#FFFA00` 只做填充（当前项/可点击/醒目提醒）；红色只给删除；切角只给可点击元素；正文与容器直角；无阴影/发光/渐变/圆角。中英成对 `//` 眉标、宽体英文、真实数字。
- 字体引用：`/assets/endfield/fonts.css`、`/assets/endfield/endfield.css`；页面用 `<script type="module">`，主题用 `fx.js` 的 `wireTheme` / `wireDialogs` / `toast`；主题切换按钮 `[data-theme-toggle]`。`fx.js` 的 `wireTheme` 会自动处理 `[data-theme-toggle]` 和 `localStorage.theme`。
- 不要引入 jQuery、Bootstrap、任何 CDN 资源；所有 JS/CSS 本地化。客户端不需要构建步骤（原生 ES module）。
- 静态资源路径以 `/assets/...` 开头（不是 `/static/...`）。
- API 调用统一 `fetch('/api/...', { headers: { 'content-type': 'application/json' }, body: JSON.stringify(...) })`，解析 `{ok,data|error}`；把 `error.message` 用 `toast` 或不抢眼的提示展示。
- 移动端 ≤720px 用底部标签栏（`.ef-tabbar`），处理 `viewport-fit=cover` 与 safe-area；360/390/430 宽不能横向滚动，触控目标 ≥44px，输入框字号 ≥16px。
- 主工作台（`public/index.html`）需要覆盖：
  1. 顶栏：KingDove Studio 字标、服务切换（网易云/B 站）、下载任务入口（显示进行中数量）、管理后台链接、深浅切换；移动端底部标签栏。
  2. 网易云台：输入框 + 解析类型选择（自动/单曲/歌单/专辑）+ 解析；关键词搜索另设搜索类型选择（综合/单曲/专辑/歌单，默认综合），请求 `/api/netease/search` 时携带 `type`，`limit` 取 综合 20 / 单曲 100 / 专辑 30 / 歌单 30；音质选择（来自 `NETEASE_LEVELS`）；结果区：单曲卡片（封面、歌名、歌手、专辑、时长、音质、试听、下载、加入打包），歌单/专辑列表（封面头图、歌曲复选列表、全选、下载选中/ZIP 打包）；搜索结果按单曲 / 专辑 / 歌单分块展示（带数量，空分类不显示），专辑 / 歌单行提供「查看专辑」「查看歌单」按钮，点击按 `https://music.163.com/<album|playlist>?id=<id>` 走 `/api/netease/parse` 载入曲目。
  3. 试听：原生 `<audio>` 用代理音频 URL；可选歌词（`/api/netease/lyric`），逐行高亮不做强制。注意浏览器 autoplay 限制。
  4. B 站台：输入框（链接/BV/av/短链/ep/ss/合集/收藏夹）+ 解析；视频详情（封面、标题、UP、播放/点赞/弹幕数、分P 选择、清晰度档位）；操作：播放（`format=mp4` 的 durl proxyUrl 给 `<video>`；没有 durl 时用最高可用档位就提示）、下载 MP4（durl，单文件）、下载高清（DASH：把视频+音频流加入打包或分别下载）、加入打包；番剧/合集/收藏夹/UP 主投稿：列表可勾选、打包下载；搜索：视频/番剧切换、结果列表可直接解析或加入打包。
  5. 浏览器 ZIP 打包：`public/assets/vendor/fflate.js` 已拷贝（ESM，`import { Zip, ZipPassThrough, ZipDeflate } from '/assets/vendor/fflate.js'`）。用 fflate 流式 `Zip` + `ZipPassThrough` 把多个文件按目录/文件名打包（音视频本身已压缩，用 store 不压缩），逐块写入；支持 File System Access API（`showSaveFilePicker`）时边下边写文件，不支持时回退到 Blob 下载（>1.5GB 时提示可能失败）。显示每个条目的进度、总进度、速度、取消。**ZIP 与下载任务的网易云音频条目先尝试后端返回的 `directUrl`（`/api/dl?...` 302 直连，为空则跳过），失败/非 2xx/返回 HTML 时回退 `proxyUrl`（`/api/proxy?...`）用 fetch 读取**；B 站与封面仍走代理，不能依赖上游 CORS。ZIP 内的元数据文本（如 `歌单名.txt` 或 `合集.txt`，含来源链接/抓取时间/音质）可选但推荐。
  6. 下载任务面板：每个浏览器下载/打包任务一条，状态（等待/下载中/打包中/完成/失败/取消）、进度条（用 `ef-progress` 或自绘 1px 细线 + 黄色填充）、速度、大小、取消按钮；完成后 `toast`。B 站 DASH 高清视频会把「视频轨 + 音频轨」作为两个文件放在同一 ZIP 目录里，并在 ZIP 的 `说明.txt` 里给出 ffmpeg 合并命令（`ffmpeg -i video.m4s -i audio.m4a -c copy out.mp4`）；单文件 MP4 用 `format=mp4`。
  7. 账号状态提示：工作台不展示账号/登录状态；`/api/config` 返回服务开关、默认音质/清晰度以及当前生效的公告 `announcement`（`null` 或 `{ title, content, updatedAt }`，不再返回 `hasAccount`）。
  8. 空状态/加载/错误都要有可读文案。
- 管理后台（`public/admin.html`）需要覆盖：
  1. 登录页：密码输入 + 提交；未配置管理员时显示配置提示（不要暴露任何密钥）；已登录后进入控制台。
  2. 概览：今日/近 N 日看板（请求数、失败数、下载数、流量），最近 14 天趋势（自绘 SVG 柱/线，不要用外部图表库），动作分布表，最近活动表，服务启用状态。所有数字来自 `/api/admin/stats`。
  3. 账号：网易云与 B 站两块；每块显示账号行（名称、会员标签、等级、Cookie 脱敏预览、默认/禁用/验证状态、上次验证时间），操作：设为默认、验证、启用/停用、重命名、删除（红色仅用于删除）。添加表单：粘贴 Cookie（网易云可只贴 MUSIC_U 值，B 站可只贴 SESSDATA 值）+ 可选名称；「扫码添加」按钮弹出对话框：显示 `qrSvg`、轮询 `/api/admin/qr/:service/poll?key=`（2 秒），等待/已扫码/成功/过期状态，成功后关闭并刷新账号列表。
  4. 设置：网易云启用开关 + 默认音质；B 站启用开关 + 默认清晰度；保存后 toast。
  5. 顶部有「返回工作台」链接；遵循同一套终末地主题与响应式要求。
- 验收：headless Chromium 1440 与 390 宽、浅色/深色截图不得横向滚动，控制台无报错；真实接口（wrangler dev）跑通至少「网易云搜索（综合 / 单曲 / 专辑 / 歌单）→ 查看专辑/歌单 → 取 URL」「B 站解析 → 清晰度」「管理后台登录 → 添加账号/统计」。
---

## 实现完成后的口径修订（2026.12.17，以此为准）

以下内容为实际实现相较上文初稿的差异，均已在代码与联调中验证：

1. **网易云验证**：`verifyNeteaseCookie` 只有实际返回 `level === 'lossless'` 才 `ok:true`（无 Cookie 时上游会给 exhigh 320k 的 URL，不能据此判定账号有效）。管理后台添加网易云账号以 `getNeteaseProfile` 返回 `uid` 为主判据，`verify` 结果只写入 `verifyOk/verifyMessage`。
2. **网易云短链**：新增异步 `resolveNeteaseSource(env, source, kind?)` 支持 `163cn.tv` 跟随跳转；同步的 `parseNeteaseSource` 对短链抛 `bad_source`。`/api/netease/parse` 使用异步版。
3. **网易云批量地址**：服务层每 100 个 id 合并一次 eapi 请求（上游原生支持多 id），路由 `/api/netease/urls` 对外仍最多 500 个 id；`/api/netease/url` 与批量项的 `level/qualityLabel` 是上游实际音质（可能低于请求档位）。上游 URL 统一升级为 `https://` 后再返回/签名。
4. **网易云歌单/专辑**：`tracks` / `songs` 以实际返回为准，可能少于 `trackCount`（无版权曲目缺失）。
5. **网易云歌词**：批量接口 `/api/netease/lyrics` 每个 id 一次上游请求，服务层并发 6；在 Workers 免费版 50 子请求/次限制下，建议前端每批 ≤20 首。
6. **B 站**：`favlist?fid=` 若链接带 `space.bilibili.com/<mid>`，先从收藏夹列表解析出真实 `media_id` 再取内容；`space` 投稿的 `duration` 统一为秒；路线 `/api/bilibili/playinfo` 的 `format=mp4` 返回 durl 单文件，`dash` 返回分离流，同档位有 avc1/hvc1/av01 多个视频流时前端需自行选一个（优先 avc1）。
7. **B 站扫码**：`createBiliQr` 返回 `{key,url,qrSvg}`；生成响应的 Set-Cookie 暂存 KV `qr:bili:<key>`（TTL 300s），poll 成功合并响应 Cookie 并补 buvid、取 nav 资料后返回 `cookie` 与 `profile`（仅管理路由使用，绝不回传浏览器）。
8. **管理统计**：`/snapshot` 的 `totals` 仅统计请求区间 `[start, today]`，与前端「近 N 天 · 区间合计」一致；`actions` 与 `recent` 为全量聚合（actions 最多 30 行，recent 返回最近 50 条、保留 500 条）。日期按 Asia/Shanghai（UTC+8）切分，`daily` 补齐最近 `days` 天。
9. **管理账号**：添加 B 站账号以 `biliNav` 的 `ok` 为判据；验证不会覆盖自定义显示名。`GET /api/admin/accounts` 返回 `AccountMeta`（含脱敏 `cookiePreview`），任何接口都不回显完整 Cookie。
10. **限额**：网易云歌单/专辑前端一次最多选择 500 首（超出会提示）；B 站合集前端按所选条数逐个解析，未设固定上限；`/api/proxy` 与 `/api/img` 都只允许白名单域名。
11. **前端直链**：歌曲卡与 B 站详情提供「直链」入口（打开/复制上游 CDN URL）；页面播放与 B 站下载走 Worker 代理，避免跨域与 Referer 问题。网易云下载链路后来新增 302 直连（见文末「302 直连」修订）。
12. **工作台界面（2026.12.17 调整）**：主工作台不展示管理后台入口、账号或登录状态；页头只保留版本与深浅切换，概览只显示服务启用状态与默认音质/清晰度，页脚只显示版本。移动端底部标签栏为 网易云 / B 站 / 打包 / 任务 / 设置 五项，移除「更多」抽屉。`/api/config` 不再返回 `admin` 与 `hasAccount`，但会返回当前公告；管理后台页面仍可通过 `/admin` 直接访问。

---

## 302 直连（2026.12.24 修订）

网易云下载新增 302 直连（`/api/dl`），B 站不变。上文涉及下载链路的口径以本节为准：

1. **设置**：`Settings.netease.direct`（默认 `false`）。`POST /api/admin/settings` 的 `netease.direct` 必须为 boolean，否则 400 `bad_settings`；`GET /api/admin/settings` 返回包含 `direct`。
2. **配置下发**：`GET /api/config` 的 `services.netease` 增加 `direct` 布尔值。`direct` 关闭时 `/api/dl` 会 302 回 `/api/proxy`，下载行为与旧版一致。
3. **directUrl 下发**：`/api/netease/url` 与 `/api/netease/urls` 的每个条目新增 `directUrl`（见上）。直连开关打开且 host 在 `music.126.net` 白名单内时为 `/api/dl?...`，否则为空字符串；`url` / `proxyUrl` / `playUrl` 不变。B 站接口不返回 `directUrl`。
4. **下载策略（前端）**：网易云单文件下载与 ZIP 打包的音频条目先尝试 `directUrl`（302 到 CDN 直连），失败（网络错误、超时、非 2xx、返回 HTML）自动回退 `proxyUrl`（`/api/proxy`）；试听/播放、B 站全部、封面 `/api/img` 仍走代理。不要依赖上游 CORS，也不要给直连请求加自定义头。
5. **统计**：`action='redirect'` 表示已成功发出 302 直连（`bytes: 0`，`detail` 为 `<kind>:<hostname>`），只记 `GET`；`downloads` 指标同时计入 `download` 与 `redirect`。直连关闭时的 302 回 `/api/proxy`、以及验签/校验失败均不计 `redirect`；回退后的 `/api/proxy` 仍按 `download` 统计。
6. **不变**：`/api/proxy`、`/api/img` 的签名/白名单/流式转发逻辑与 `/api/netease/*` 的 `url` / `proxyUrl` / `playUrl` 字段语义均不变；B 站不启用直连。

---

## 访客活跃统计（2026.12.25 新增）

面向匿名访客的 DAU/WAU/MAU 统计，复用 Stats Durable Object。前端埋点（`public/assets/js/visit.js`）与管理后台「用户活跃」面板由前端任务实现，本节固定后端契约。

### 公开路由 `POST /api/visit`（新文件 `src/routes/visit.ts`，已在 `src/index.ts` 的 handlers 注册）
- 请求：`POST /api/visit`，`content-type: application/json`，body `{ id: string, event: 'open' | 'use' }`。
  - `id`：访客本地随机 ID，允许标准 UUID（36 位带连字符）或 16–64 位字母数字（`[0-9a-zA-Z]{16,64}`）。
  - `event`：`open`（打开页面）或 `use`（成功调用一次业务接口，前端同一会话只报一次）。
- 响应：成功 `204 No Content`，`Cache-Control: no-store`，无响应体；非法请求返回 400 JSON 失败信封：JSON 解析失败 `bad_json`、body 非对象 `bad_body`、`id` 非法 `bad_id`、`event` 非法 `bad_event`；非 POST 返回 405 `method_not_allowed`；**跨站来源 403 `forbidden_origin`；限流 429 `rate_limited`（带 `Retry-After`）；请求体超 64KB 413 `payload_too_large`**。
- 安全：① 同源校验 `isCrossSiteTelemetryRequest(request, url)`（实现在 `src/lib/http.ts`，与 `client-error` / `feedback` 同一套规则：`sec-fetch-site: cross-site`，或 `Origin` 与请求源 origin/host 不一致、`Origin` 解析失败 → 一律 403）；② 限流 `hitRateLimit(env, 'visit:' + clientIpHash(request), 60, 60)`（每 IP 哈希每分钟 60 次，KV `rl:visit:<ipHash>:<windowStart>`），超限 429。管理员与 bot 的静默跳过发生在限流之前，因此不消耗额度。
- 处理：校验通过后用 `sha256Hex(id)`（`src/lib/crypto.ts`）作为 `visitor`，经 `recordVisit(env, ctx, { visitor, event })`（`src/stats.ts`）在 `ctx.waitUntil` 中调用 DO `POST https://stats/visit`；**不保存原始 id、不保存 IP、不写 Cookie**（管理员会话 Cookie 仅用于判断是否跳过管理员），也不调用 `recordStat`（不污染请求统计）。
- 跳过：`isAdmin(request, env)` 为 true 的管理员请求、以及常见爬虫/自动化 UA（`bot|crawl|spider|slurp|bingpreview|headless|curl|wget|python-requests|undici|node-fetch|axios|go-http-client` 等；空 UA 也跳过）静默返回 204、不记录。
- 客户端约定：`localStorage` 保存随机 ID，`open` 用 `keepalive`/`sendBeacon` 上报；`navigator.webdriver` 时不埋点。

### 后台数据（`GET /api/admin/stats?days=N`）
`ok(snapshot)` 新增 `visitors`；现有 `totals`/`daily`/`actions`/`recent` 保持不变：
```ts
visitors: {
  today: 'YYYY-MM-DD',
  dau: number,          // 今日活跃访客（当天 visitor_days 行数）
  dauYesterday: number, // 昨日活跃访客
  wau: number,          // 最近 7 天（含今天）去重访客
  mau: number,          // 最近 30 天（含今天）去重访客
  visitsToday: number,  // 今日打开次数（SUM(visits)）
  toolDau: number,      // 今日使用了工具（uses > 0）的访客数
  toolWau: number,      // 最近 7 天使用了工具的去重访客数
  daily: [{ day, visitors, visits, toolUsers }] // [start, today] 升序、无数据补 0
}
```
- **统计口径**：日期按 Asia/Shanghai（UTC+8，`shanghaiDay`）切日；`visitor` = SHA-256 哈希；DAU/WAU/MAU 均按 `visitor` 去重（同一访客同一天只占一行，跨天可重复出现）；`toolUsers`/`toolDau`/`toolWau` 只统计 `uses > 0` 的访客；`visits` 只由 `open` 累加，`uses` 只由 `use` 累加。
- **保留**：`visitor_days` 只保留最近 90 天（读取 snapshot 时删除 `day < today-89` 的行）；`wau`/`mau` 的 7/30 天窗口不受 `days` 参数影响。
- **隐私**：只存 `(day, visitor 哈希, visits, uses, first_ts, last_ts)`；不存原始访客 ID、IP、UA、Cookie；管理员会话 Cookie 仅用于跳过管理员计数。

---

## 前端错误日志（2026.12.26 新增）

匿名前端错误上报与管理员读取/清空，复用 Stats Durable Object。字段校验/截断公共辅助在 `src/lib/client-error.ts`；公开路由在 `src/routes/client-errors.ts`（已在 `src/index.ts` 的 handlers 末尾注册）；管理端分支在 `src/routes/admin.ts`；DO 在 `src/durable/stats.ts`。前端采集脚本为 `public/assets/js/boot.js`（kind 额外包含 `startup`）。

### 公开路由 `POST /api/client-error`
- 只处理精确路径 `/api/client-error` 的 `POST`（其他路径返回 `null` 交给后续路由；同路径非 POST 返回 405 `method_not_allowed`）。
- 请求：`content-type: application/json`，原始请求体按 UTF-8 字节数 ≤ 16KB（`16384`）；超过返回 `413` JSON 失败信封 `body_too_large`。这是唯一有大小上限的公开上报接口；先 `request.text()` 检查字节数，再 `JSON.parse`。
- 响应：成功（含静默跳过）`204 No Content`、`Cache-Control: no-store`、无响应体。
- body：
  ```ts
  {
    kind: 'js' | 'promise' | 'resource' | 'module' | 'startup' | 'manual',
    message: string,            // ≤500，必填；去控制字符/折叠空白后不能为空
    source?: string,            // ≤300（脚本/资源 URL）
    line?: number,              // 整数，夹取 0..99999（非法值归 0）
    col?: number,               // 整数，夹取 0..99999（非法值归 0）
    stack?: string,             // ≤3000，保留换行（\r\n 归一化为 \n），其他控制字符去除
    page?: string,              // ≤300；前端传 pathname + hash；后台兜底去掉 ? 查询串（保留 hash）
    app?: string,               // ≤80，站点版本
    mode?: 'modern' | 'legacy', // 缺省/其他值/前端历史值 'module' 统一归一化为 'modern'
    visitor?: string,           // 可选；UUID 或 16–64 位十六进制，通过校验后存 sha256Hex(visitor)
    device?: {                  // 可选；仅接受以下白名单字段，值全部字符串化并截断
      platform?: string,        // ≤80
      language?: string,        // ≤40
      screen?: string,          // ≤40
      viewport?: string,        // ≤40
      dpr?: string,             // ≤16
      cores?: string,           // ≤16
      memory?: string,          // ≤16
      online?: string,          // ≤8
      features?: string,        // ≤500
    }
  }
  ```
  - 字段校验/截断集中在 `src/lib/client-error.ts`：`cleanClientErrorText`（去控制字符；`stack` 保留换行；其他字段折叠空白）、`cleanClientErrorDevice`（白名单 + 字符串化 + 截断）与 `cleanClientErrorPage`（去掉 URL 查询串、保留 hash）。未知字段忽略；`device` 非对象/数组时按 `{}` 处理。
  - 失败信封（400）：JSON 解析失败 `bad_json`；body 非对象/数组 `bad_body`；`kind` 不在白名单 `bad_kind`；`message` 为空 `bad_message`；`visitor` 非 UUID / 16–64 位 hex `bad_visitor`。
  - `ts` 由服务端写入接收时间（毫秒）；请求体里的 `ts` 忽略。UA 取请求头 `user-agent` 并截断 300 保存。**不保存 IP、不保存 Cookie**。
- 噪音过滤（`boot.js`）：只上报同源脚本 / 样式的资源加载失败与同源脚本异常；跨域第三方脚本（例如 Cloudflare Web Analytics 注入的 `static.cloudflareinsights.com/beacon.min.js`）加载失败或被拦截时直接忽略，不写入日志；资源失败文案附带同源路径（如 `模块脚本加载失败: /assets/js/app.js`）。
- 跳过：常见爬虫/自动化 UA（复用 `src/routes/visit.ts` 的 `isBotUserAgent`，空 UA 也按 bot）静默返回 204、不写入；管理员请求不跳过（管理员的错误日志照常记录）。
- 限流：按 `cf-connecting-ip`（缺失时 `'unknown'`）的 `sha256Hex(ip)` 与当前分钟（`Math.floor(Date.now() / 60000)`）生成 KV key `cerr:rl:<sha256>:<minute>`；`get` 后计数 `>= 30` 直接静默 204（不写入）；否则 `put(count + 1, { expirationTtl: 90 })`。KV 异常时放行，不阻断上报。非法请求同样计入次数；被限流/超限不新增记录。
- 写入：`recordClientError(env, ctx, ...)`（`src/stats.ts`）在 `ctx.waitUntil` 中调用 DO `POST https://stats/client-error`；DO 写入失败不影响 204。

### DO 契约补充（`src/durable/stats.ts`）
- 表 `client_errors(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, kind TEXT, message TEXT, source TEXT, line INTEGER, col INTEGER, stack TEXT, page TEXT, ua TEXT, device_json TEXT, visitor TEXT, app TEXT, mode TEXT)`，索引 `idx_client_errors_ts ON client_errors(ts)`；另有单行计数表 `client_error_meta(id INTEGER PRIMARY KEY CHECK (id = 1), total INTEGER)` 记录累计上报条数（每次写入 +1，清空归零）。两张表随 `SCHEMA` 在 `blockConcurrencyWhile` 中初始化。
- `POST https://stats/client-error` body 同上：DO 再兜底校验/截断后写入一行，`ts = Date.now()`；同一事务内执行 `DELETE FROM client_errors WHERE id NOT IN (SELECT id FROM client_errors ORDER BY id DESC LIMIT 1000)`，只保留最新 1000 条，并累加 `client_error_meta.total`；返回 `{ ok: true }`。`kind` 非白名单归为 `manual`；`message` 为空返回 400 `bad_message`；`visitor` 非 16–64 位 hex 时置空；`device_json` 保存白名单 device 的 JSON 字符串。
- `GET https://stats/client-errors?limit=N` → 不包 `ok`：
  ```ts
  {
    generatedAt: number,
    limit: number,      // 夹取 1..300，默认 100
    total: number,      // 累计上报条数（`client_error_meta.total`，含已被淘汰的；清空后归零）
    retained: number,   // 当前表内保留条数（≤1000）
    errors: [{
      id, ts, kind, message, source, line, col, stack, page, ua,
      device: Record<string, string>, // device_json 解析为 device 对象；解析失败/非对象给 {}
      visitor, app, mode
    }]                  // 按 ts DESC, id DESC，最多 limit 条
  }
  ```
  - `total` 取 `client_error_meta.total`，`retained` 取 `COUNT(*)`；`errors.length` 为本次返回条数。
- `GET https://stats/client-errors/export` → 与 `GET /client-errors` 同结构，但返回当前**全部保留**记录（最多 1000 条，`limit=1000`），供管理后台一键导出；仅 GET，其他方法返回 405。
- `DELETE https://stats/client-errors` → 清空 `client_errors` 并删除 `client_error_meta` 计数行（累计归零），返回 `{ ok: true, cleared: <删除前条数> }`；其他方法返回 405。

### 管理端路由（需登录，`/api/admin`）
- `GET /api/admin/client-errors?limit=N` → 转发 DO `GET https://stats/client-errors?limit=N`（`limit` 夹取 1..300，默认 100），成功返回 `ok(data)`（`data` 即上节 DO 对象）；DO 失败返回 `502 stats_error`。
- `GET /api/admin/client-errors/export` → 转发 DO `GET https://stats/client-errors/export`，成功返回 `ok({ generatedAt, limit: 1000, total, retained, errors })`（全部保留记录，≤1000 条）；DO 失败返回 `502 stats_error`。
- `DELETE /api/admin/client-errors` → 转发 DO `DELETE https://stats/client-errors`，成功返回 `ok({ cleared: true, count: <清空条数> })`（`data.cleared` 恒为 `true`；`count` 为本次清空条数）；DO 失败返回 `502 stats_error`。
- 其他方法返回 405 `method_not_allowed`；未登录由管理员中间件返回 401 `unauthorized`。
- 管理后台「报错监测」页展示 `errors` 列表（`device` 直接是对象）；`total`/`retained` 为累计/当前保留计数。工具栏「导出」按钮调用 `GET /api/admin/client-errors/export`，下载 `client-errors-YYYYMMDD-HHmm.json`（含 `exportedAt`、`site`、`generatedAt`、`total`、`retained`、`count` 与全部保留记录）。

---

## 网易云搜索类型（2026.12.26 新增）

网易云关键词搜索新增类型选择与专辑 / 歌单结果；后端契约与前端约定如下（上文对应段落已同步）：

1. **路由**：`POST /api/netease/search`，body `{ keywords:string, type?:'all'|'song'|'album'|'playlist', limit?:number }`。
   - `keywords` 必填，取前 100 字；空则 400 `bad_request`「请输入搜索关键词」。
   - `type` 缺省或空串按 `song`；仅接受 `all` / `song` / `album` / `playlist`，其它值 400 `bad_request`「type 只支持 all / song / album / playlist」。
   - `limit` 必须是 1–100 的整数（越界或非整数 400 `bad_request`，不会夹取），缺省 10；`limit` 按分类计数。
   - 响应 `data` 为 `{ type, songs: NeteaseSong[], albums: NeteaseAlbumSummary[], playlists: NeteasePlaylistSummary[] }`：`type` 为实际生效类型（缺省请求时为 `'song'`）；未选分类为空数组；**P0 起 `type=all` 改为串行三路（歌曲 → 专辑 → 歌单），不再瞬时并发三次上游请求**（同出口 3 并发是 -460 / 405 风控的主要触发点），每类最多 `limit` 条。
   - 统计 `detail` 为 `type:<type> limit:<limit>` 加本次请求各分类的 `<分类>:<条数>`（如 `type:all limit:20 songs:20 albums:20 playlists:20`、`type:album limit:30 albums:20`）。
2. **上游**：cloudsearch/pc 一次只搜一类，body `s,type,limit`，数字 `type`：`1` 单曲 → `result.songs`、`10` 专辑 → `result.albums`、`1000` 歌单 → `result.playlists`。公开接口的字符串 `type` 与上游数字 `type` 是两个字段，`all` 由路由层拆成三次请求。
3. **服务导出**：新增 `NeteaseSearchType`、`NeteaseAlbumSummary`（`id,name,cover,artist,songCount,publishTime,company`）、`NeteasePlaylistSummary`（`id,name,cover,creator,trackCount,playCount`）、`searchNeteaseAlbums`、`searchNeteasePlaylists`；`searchNeteaseSongs` 保留。字段来源：专辑 `cover` 取 `picUrl` 或 `picId_str` / `pic` 加密拼接、`artist` 兼容 `artist[]` / `artist` / `artists[]`、`songCount` 取 `size`；歌单 `cover` 取 `coverImgUrl`、`creator` 取 `creator.nickname`；`id <= 0` 的条目丢弃。
4. **前端**：搜索类型单选（综合 / 单曲 / 专辑 / 歌单，默认综合）与解析类型（`ne-kind`）相互独立；请求 `limit` 为综合 20、单曲 100、专辑 30、歌单 30；结果按单曲 / 专辑 / 歌单分块展示并带数量（空分类不显示）；专辑 / 歌单行点「查看专辑」「查看歌单」时以 `https://music.163.com/<album|playlist>?id=<id>` 调用 `/api/netease/parse`（带 `kind`）载入曲目。

---

## 去水印解析（TV 源，2027.01.02 新增）

新增「去水印解析」通道：同一份播放地址改由 B 站 **TV 端（ott / `android_tv_yst`）接口**获取，得到不带站内水印标记的 DASH 直链。**所有新分支都由 `channel=tv` / 签名里的 `src=tv` 守卫，缺省一律走老链路**（Web 行为零回归）。测试见 `tests/bilibili-tv.test.mjs`。

### 1. `GET /api/bilibili/playinfo` 新增参数与 TV 分支

| 参数 | 说明 |
| --- | --- |
| `channel` | `web`（缺省）或 `tv`。只有显式 `channel=tv` 才走 TV playurl |
| `aid` | 视频 avid，**TV 通道必填**（作为上游 `object_id`）；Web 通道不使用 |

TV 通道校验（均 HTTP 400 `bad_request`，不发起任何上游请求）：
1. `kind=bangumi` →「去水印解析暂不支持番剧」；
2. 缺 `aid`（或非正整数）→「缺少 aid」；
3. `format=mp4` →「去水印解析只返回 DASH」。

TV 通道行为：
- 上游 `GET ${TV_HOST}/x/tv/playurl`（`TV_HOST = https://api.snm0516.aisee.tv`，**不是** `api.bilibili.com`），query 由 `tvSignedQuery()` 生成：`keys` 升序 → `encodeURIComponent(k)=encodeURIComponent(v)` 拼 `&` → `sign = md5(sortedQuery + appsec)`，自动补 `ts=Math.floor(Date.now()/1000)`，`undefined/null` 按空串参与签名；`appkey` 默认 `4409e2ce8ffd12b8`、`appsec` 默认 `59b43e04ad6965f34319062b478f83dd`（公开常量，可用 `BILI_TV_APPKEY` / `BILI_TV_APPSEC` 覆盖）。
- 请求头：`user-agent: UA_TV`（`Mozilla/5.0 BiliTV/1.9.0.2 os/android model/HEY2-W09 …`）、`buvid`、`app-key: android_tv_yst`、`env: prod`；**不发 Referer**（带 Referer 上游 403）。
- `access_key` 取值顺序：KV `bilitv:session`.accessKey（未过期）→ `env.BILI_TV_ACCESS_KEY` → 内置游客 key。TV 通道不带主站 Cookie；**已整体删除家宽节点**（`src/lib/home-resolver.ts`、`home-node/`、`HOME_*` 五个 env、`settings.bilibili.homeNode`、`src/index.ts` 的 scheduled 检查），TV 与 Web 通道统一只走 `settings.api.routing.bilibili` 节点链（relay 中转 / direct 主 Worker 出口）。
- 归一化：`normalizeStreams(dash, false)`（`forceHttps=false`，TV 直链常是 `http://`，不能改 https，否则签名直链失效）；stream 额外带 `codecid`、`size`；`qn = max(dash.video[].id)`（**不用** `data.quality`，TV 端回报会虚高）；`qualities` 取 `accept_quality`（缺失用实际 video id 集合），`vip` 取 `qn_extras[].need_vip`（缺失回退 `VIP_QUALITIES`）。

TV 成功响应 `data`（在 Web 结构上追加/固定）：
- `channel: 'tv'`、`userAgent: UA_TV`（**Web 分支不返回这两个字段**）；
- `durl: []`、`loggedIn: false`、`format: 'dash'`；
- `dash.video[].proxyUrl`：仅当存在「A 类可代理候选」时才签发（本站 `/api/proxy`），否则空串；`backups` 只放 A 类候选（≤3）；
- `dash.video[].directUrl`：`signProxyUrl({ …, download:true, src:'tv' })` 再 `directUrlFromProxyUrl` 得到的 `/api/dl?...`；
- `baseUrl` / `backupUrls` **保持上游原样**（含 `http://`），供 aria2 等工具直接使用。
- **「转发下载 MP4」（前端）**：TV 源没有 `durl` 单文件 MP4，但前端把该按钮接到与 Web 高清档相同的路径 —— 用 `format=dash` 取回的全档位流，下载 `pickVideoStream`（优先 `avc1`）的视频轨与 `pickAacAudioStream` 的音频轨，通过 `/api/proxy` 读流后在浏览器用 Mediabunny 重封装为 MP4（不重新编码）；要求所选清晰度同时有可代理的视频轨与 AAC 音频轨（`proxyUrl` 非空）。整条 `play` 没有任何 A 类可代理候选时，默认/兼容模式禁用「转发下载 DASH」与「转发下载 MP4」并提示改用下载工具模式；工具模式保持可用（导出 aria2 清单）。后端 `format=mp4` 仍返回 400（仅用于单文件 MP4）。

直链分类（`src/lib/bili-tv.ts`）：
- **A 类**（可经本站 `/api/proxy`）：host 命中 `isAllowedProxyHost(host,'bilibili')` 且端口 ∈ {80,443}（无显式端口即空串）；
- **B/C 类**：`http://<IP>:8000|4480/…`、`*.mountaintoys.cn` 等，只能工具模式直连或经 `/api/dl` 302；
- `pickTvProxyableUrl(stream)` 取首个 A 类（无则 `''`）；`pickTvDirectUrl(stream)` A 类优先，其次按 `baseUrl → backupUrls` 顺序。

### 2. 签名载荷第 8 段 `src=tv`（`src/lib/sign.ts`）

- `ProxyTarget.src?: 'tv'`：仅当 `src==='tv'` 时，HMAC 载荷在 7 段末尾追加第 8 段 `|tv`，且 query 里带 `src=tv`。**老 7 段链接继续验签通过**（`verifyProxyUrl` 先试 8 段，再试 7 段）。
- `verifyProxyUrl` 返回新增 `src: 'tv' | undefined`。**`src` 只由签名决定，不信任 query 里的 `src` 参数**：给老 7 段链接手加 `&src=tv` 仍按 Web 校验（`src===undefined`），不能提权到 TV 分支。
- `directUrlFromProxyUrl()` 只换 path（`/api/proxy?` → `/api/dl?`），同一份 query 在 `/api/dl` 仍验签为 `tv`。

### 3. `/api/dl` 的 TV 分支

当签名 `src === 'tv'` 且 `service === 'bilibili'`：
1. 协议放宽到 `http:` / `https:`（TV CDN IP 节点是 `http://<IP>:8000/…`）；Web 分支仍只允许 `https:`；
2. host / 端口 / 路径走 `isTvDirectTarget(url)`（`src/lib/bili-direct.ts`）：端口 ∈ {`''`,`80`,`443`,`8000`,`4480`}、`pathname` 含 `/upgcxcode/`、host 命中 `biliDirectAllowedHost`（`bilivideo.com` / `bilivideo.cn` / `akamaized.net` / `acgvideo.com` / `szbdyd.com`，排除 `mountaintoys.cn`）**或**公网 IPv4 字面量（`isPublicIpv4` 拒绝 0/8、10/8、100.64/10、127/8、169.254/16、172.16/12、192.168/16、224/4、240/4；IP字面量一律拒绝）；
3. 细分错误码：`bad_port` / `bad_path` / `host_not_allowed`（放行判定仍以 `isTvDirectTarget` 为准）；
4. 开关用 `settings.bilibili.unwatermark !== false`（缺省开）：关闭时 302 回 `/api/proxy` + 原始 query（不记 `redirect`）；开启时 302 到原始 `target.url`。**Web 目标仍用 `settings.bilibili.biliDirect === true`**，两者互不影响。

### 4. `/api/proxy` 的 TV 目标

`proxyFetch` 中 `target.src === 'tv'`：`user-agent` 换成 `UA_TV`、**不设 `referer`**；`Range`（客户端透传 / 缺省 `bytes=0-`）、候选回退、超时、`x-upstream-status` / `x-upstream-host` 与 Web 完全一致。代理白名单 `isAllowedProxyHost` 未改动。

### 5. 设置与配置

- `Settings.bilibili.unwatermark?: boolean`（`DEFAULT_SETTINGS.bilibili.unwatermark = true`）：`POST /api/admin/settings` 中非布尔值 → 400 `bad_settings`「bilibili.unwatermark 必须为布尔值」。
- `GET /api/config` → `services.bilibili.unwatermark: settings.bilibili.unwatermark !== false`（前端据此隐藏/显示「去水印解析」入口）。

### 6. 管理后台扫码（TV 双登）与状态

- `POST /api/admin/qr/bilibili/create`（`?mode=tv|web`，**缺省 `tv`**）：`tv` 调 `createBiliTvQr` → `POST https://passport.snm0516.aisee.tv/x/passport-tv-login/qrcode/auth_code`（form 为 `tvSignedQuery(设备指纹)`，头同 TV 接口 + `content-type: application/x-www-form-urlencoded; charset=utf-8`），返回 `ok({ key, url, qrSvg, expiresIn: 180, mode:'tv' })`，设备指纹（含 `fingerprint` / `login_session_id`）存 KV `qr:bilitv:<auth_code>`（TTL 300s，poll 必须复用同一套）。`mode=web` 保持原样（`expiresIn: 200`，无 `mode` 字段）。
- `GET /api/admin/qr/bilibili/poll?key=&mode=`（缺省 `tv`）：`tv` 调 `pollBiliTvQr` → `POST …/qrcode/poll`（form 带 `auth_code` + 同一套设备指纹），业务码 `0` / `86039`(waiting) / `86090`(scanned) / `86038`(expired)。成功时取 `access_key`（`data.access_key` → `access_token` → `token_info.*`）写 KV `bilitv:session`（`{ accessKey, refreshToken, expiresAt, mid, uname, vipType, vipLabel, verified, savedAt }`，TTL ≈ `expires_in` 且至少 1 天），用响应里的 `cookie_info.cookies` 拼网页 Cookie（缺 buvid3/4 时补 SPI）+ `biliNav` 取资料，再由路由走**同一条** `upsertAccount(env,'bilibili', cookie, profile)` 落库 → 一次 TV 扫码同时拿到 TV `access_key` 与网页 Cookie（双登）。返回 `ok({ state:'success', message, account, tv })`；未成功返回 `ok({ state, message })`。**绝不返回 cookie 与 accessKey**。
- `GET /api/admin/bilibili-tv/status`（需登录）→ `biliTvStatus` 摘要 `{ loggedIn, mid?, uname?, vipLabel?, expiresAt?, verified? }`，**永不回显 `accessKey` / `refreshToken`**；读取失败 502 `tv_status_failed`。
- 以上接口均需管理员会话，未登录 401 `unauthorized`。

### 7. EdgeOne relay（TV 主机与 POST 签名 v2）

- 白名单新增 `api.snm0516.aisee.tv`、`passport.snm0516.aisee.tv`（`edgeone/bili-relay/cloud-functions/api/relay.js` 与 `src/lib/api-relay.ts` 的 `RELAY_HOSTS` 同步；又把网易云 `music.163.com` / `interface3.music.163.com` / `interface.music.163.com` 加进这两处）。
- 头透传新增 `x-bili-buvid→buvid`、`x-bili-app-key→app-key`、`x-bili-env→env`、`x-bili-content-type→content-type`（Worker 侧只从 `init.headers` 取，缺省不发）。
- POST（仅白名单主机）：relay 请求头 `x-bili-method: POST` + `x-bili-body`（base64），签名 `x-bili-sig2 = HMAC(secret, ts + '\n' + method + '\n' + target + '\n' + sha256Hex(bodyBytes))`；GET / 老 v1 路径逐字节不变。
- `fail()` 分类：relay 自身失败的 502 **不带** `x-bili-relay: edgeone`（Worker 据此回退直连一次），其余响应带 `x-bili-relay: edgeone`（视为上游业务/风控响应，412 不回退）。

---

## API 代理节点与平台路由（2027-01-02 起）

把原来写死在 `wrangler.jsonc` 的单个 EdgeOne 中转，换成一整套「多节点 + 平台路由」的代理链：节点地址与密钥全部存后台 KV 设置，源码不写死任何 URL / 密钥；**家宽节点（`src/lib/home-resolver.ts` / `home-node/` / `HOME_*` / `settings.bilibili.homeNode`）在 整体删除**。实现：`src/lib/api-relay.ts`（新）、`src/lib/bili-relay.ts`（兼容层）、`src/services/bilibili.ts`、`src/services/netease.ts`、`src/routes/admin.ts`、`public/admin.html` + `public/assets/js/admin.js`。测试：`tests/api-relay.test.mjs`、`tests/netease-risk-retry.test.mjs`。

### 1. `Settings.api` 结构

```ts
export type ApiPlatform = 'bilibili' | 'netease';
export type ApiNodeType = 'relay' | 'direct';
export interface ApiProxyNode { id: string; name: string; type: ApiNodeType; url: string; secret: string; enabled: boolean; }
export interface ApiSettings { proxies: ApiProxyNode[]; routing: Partial<Record<ApiPlatform, string[]>> & Record<string, string[]>; }
// Settings.api: ApiSettings
DEFAULT_SETTINGS.api = {
  proxies: [
    { id: 'edgeone', name: 'EdgeOne 海外中转', type: 'relay', url: '', secret: '', enabled: true },
    { id: 'direct',  name: 'Cloudflare 直连（主 Worker 出口）', type: 'direct', url: '', secret: '', enabled: true },
  ],
  routing: { bilibili: ['edgeone'], netease: ['direct'] },
};
```

- `type: 'relay'`：外部中转（EdgeOne 等），需要 `url`（例如 `https://relay.example`）与 `secret`；`type: 'direct'`：主 Worker 直接出网，`url` / `secret` 被忽略。
- `routing[platform]` 是**有序**节点 id 链。`bilibili` 默认只有 EdgeOne（Cloudflare 直连在 B 站必被风控，默认不进链），`netease` 默认只有 direct。后续新增平台只需给 routing 加 key。
- 默认 `edgeone` 的 `url` 为空 → `apiNodes` 会过滤掉它 → 没在后台填节点地址与密钥时，B 站链路退化为直连。部署后必须先在后台「API 代理」里填好（见 docs/OPERATIONS.md）。
- `settings.bilibili.homeNode` 已删除；旧 KV 里残留该字段无害（代码不再读取）。

### 2. 节点解析 `apiNodes(env, platform)`

`async function apiNodes(env: Env, platform: ApiPlatform): Promise<ApiNode[]>`，`ApiNode = { id, name, type, url, secret }`。

1. `getSettings(env)` → 取 `settings.api.routing[platform]` 的有序 id；
2. 按 `settings.api.proxies` 解析，**返回顺序即 routing 顺序**；
3. 过滤掉：`enabled === false`、id 不存在于 proxies、`relay` 节点 `url` 为空、`relay` 节点无可用密钥（自身 `secret` 与派生值都为空）、**熔断冷却中**的节点；
4. `relay` 节点的 `url` 去掉末尾斜杠；`secret` 为空时回退旧派生值 `hex(HMAC-SHA256(PROXY_SECRET, 'betterstudio-bili-relay-v1'))`（与历史 relay 部署值一致，向后兼容；连 `PROXY_SECRET` 都没有时该节点被跳过）。

### 3. `apiFetch(env, platform, url, init, timeoutMs, options)`

```ts
interface ApiFetchOptions {
  method?: 'GET' | 'POST';
  body?: string | URLSearchParams | Uint8Array;
  startIndex?: number;      // 从节点链第几个节点开始
  directFallback?: boolean; // 默认 true：全链 infra 失败后直连兜底一次
  directTimeoutMs?: number; // 默认 4000ms
}
```

1. **非 relay 目标**（`isRelayTarget(url) === false`）或节点链为空 → `fetchUpstream(url, init, timeoutMs)` 直连一次，响应头 `x-api-node: direct`。
2. 否则从 `startIndex`（默认 0）遍历节点：
   - `relay` 节点：打 `{url}/api/relay`（中转协议本身是 GET）。头：`x-bili-target` + `x-bili-ts` + `x-bili-sig = HMAC(secret, ts + '\n' + target)`；透传 `cookie → x-bili-cookie`、`user-agent → x-bili-ua`、`referer / origin / accept / accept-language`、`buvid / app-key / env / content-type → x-bili-*`（调用方没给就不发）。`POST` 再加 `x-bili-method: POST`、`x-bili-body`（base64）与 `x-bili-sig2 = HMAC(secret, ts + '\n' + 'POST' + '\n' + target + '\n' + sha256Hex(bodyBytes))`。**`isRelayInfraFailure(res)` 为真或抛错 → 换下一个节点**；否则返回并加 `x-api-node: <节点 id>`。
   - `direct` 节点：`fetchUpstream(url, init, timeoutMs)`；失败 → 下一个节点；成功 → `x-api-node: direct`。
3. **全部 infra 失败**：`directFallback !== false`（默认）→ 再直连一次，响应头 `x-api-node: direct-fallback`；`directFallback === false` → 把最后一个失败响应打上 `x-bili-relay-error: 1` 返回（或抛最后的错误）。

### 4. infra 与风控的分界（关键契约）

`isRelayInfraFailure(res)`（语义与之前一致）：
- `x-bili-relay-error: 1` → 是 infra；
- `x-bili-relay: edgeone` → **不是** infra（那是上游业务/风控响应，relay 只是转发）；
- HTTP 412 → **不是** infra；
- `401 / 403 / 5xx` → 是 infra；其它（2xx 等）不是。

风控码与 412 的换节点决策在 **service 层**（`src/services/bilibili.ts`），`apiFetch` 只管 infra：
- `biliRawResponse`：`res.status === 412` → `nextRelayAfterNode(nodes, responseNode(res))`；有下一个 **relay** 节点就用 `startIndex` 重打；**没有就抛 `BiliUpstreamError(-352, '请求被 B 站风控拦截，请稍后重试', { kind:'risk', code:'bilibili_risk', httpStatus:412, retryable:false, node })`——绝不落到 direct 节点**。
- `fetchJsonWithHeaders`：业务码命中 `RISK_BILI_CODES = {-352, -10403, -688, -689, -509}` 时同样只换下一个 relay 节点；没有下一个 relay 节点则按原样抛业务错误（例如 `-10403` → `bilibili_region`）。
- 内层重试（`biliRawResponse`）仍只针对 5xx / 网络异常，最多 2 次尝试；退避由旧的固定 300ms 改成**指数 + 抖动**：第 n 次 `300ms·2ⁿ + random(0..250ms)`（300 → 600）。

### 5. 熔断（KV `cache:relay:fail:<nodeId>`）

- 记录 `{ failures, openUntil }`：每次 infra 失败 `failures+1`；累计到 **3 次** 时 `openUntil = now + 60000`（TTL 60s，未达阈值 TTL 300s）。
- `apiNodes` 读取后过滤冷却期内的节点（`failures >= 3 && openUntil > now`）；冷却期过后重新计数。
- 任一节点成功即**删除**该键（计数清零）。

### 6. 响应标识与统计

- 上游响应都带 `x-api-node`（relay 节点 id / `direct` / `direct-fallback`）；service 层 `responseNode(res) = res.headers.get('x-api-node') || 'direct'`。`BiliResolveNode` 已放宽为 `string`。
- `BiliUpstreamError.node` 记录命中节点；路由在响应头写 `x-biz-code` / `x-error-kind`（`kind` ∈ `region` / `risk` / `auth` / `infra` / `bad_param` / `biz`）。
- `src/lib/bili-relay.ts` 变成**兼容层**：`biliFetch(env, url, init, timeoutMs, options) === apiFetch(env, 'bilibili', ...)`，并 re-export `isRelayTarget` / `isRelayInfraFailure` / `tagRelayInfraFailure` / `relayFinalUrl`，原有 import 方不用改。

### 7. 中转白名单 `RELAY_HOSTS`

- B 站 8 个（原有）：`api.bilibili.com`、`passport.bilibili.com`、`comment.bilibili.com`、`b23.tv`、`bili2233.cn`、`www.bilibili.com`、`api.snm0516.aisee.tv`、`passport.snm0516.aisee.tv`。
- 新增网易云 3 个：`music.163.com`、`interface3.music.163.com`、`interface.music.163.com`。
- `isRelayTarget(url)` 要求 **https** 且 hostname 精确命中（小写比较）。`edgeone/bili-relay/cloud-functions/api/relay.js` 的 `ALLOWED_HOSTS` 是同一份清单，**两边必须同步**。

### 8. 网易云接链

- `src/services/netease.ts` 的上游出口统一走 `apiFetch(env, 'netease', url, init, timeoutMs)`（`neteaseFetch`）：节点链为空或目标不在白名单时自动直连；保留原有错误文案与状态码语义（HTTP 405 例外，见下）。
- 同出口自限速 `waitUpstreamSlot()`：模块级 `neteaseNextSlotAt` 保证同一 isolate 内任意两次网易云上游请求间隔 **≥1200ms**；命中 KV 缓存不发上游请求，也就不占名额。
- 风控退避：`NETEASE_RISK_CODES = {-460, -352, -509, 405}`（**405 新增**，`HTTP 405` 响应体会被读成 JSON 走同一套判断）；`NETEASE_RISK_RETRY_DELAYS = [1500]` → **最多重试 1 次**（首次 + 1 次重试 = 最多 2 次上游请求）。

### 9. 缓存与 KV 键一览

| KV 键 | TTL | 内容 / key 规则 |
| --- | --- | --- |
| `cache:bili:wbi` | 1800s | WBI 签名密钥 `{ img, sub }`（KV 优先，模块缓存兜底） |
| `cache:bili:buvid` | 1800s | 游客指纹 `{ b3, b4 }` |
| `cache:bili:search:<md5>` | 90s | 搜索结果；md5 覆盖 关键词 / 页 / type / order / duration + 登录态 |
| `cache:bili:resolve:<md5>` | 60s | 解析结果；md5 覆盖 source + 登录态 |
| `cache:ne:search:<loginTag>:<type>:<limit>:<关键词>` | 90s | 只缓存 `code=200`；风控码不进缓存 |
| `cache:ne:url:<loginTag>:<level>:<idsBrief>:<sha12>` | 90s | 播放地址结果（`bypassCache` 可跳过，供 Cookie 校验用） |
| `cache:ne:lyric:<id>` | 3 天 | 歌词（含翻译），与账号无关 |
| `cache:relay:fail:<nodeId>` | 60s / 300s | 熔断计数 `{ failures, openUntil }` |
| `rl:<bucket>:<windowStart>` | 窗口 | 限流计数，见「安全加固」一节 |

登录态指纹 `loginTag(cookie) = sha256Hex(cookie).slice(0, 12)`：换账号缓存自动失效，同时不把 Cookie 原文写进 KV key。**缓存命中不打上游、不计上游失败统计。**

### 10. `api` 设置的后台校验（`POST /api/admin/settings`）

- `api.proxies`：必须数组、**≤8 条**。每项 `id` 命中现有节点则复用（保持 routing 引用稳定），否则服务端生成 `p` + 8 位随机 hex（`API_NODE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/`，重复/非法一律重新生成）；`name` ≤40（缺省沿用旧值或 id）；`type` ∈ `relay | direct`；`relay` 的 `url` 必填、必须 http(s)、**无 userinfo / 无 query / 无 hash**、≤300 字、保存时去末尾斜杠（`direct` 忽略提交的 `url`）；`secret` ≤200 字，**`keepSecret: true` 且本次 `secret` 为空 → 保留原密钥**，否则空串表示清除；`enabled` 必须是布尔值（缺省沿用旧值）。
- `api.routing`：必须是对象；key 只能是 `bilibili` / `netease`（其它平台 → 400 `bad_settings`）；值为节点 id 数组，**≤8 条**，每个 id 必须存在于本次提交后的 `proxies`，重复 id 去重。
- 未提交的 `routing` 平台沿用旧链，并剔除已不存在的节点 id；routing 始终只引用现存节点。
- 失败一律 400（`bad_settings` / `bad_proxy_url`）；成功后返回脱敏后的 `ok(settings)`（`secret:''` + `secretSet`）。
- 后台 UI（`public/admin.html` + `public/assets/js/admin.js`）：「API 代理（中转）」区块可增删节点、改名称 / 类型 / 地址 / 密钥 / 启用、上下移；「平台路由」区给 bilibili / netease 各排一条有序链；保存时随其它设置一起 POST `api`。

### 11. 已删除项

- 删 `src/lib/home-resolver.ts` 与 `home-node/` 整套家宽节点。
- 删 `src/env.ts` 的 `HOME_*` 五个 env 与 `BILI_RELAY_URL` / `BILI_RELAY_SECRET`；**`wrangler.jsonc` 不再有 `vars`**——代理地址与密钥只在后台 KV 设置里维护（`wrangler.jsonc` 现在只剩 `kv_namespaces` / `durable_objects` / `migrations` / `observability`）。
- 删 `src/index.ts` 的 `scheduled` 与 `runHomeScheduledCheck`；删 `src/routes/bilibili.ts` 的 home 回退（`isHomeFallbackEnabled` / `runWithHomeFallback` / `viaHome` / `resolvedBy: 'home'`）。
- 删 `Settings.bilibili.homeNode`；`public/assets/js/bilibili.js` 不再输出 `resolvedBy === 'home'` 文案。

---

## 安全加固（2027-01-02 起）

对应 2027-01-02 安全审计的 H2 / M1 / M2 / M3 / M4 / L4 / L5 / L6。测试：`tests/security-hardening.test.mjs`、`tests/headers-csp.test.mjs`。

### 1. JSON 请求体上限（审计 M4，`src/lib/http.ts`）

- `JSON_BODY_MAX_BYTES = 64 * 1024`：`readJson(request, maxBytes = 64KB)` 先看 `content-length`（超限立刻 413、不读请求体），再在读取流时按累计字节截断；超限取消余流并抛 `HttpError('请求体过大（上限 64KB）', 413, 'payload_too_large')`。所有 JSON POST 入口（`/api/visit`、`/api/netease/*`、`/api/bilibili/*`、`/api/admin/*`）都走它。
- `CAPTURE_INPUT_MAX_BYTES = 2048`：`readTextPrefix(request, maxBytes = 2KB)` 只读前 2KB 并 `cancel()` 余流、永不抛错，供 `captureTaskInput` 诊断采样（不再为统计把整个请求体重读一遍）。
- `readTextLimited(request, maxBytes)` 是严格版（同样 413 语义）。

### 2. 限流工具（`src/lib/ratelimit.ts`，新文件）

```ts
export async function hitRateLimit(env: Env, bucket: string, limit: number, windowSec: number)
  : Promise<{ ok: boolean; remaining: number; retryAfter: number }>;
export async function clientIpHash(request: Request): Promise<string>; // sha256Hex('ip:' + (cf-connecting-ip || 'unknown'))
```

- 固定窗口 + KV 计数：键 `rl:<bucket>:<windowStart>`（`windowStart = now - now % windowSec`），TTL `max(60, resetIn + 1)`；bucket 由调用方拼好并含 IP 哈希（`RATE_LIMIT_PREFIX = 'rl:'`）。被拒绝的请求不再自增。
- **fail-open**：无 KV 绑定 / KV 读写出错时一律放行（`ok: true, remaining = limit`），不因限流设施故障阻断业务。
- `clientIpHash` 只读 Cloudflare 注入的 `cf-connecting-ip`（不采用可伪造的 `x-forwarded-for`），只保留 `sha256` 哈希，不落原始 IP。

### 3. `/api/visit`（审计 H2）

同源校验 `isCrossSiteTelemetryRequest` → 403 `forbidden_origin`；`hitRateLimit(env, 'visit:' + ipHash, 60, 60)` → 429 `rate_limited` + `Retry-After`；请求体 >64KB → 413 `payload_too_large`（其余 400 契约不变）。管理员与 bot 静默 204 且不消耗额度。详见上文「访客活跃统计」。

### 4. `/api/img`（审计 M2，`src/lib/proxy.ts` 的 `imageFetch`）

- 每 IP 每分钟 60 次（`IMAGE_RATE_LIMIT = 60`，bucket `img:<ipHash>`）→ 429 `rate_limited`；
- `redirect: 'manual'` 逐跳跟随，**每跳重新校验 `isAllowedImageHost` 与协议**，最多 3 跳（`PROXY_MAX_REDIRECTS`）：跳到非白名单 → 403 `host_not_allowed`；跳数超限 → 502 `image_failed`；首跳主机不在白名单 → 403 `host_not_allowed`；
- 响应体上限 **8MB**（`IMAGE_MAX_BYTES`）：先看 `content-length`，再逐块计数，超限中断并 502 `image_too_large`；非 `image/*` → 502 `image_failed`。

### 5. `/api/proxy` 与中转 3xx（审计 M3）

- `proxyFetch` 也改成手动逐跳跟随（≤3 跳），每跳重新校验 `isAllowedProxyHost`；跨主机不复用上一条响应 body。失败文案沿用原格式，响应头 `x-upstream-status` / `x-upstream-host` 会指出最后校验过的主机。
- `isAllowedProxyHost(host, 'netease')` **收窄**为 `music.126.net`、`music.163.com`、`interface3.music.163.com`（去掉整域 `163.com` / `126.net`）；`music.163.com` 的后缀匹配同时覆盖 `interface.music.163.com`。`/api/img` 的 `isAllowedImageHost` 不受影响（仍含 `126.net` 整域，网易云封面是 `p1..p4.music.126.net`）。
- `edgeone/bili-relay/cloud-functions/api/relay.js`：`visit()` **每跳** 重新 `allowedTarget(next)`（不通过即 reject）；**跨主机时剥离 `cookie` / `authorization` / `x-bili-*`**；跳数上限保持 5；`ALLOWED_HOSTS` 增加网易云 3 个主机。

### 6. 管理员登录锁定（审计 M1）与 `/api/admin/session`（L6）

见上文「管理后端」：10 次 / 15 分钟按 IP 哈希锁定 → 429 `too_many_attempts`；成功清零；未认证的 `/api/admin/session` 只回 `{ authenticated: false }`。

### 7. 其它加固

- `src/durable/stats.ts`：`taskErrorMessage` 过 `sanitizeTextSecrets`（密钥/令牌脱敏）；`hideNoise` 的 SQL 条件补括号（原来 `A AND B OR C` 会绕过其它筛选条件，审计 L4）。
- 根 `.gitignore` 增补 `.env`、`.env.*`（保留 `*.example`），relay 侧 `edgeone/bili-relay/.env` 不再可能入库（L3）。
- `src/routes/admin.ts` 的设置 GET/POST 均脱敏（见「API 代理节点与平台路由」）。

### 8. `public/_headers`（CSP 等站点响应头，审计 L5）

- 安全头：`X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`、`X-Frame-Options: DENY`、`Strict-Transport-Security`，以及基础 CSP：`default-src 'self'; script-src 'self' <5 个 sha256 hash> 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self' blob: ws://127.0.0.1:* ...（本机 aria2 RPC）; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`。
- `script-src` **不使用 `'unsafe-inline'`**：站内可执行内联 `<script>` 只有 5 段唯一内容（各页主题引导 + legacy 兜底），用 `sha256-<base64>` 精确放行；`application/ld+json` 是数据块，不受 `script-src` 约束。
- `'unsafe-eval'` 暂留（已知技术债）：`public/assets/js/common.js` 的 `loadModule()` 用 `new Function('u', 'return import(u)')` 兼容 Chrome 61-62；改成原生 `import()` 后即可删除。
- `style-src` 保留 `'unsafe-inline'`（`index.html` 的 `style=` 属性与 `admin.html` 的内联 `<style>`）；`worker-src blob:` 供 fflate / mediabunny 创建 Worker；`connect-src` 额外放行本机 aria2 RPC 与 `blob:` 下载。
- **维护规则**：任何 `public/**/*.html` 内联脚本内容变化（哪怕只改 legacy 兜底脚本里的 `?v=` 版本号）都必须重算 `_headers` 里的 hash，否则浏览器会拦截该脚本（主题闪烁 / 老内核兜底失效）。重算命令见 `public/_headers` 顶部注释与 docs/OPERATIONS.md；`tests/headers-csp.test.mjs` 会双向比对「页面实际 hash ↔ CSP 白名单」，**缺一个或多一个都会失败**。

### 9. 本轮未做（留待下一轮）

- 审计 H1 的「公开业务接口全局限流 + 批量上限收敛 + Cloudflare WAF Rate Limiting」**尚未落地**：`MAX_URL_IDS` 仍是 500、`MAX_LYRIC_IDS` 仍是 200，`/api/netease/*` 与 `/api/bilibili/*` 目前只有出口侧保护（网易云 1.2s 自限速 + 风控退避 + KV 短缓存；B 站节点切换 + 熔断）。Worker 内限流目前只覆盖 `/api/visit` 与 `/api/img`。
- M5（`__Host-` Cookie 前缀、GET 副作用改 POST / Origin 校验）、M6（relay nonce 重放保护）、M7（`names` / `filenames` 整体上限）与其余 L 项未做。


- **断流检测与续传**：上游在 `content-length` / `content-range` 声明的字节数读完之前就结束时，`/api/proxy` 不再当作成功，而是以流错误结束（统计记 `stream_truncated`）；前端对同一签名链接用 `Range: bytes=<已读>-` 续传直到读满，若多次续传仍不完整则明确报 `stream_incomplete`，绝不静默产出截断文件。
