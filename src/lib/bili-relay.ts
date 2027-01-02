import type { Env } from '../env';
import { apiFetch, isRelayInfraFailure, isRelayTarget, relayFinalUrl, tagRelayInfraFailure } from './api-relay';
import type { ApiFetchOptions } from './api-relay';

/**
 * 兼容层（v6 契约 §2）：B 站上游统一走 apiFetch(env,'bilibili',...)。
 * 节点链、平台路由、熔断都在 api-relay.ts；这里只保留旧导出名给本仓库其它模块使用。
 */

// 原 import 方不用改：v1 签名 helper、relay 标记与最终 URL 读取都从 api-relay 透传。
export { isRelayInfraFailure, isRelayTarget, relayFinalUrl, tagRelayInfraFailure };

/** 旧的 B 站请求选项（= 通用 ApiFetchOptions）。 */
export type BiliFetchOptions = ApiFetchOptions;

/** B 站上游请求：等价于 apiFetch(env, 'bilibili', url, init, timeoutMs, options)。 */
export function biliFetch(
  env: Env,
  url: string,
  init: RequestInit = {},
  timeoutMs = 6000,
  options: BiliFetchOptions = {},
): Promise<Response> {
  return apiFetch(env, 'bilibili', url, init, timeoutMs, options);
}
