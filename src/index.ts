import type { Env } from './env';
import { getSettings } from './store';
import { errorResponse, fail, ok } from './lib/http';
import { handleProxyRoutes } from './routes/proxy';
import { handleDlRoutes } from './routes/dl';
import { handleAdminRoutes } from './routes/admin';
import { handleNeteaseRoutes } from './routes/netease';
import { handleSodaRoutes } from './routes/soda';
import { handleBilibiliRoutes } from './routes/bilibili';
import { handleVisitRoutes } from './routes/visit';
import { handleInternalRoutes } from './routes/internal';
import { handleClientErrorRoutes } from './routes/client-errors';
import { handleFeedbackRoutes } from './routes/feedback';
import { handleDiagRoutes } from './routes/diag';
import { runHomeScheduledCheck } from './lib/home-resolver';

export { Stats } from './durable/stats';

export const VERSION = '1.0.0';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith('/api/')) {
      try {
        if (path === '/api/health') {
          return ok({ status: 'ok', version: VERSION, time: Date.now() });
        }
        if (path === '/api/config' && request.method === 'GET') {
          const settings = await getSettings(env);
          const announcement = settings.announcement && settings.announcement.active && settings.announcement.title && settings.announcement.content
            ? {
              title: settings.announcement.title,
              content: settings.announcement.content,
              updatedAt: settings.announcement.updatedAt,
            }
            : null;
          return ok({
            version: VERSION,
            site: settings.site,
            announcement,
            services: {
              netease: {
                enabled: settings.netease.enabled,
                defaultLevel: settings.netease.defaultLevel,
                direct: settings.netease.direct,
              },
              bilibili: {
                enabled: settings.bilibili.enabled,
                defaultQn: settings.bilibili.defaultQn,
                biliDirect: settings.bilibili.biliDirect === true,
              },
              // 汽水音乐：只暴露开关与每日配额，上游地址/卡密永不外泄。
              soda: {
                enabled: settings.soda.enabled,
                dailyLimit: settings.soda.dailyLimit,
              },
            },
          }, { headers: { 'cache-control': 'no-store' } });
        }

        const handlers = [handleProxyRoutes, handleDlRoutes, handleInternalRoutes, handleAdminRoutes, handleNeteaseRoutes, handleBilibiliRoutes, handleSodaRoutes, handleVisitRoutes, handleClientErrorRoutes, handleFeedbackRoutes, handleDiagRoutes];
        for (const handler of handlers) {
          const response = await handler(request, env, ctx, url);
          if (response) return response;
        }
        return fail('接口不存在', 404, 'not_found');
      } catch (error) {
        console.error('API error', path, error);
        return errorResponse(error);
      }
    }

    // 静态资源与页面
    try {
      if (path === '/admin' || path === '/admin/') {
        const target = new URL('/admin.html', url);
        return env.ASSETS.fetch(new Request(target.toString(), request));
      }
      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error('Asset error', path, error);
      return new Response('Not found', { status: 404 });
    }
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runHomeScheduledCheck(env));
    void controller;
  },
} satisfies ExportedHandler<Env>;
