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

export interface Settings {
  site: { title: string };
  netease: { enabled: boolean; defaultLevel: NeteaseLevel; direct: boolean };
  /** 汽水音乐外部直链接口：开关 + 全站每日解析配额（北京时间自然日）。 */
  soda: { enabled: boolean; dailyLimit: number };
  bilibili: {
    enabled: boolean;
    defaultQn: number;
    proxyUrl: string;
    /** 管理后台显式开启 B 站 302 直连（/api/dl），默认 false。 */
    biliDirect?: boolean;
    /** 家中回退节点开关：默认 true，但只有配置了 HOME_TUNNEL_URL/SECRET 才实际生效。 */
    homeNode?: { enabled?: boolean };
  };
  announcement: Announcement;
}

export const DEFAULT_SETTINGS: Settings = {
  site: { title: 'KingDove Studio' },
  netease: { enabled: true, defaultLevel: 'lossless', direct: false },
  soda: { enabled: true, dailyLimit: 50 },
  bilibili: { enabled: true, defaultQn: 80, proxyUrl: '', biliDirect: false, homeNode: { enabled: true } },
  announcement: { title: '', content: '', active: false, updatedAt: 0 },
};

export interface ApiOk<T> { ok: true; data: T }
export interface ApiErr { ok: false; error: { code: string; message: string } }
export type ApiResponse<T> = ApiOk<T> | ApiErr;
