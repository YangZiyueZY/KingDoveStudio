// 测试用假 Stats Durable Object：实现短缓存 / 限流计数器端点（/cache/get|set|delete、/counter/incr），
// 让走 DO 的短缓存与计数在 Node 测试里可断言（生产环境这是 SQLite DO，免费额度远高于 KV 的 1000 次写/天）。
// store: Map<key, 原始字符串值>，exp: Map<key, 过期毫秒时间戳>。
export function makeFakeStatsDo() {
  const store = new Map();
  const exp = new Map();
  const now = () => Date.now();
  const json = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  const live = (key) => {
    const at = exp.get(key);
    if (at && at <= now()) { store.delete(key); exp.delete(key); return false; }
    return store.has(key);
  };
  return {
    store,
    exp,
    idFromName: () => 'cache',
    get: () => ({
      async fetch(input, init) {
        const url = new URL(typeof input === 'string' ? input : input.url);
        let body = {};
        try { body = init && init.body ? JSON.parse(String(init.body)) : {}; } catch { body = {}; }
        const key = String(body.key || '');
        if (url.pathname === '/cache/get') {
          return json({ ok: true, value: live(key) ? store.get(key) : null });
        }
        if (url.pathname === '/cache/set') {
          store.set(key, String(body.value ?? ''));
          exp.set(key, now() + Number(body.ttlSec || 60) * 1000);
          return json({ ok: true });
        }
        if (url.pathname === '/cache/delete') {
          store.delete(key);
          exp.delete(key);
          return json({ ok: true });
        }
        if (url.pathname === '/counter/incr') {
          const prev = live(key) ? (Number.parseInt(store.get(key), 10) || 0) : 0;
          const count = prev + 1;
          store.set(key, String(count));
          exp.set(key, now() + Number(body.ttlSec || 60) * 1000);
          return json({ ok: true, count });
        }
        return json({ ok: true });
      },
    }),
  };
}
