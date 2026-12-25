/**
 * SendShuttle Service Worker
 *
 * 三件事：
 *   1. 缓存 App Shell —— 断网也能打开界面（消息发送会提示离线）
 *   2. 静态资源 stale-while-revalidate —— 二次加载瞬间完成
 *   3. 接收系统分享（Android / Windows / macOS 的「分享到 SendShuttle」）
 *      把 multipart 表单暂存进 Cache Storage，再重定向到应用内处理
 *
 * 注意：/api 与 /ws 永不缓存。
 */

const VERSION = 'v2';
const SHELL_CACHE = `sendshuttle-shell-${VERSION}`;
const RUNTIME_CACHE = `sendshuttle-runtime-${VERSION}`;
// 升级时保留系统已交给应用、尚未取回的分享。
const SHARE_CACHE = 'lumen-share-v1';

const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg', '/icon-maskable.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL).catch(() => undefined))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => ![SHELL_CACHE, RUNTIME_CACHE, SHARE_CACHE].includes(k))
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

/* ───────────── 分享接收 ───────────── */

async function handleShare(request) {
  const key = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const cache = await caches.open(SHARE_CACHE);

  let form;
  try {
    form = await request.formData();
  } catch {
    return Response.redirect('/?share-error=1', 303);
  }

  const meta = {
    key,
    title: String(form.get('title') || ''),
    text: String(form.get('text') || ''),
    url: String(form.get('url') || ''),
    files: [],
    ts: Date.now(),
  };

  const files = form.getAll('files').filter((f) => f && typeof f === 'object' && f.name);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const path = `/__lumen_share/${key}/${i}-${encodeURIComponent(f.name)}`;
    await cache.put(
      path,
      new Response(f, { headers: { 'content-type': f.type || 'application/octet-stream' } }),
    );
    meta.files.push({ name: f.name, type: f.type || '', size: f.size, path });
  }

  await cache.put(
    `/__lumen_share/${key}/meta.json`,
    new Response(JSON.stringify(meta), { headers: { 'content-type': 'application/json' } }),
  );

  return Response.redirect(`/?share=${encodeURIComponent(key)}`, 303);
}

/* ───────────── 请求拦截 ───────────── */

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // 分享入口
  if (req.method === 'POST' && url.pathname === '/share') {
    event.respondWith(handleShare(req));
    return;
  }

  if (req.method !== 'GET') return;

  // API / WebSocket 直连网络
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/__lumen_share/')) return;

  // 导航请求：网络优先，失败回退 shell
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(req);
          const cache = await caches.open(RUNTIME_CACHE);
          cache.put('/index.html', fresh.clone()).catch(() => {});
          return fresh;
        } catch {
          const cached = await caches.match('/index.html');
          return cached || new Response('离线', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } });
        }
      })(),
    );
    return;
  }

  // 静态资源：stale-while-revalidate
  event.respondWith(
    (async () => {
      const cache = await caches.open(RUNTIME_CACHE);
      const cached = await cache.match(req);
      const network = fetch(req)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') cache.put(req, res.clone()).catch(() => {});
          return res;
        })
        .catch(() => null);
      return cached || (await network) || new Response('', { status: 504 });
    })(),
  );
});

/* ───────────── 后台消息（预留给未来的推送） ───────────── */

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'CLEAR_SHARE') {
    caches.delete(SHARE_CACHE);
  }
});
