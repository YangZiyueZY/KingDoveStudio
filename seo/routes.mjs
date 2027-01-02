// KingDove Studio SEO 路由元数据：Node 构建脚本与客户端共用的单一数据源。
// 纯数据 + 纯函数，不依赖 Node 或浏览器 API；由 tools/build-seo.mjs 读取并生成页面 head / sitemap / RSS / llms.txt。

export const SITE_URL = 'https://studio.sumuxi.cfd';
export const SITE_NAME = 'KingDove Studio';
export const OG_IMAGE = SITE_URL + '/assets/og-image.png';

// 工作台首页各视图的标题与 H1，由 app.js 在切换视图时使用。
export const HOME_VIEW_META = {
  "netease": {
    "title": "网易云解析工作台",
    "heading": "网易云解析工作台"
  },
  "bilibili": {
    "title": "哔哩哔哩解析工作台",
    "heading": "哔哩哔哩解析工作台"
  },
  "pack": {
    "title": "打包清单",
    "heading": "打包清单"
  },
  "tasks": {
    "title": "下载任务",
    "heading": "下载任务"
  },
  "settings": {
    "title": "设置",
    "heading": "设置"
  }
};

export const ROUTES = [
  {
    "path": "/",
    "file": "index.html",
    "kind": "home",
    "title": "KingDove Studio · 网易云音乐解析与哔哩哔哩视频解析工作台",
    "description": "KingDove Studio 工作台：网易云音乐解析与 Bilibili（哔哩哔哩）视频解析，支持歌单批量解析、专辑与番剧解析，在线试听、下载与浏览器内 ZIP 打包。",
    "lastmod": "2026-12-26",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-26",
    "changefreq": "weekly",
    "priority": 1.0,
    "inRss": false,
    "breadcrumbs": []
  },
  {
    "path": "/guides",
    "file": "guides.html",
    "kind": "page",
    "title": "全部指南｜KingDove Studio",
    "description": "KingDove Studio 全部使用指南与教程：网易云音乐解析、歌单与专辑批量解析、会员音质、哔哩哔哩视频解析、番剧解析、大会员高清、打包与格式转换、常见问题。",
    "lastmod": "2026-12-23",
    "datePublished": "2026-12-23",
    "dateModified": "2026-12-23",
    "changefreq": "weekly",
    "priority": 0.9,
    "inRss": false,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "全部指南",
        "path": "/guides"
      }
    ]
  },
  {
    "path": "/guide/netease",
    "file": "guide/netease.html",
    "kind": "guide",
    "title": "网易云音乐解析指南：会员音质、专辑与歌单批量解析｜KingDove Studio",
    "description": "KingDove Studio 网易云音乐解析与下载指南：歌曲、专辑与歌单批量解析，黑胶会员音质（需会员账号与对应音源）、试听、下载，浏览器内转换 MP3 / FLAC / WAV 或打成 ZIP。",
    "lastmod": "2026-12-26",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-26",
    "changefreq": "monthly",
    "priority": 0.9,
    "inRss": true,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "网易云指南",
        "path": "/guide/netease"
      }
    ]
  },
  {
    "path": "/guide/bilibili",
    "file": "guide/bilibili.html",
    "kind": "guide",
    "title": "哔哩哔哩视频解析指南：大会员高清、番剧解析与批量下载｜KingDove Studio",
    "description": "KingDove Studio Bilibili（哔哩哔哩）视频解析与下载指南：支持 BV / av / 短链、番剧解析、合集批量，大会员高清视频解析（需账号具备大会员权限），MP4 / DASH 下载、浏览器重封装与字幕弹幕。",
    "lastmod": "2026-12-23",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-23",
    "changefreq": "monthly",
    "priority": 0.9,
    "inRss": true,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "B 站指南",
        "path": "/guide/bilibili"
      }
    ]
  },
  {
    "path": "/guide/pack",
    "file": "guide/pack.html",
    "kind": "guide",
    "title": "歌单批量解析与 ZIP 打包指南：浏览器格式转换｜KingDove Studio",
    "description": "KingDove Studio 打包指南：网易云歌单批量解析、专辑与 B 站番剧 / 合集批量下载后的 ZIP 打包，文件命名、封面歌词写入与浏览器内 MP3 / FLAC / WAV 格式转换。",
    "lastmod": "2026-12-25",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-25",
    "changefreq": "monthly",
    "priority": 0.7,
    "inRss": true,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "打包与格式转换",
        "path": "/guide/pack"
      }
    ]
  },
  {
    "path": "/guide/netease-playlist",
    "file": "guide/netease-playlist.html",
    "kind": "guide",
    "title": "网易云歌单批量解析与专辑解析指南｜KingDove Studio",
    "description": "KingDove Studio 网易云歌单批量解析与专辑解析：输入歌单或专辑链接 / ID 展开全部曲目，批量勾选、逐文件下载或 ZIP 打包，支持歌词与封面。",
    "lastmod": "2026-12-25",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-25",
    "changefreq": "monthly",
    "priority": 0.8,
    "inRss": true,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "歌单与专辑批量解析",
        "path": "/guide/netease-playlist"
      }
    ]
  },
  {
    "path": "/guide/netease-vip",
    "file": "guide/netease-vip.html",
    "kind": "guide",
    "title": "网易云音乐会员音质解析：无损、Hi-Res 与 SVIP 档位说明｜KingDove Studio",
    "description": "KingDove Studio 网易云音乐会员音质解析说明：黑胶会员 / SVIP 的无损 FLAC、Hi-Res、沉浸环绕声、超清母带与杜比全景声需要何种账号与音源条件，为什么自动降级。",
    "lastmod": "2026-12-23",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-23",
    "changefreq": "monthly",
    "priority": 0.8,
    "inRss": true,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "网易云会员音质",
        "path": "/guide/netease-vip"
      }
    ]
  },
  {
    "path": "/guide/bilibili-bangumi",
    "file": "guide/bilibili-bangumi.html",
    "kind": "guide",
    "title": "哔哩哔哩番剧解析与下载指南：ep / ss 链接、清晰度与字幕｜KingDove Studio",
    "description": "KingDove Studio 哔哩哔哩番剧解析与下载指南：粘贴番剧 ep / ss 链接解析剧集，选择清晰度，下载 MP4 或 DASH，获取字幕与弹幕，支持批量打包。",
    "lastmod": "2026-12-23",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-23",
    "changefreq": "monthly",
    "priority": 0.8,
    "inRss": true,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "哔哩哔哩番剧解析",
        "path": "/guide/bilibili-bangumi"
      }
    ]
  },
  {
    "path": "/guide/bilibili-vip",
    "file": "guide/bilibili-vip.html",
    "kind": "guide",
    "title": "B站大会员高清视频解析指南：1080P+、DASH 与重封装｜KingDove Studio",
    "description": "KingDove Studio B站大会员高清视频解析说明：1080P 高码率、60 帧、4K、HDR、杜比视界等档位的大会员权限说明，DASH 下载、浏览器重封装与 ffmpeg 合并。",
    "lastmod": "2026-12-23",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-23",
    "changefreq": "monthly",
    "priority": 0.8,
    "inRss": true,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "B 站大会员高清",
        "path": "/guide/bilibili-vip"
      }
    ]
  },
  {
    "path": "/faq",
    "file": "faq.html",
    "kind": "faq",
    "title": "常见问题：网易云会员音质、B站大会员高清与解析失败｜KingDove Studio",
    "description": "KingDove Studio 常见问题：网易云音乐会员音质与 B 站大会员高清为什么未生效、视频解析失败、412 风控、Cookie 与隐私、歌单批量打包、格式转换和版权说明。",
    "lastmod": "2026-12-25",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-25",
    "changefreq": "monthly",
    "priority": 0.8,
    "inRss": false,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "常见问题",
        "path": "/faq"
      }
    ],
    "faq": [
      {
        "question": "为什么解析失败或提示没有可用音源？",
        "answer": "常见原因是曲目无版权或无权限、链接失效、账号 Cookie 过期，或上游接口临时变化。可以先换一个链接或稍后重试；若 B 站接口报 412 风控，请稍后重试。持续失败时需要管理员在后台更新账号 Cookie。"
      },
      {
        "question": "为什么网易云会员音质或 B 站大会员清晰度没有生效？",
        "answer": "网易云音乐会员音质由曲目可用音源与账号权限决定：无损及以上、SVIP 档位需要黑胶会员 / SVIP 账号且曲目有对应音源；B 站大会员高清（1080P 及以上）同样需要登录账号及大会员权限。没有对应权限或音源时会自动降级为实际可用档位，本工具不会绕过会员或大会员限制。"
      },
      {
        "question": "「直链」和「转发下载」有什么区别？",
        "answer": "直链是上游 CDN 原始地址，不经过本站代理，可能受网络环境、Referer 与 CORS 限制；转发下载使用本站签名的链接（2 小时过期）。网易云下载与 ZIP 音频条目优先走 302 直连（/api/dl 跳转到上游 CDN，由浏览器直接读取），直连失败、超时或返回异常时自动回退 /api/proxy 由 Worker 流式转发；B 站条目仍走代理；试听与直链弹窗不变。"
      },
      {
        "question": "需要注册或登录本站吗？Cookie 存在哪里？",
        "answer": "普通使用不需要注册或登录；解析使用管理员在后台维护的账号 Cookie。Cookie 只保存在 Cloudflare KV，浏览器端仅显示脱敏预览，不会返回完整值。管理后台 /admin 由管理员密码保护。"
      },
      {
        "question": "下载的文件会保存到服务器吗？",
        "answer": "不会。站点没有持久磁盘：直链与网易云 302 直连由你的浏览器向上游取文件，回退代理时由 Worker 流式读取后立即发送，ZIP 打包与音频格式转换都在浏览器本地完成。"
      },
      {
        "question": "为什么 ZIP 打包失败或很慢？",
        "answer": "ZIP 需要读取全部文件并在浏览器中组装：网易云音频条目优先 302 直连、失败自动回退代理，B 站条目与封面仍经代理读取；速度受网络与设备性能影响。Chrome / Edge 支持边下边写盘；其他浏览器在内存中生成，超过约 1.5GB 可能失败。建议分批打包，或对单个大文件直接下载。"
      },
      {
        "question": "下载的音频可以再转成 MP3 吗？",
        "answer": "可以。在工作台「设置」页把「保存文件格式」改为 MP3，之后对单曲使用「转发下载」或「逐文件下载选中」会在浏览器本地解码并重新编码为 320 kbps MP3。ZIP 打包保持原始格式。"
      },
      {
        "question": "本站可以用于商业用途或公开分发吗？",
        "answer": "不可以。KingDove Studio 仅供个人学习与备份自己有权访问的内容使用，请遵守网易云音乐、哔哩哔哩的用户协议和当地法律。站点不存储音视频文件，也不提供绕过付费或会员权限的能力；解析功能依赖第三方接口，可能随时调整或失效。"
      },
      {
        "question": "站点会统计访问量吗？",
        "answer": "会。工作台页面会使用保存在浏览器 localStorage 中的随机匿名访客 ID 估算日活 / 周活 / 月活（不统计指南、FAQ 等文档页）；上报时服务端只保存该 ID 的 SHA-256 哈希，不保存 IP、不写 Cookie，并排除管理员与常见爬虫。清除站点数据或更换浏览器会被视为新访客；访问明细保留最近 90 天。"
      }
    ]
  },
  {
    "path": "/about",
    "file": "about.html",
    "kind": "page",
    "title": "关于 KingDove Studio｜网易云音乐与哔哩哔哩视频解析工作台",
    "description": "了解 KingDove Studio 的定位、主要功能、技术架构、隐私措施与免责声明：网易云音乐解析、歌单批量解析、Bilibili（哔哩哔哩）视频与番剧解析。",
    "lastmod": "2026-12-25",
    "datePublished": "2026-12-21",
    "dateModified": "2026-12-25",
    "changefreq": "monthly",
    "priority": 0.6,
    "inRss": false,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "关于",
        "path": "/about"
      }
    ]
  },
  {
    "path": "/changelog",
    "file": "changelog.html",
    "kind": "changelog",
    "title": "更新日志｜KingDove Studio 网易云音乐与哔哩哔哩解析",
    "description": "KingDove Studio 的功能更新记录：去水印解析（TV 源）、多节点 API 代理与平台路由、网易云风控与指纹优化、安全加固（限流、CSP、逐跳白名单）、清晰度本地切换、品牌更名、SEO、公告、格式转换、302 直连、访客统计与管理后台。",
    "lastmod": "2027-01-02",
    "datePublished": "2026-12-21",
    "dateModified": "2027-01-02",
    "changefreq": "weekly",
    "priority": 0.5,
    "inRss": true,
    "breadcrumbs": [
      {
        "name": "首页",
        "path": "/"
      },
      {
        "name": "更新日志",
        "path": "/changelog"
      }
    ]
  }
];

/** 把站内路径转换为绝对地址。 */
export function absoluteUrl(path) {
  if (!path || path === '/') return SITE_URL + '/';
  return SITE_URL + (path.startsWith('/') ? path : '/' + path);
}

/** 按路径查找路由元数据。 */
export function routeByPath(path) {
  return ROUTES.find((route) => route.path === path) || null;
}
