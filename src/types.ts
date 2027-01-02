export type Service = 'netease' | 'bilibili';

export type NeteaseLevel =
  | 'standard' | 'exhigh' | 'lossless' | 'hires'
  | 'jyeffect' | 'sky' | 'jymaster' | 'dolby';

export const NETEASE_LEVELS: { value: NeteaseLevel; label: string; short: string; tier: 'free' | 'vip' | 'svip' }[] = [
  { value: 'standard', label: '标准音质 128k', short: '标准', tier: 'free' },
  { value: 'exhigh', label: '极高音质 320k', short: '极高', tier: 'vip' },
  { value: 'lossless', label: '无损音质 FLAC', short: '无损', tier: 'vip' },
  { value: 'hires', label: 'Hi-Res 音质', short: 'Hi-Res', tier: 'vip' },
  { value: 'jyeffect', label: '高清环绕声', short: '环绕', tier: 'vip' },
  { value: 'sky', label: '沉浸环绕声', short: '沉浸', tier: 'svip' },
  { value: 'jymaster', label: '超清母带', short: '母带', tier: 'svip' },
  { value: 'dolby', label: '杜比全景声', short: '杜比', tier: 'svip' },
];

export const BILI_QUALITY_LABELS: Record<number, string> = {
  127: '8K 超高清', 126: '杜比视界', 125: 'HDR 真彩', 120: '4K 超清',
  116: '1080P 60帧', 112: '1080P 高码率', 80: '1080P 高清', 74: '720P 60帧',
  64: '720P 高清', 32: '480P 清晰', 16: '360P 流畅',
};

export const BILI_QUALITY_SHORT: Record<number, string> = {
  127: '8K', 126: '杜比', 125: 'HDR', 120: '4K', 116: '1080P60',
  112: '1080P+', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P',
};

export interface AccountProfile {
  uid?: string | number;
  mid?: string | number;
  name?: string;
  vipType?: number;
  vipStatus?: number;
  vipLabel?: string;
  level?: number;
  face?: string;
}

export interface AccountMeta {
  id: string;
  service: Service;
  name: string;
  enabled: boolean;
  isDefault: boolean;
  uid?: string | number;
  mid?: string | number;
  vipLabel?: string;
  vipType?: number;
  vipStatus?: number;
  level?: number;
  cookiePreview: string;
  createdAt: number;
  lastUsedAt?: number | null;
  lastVerifiedAt?: number | null;
  verifyOk?: boolean;
  verifyMessage?: string;
}

export interface Announcement {
  title: string;
  content: string;
  active: boolean;
  updatedAt: number;
}

/** API 代理节点所属平台（后续新增平台只加这里 + routing 的 key）。 */
export type ApiPlatform = 'bilibili' | 'netease';

/** 节点类型：relay = 外部中转（EdgeOne 等）；direct = 主 Worker 出口直连。 */
export type ApiNodeType = 'relay' | 'direct';

/** 一个 API 代理节点（后台维护，存 KV 设置；密钥 GET 时脱敏）。 */
export interface ApiProxyNode {
  id: string;
  name: string;
  type: ApiNodeType;
  url: string;
  secret: string;
  enabled: boolean;
}

/** API 节点链设置：proxies = 节点表；routing = 每平台有序节点 id 链。 */
export interface ApiSettings {
  proxies: ApiProxyNode[];
  routing: Partial<Record<ApiPlatform, string[]>> & Record<string, string[]>;
}

export interface Settings {
  site: { title: string };
  netease: { enabled: boolean; defaultLevel: NeteaseLevel; direct: boolean };
  bilibili: {
    enabled: boolean;
    defaultQn: number;
    /** 管理后台显式开启 B 站 302 直连（/api/dl），默认 false。 */
    biliDirect?: boolean;
    /** 去水印解析（TV 通道）开关：默认 true，关闭后前端隐藏入口且 /api/dl 回退代理。 */
    unwatermark?: boolean;
  };
  announcement: Announcement;
  /** API 代理链（节点 + 平台路由）；B 站默认只走 EdgeOne 中转，网易云默认直连。 */
  api: ApiSettings;
}

export const DEFAULT_SETTINGS: Settings = {
  site: { title: 'KingDove Studio' },
  netease: { enabled: true, defaultLevel: 'lossless', direct: false },
  bilibili: { enabled: true, defaultQn: 80, biliDirect: false, unwatermark: true },
  announcement: { title: '', content: '', active: false, updatedAt: 0 },
  api: {
    proxies: [
      { id: 'edgeone', name: 'EdgeOne 海外中转', type: 'relay', url: '', secret: '', enabled: true },
      { id: 'direct', name: 'Cloudflare 直连（主 Worker 出口）', type: 'direct', url: '', secret: '', enabled: true },
    ],
    routing: { bilibili: ['edgeone'], netease: ['direct'] },
  },
};

export interface ApiOk<T> { ok: true; data: T }
export interface ApiErr { ok: false; error: { code: string; message: string } }
export type ApiResponse<T> = ApiOk<T> | ApiErr;
