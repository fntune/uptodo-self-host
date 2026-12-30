const CACHE = "uptodo-shell-__BUILD__";
const SHELL = ["/app.html", "/assets/app.js", "/assets/app.css", "/editor/index.html", "/editor/editor.js", "/editor/editor.css", "/icon.svg", "/manifest.webmanifest"];
self.addEventListener("install", event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", event => { event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith("uptodo-shell-") && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== "GET" || event.request.headers.has("Authorization")) return;
  const app = url.pathname === "/app" || url.pathname === "/app.html" || (url.pathname === "/" && url.hostname.startsWith("app."));
  if (!app && !SHELL.includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(async () => (await caches.open(CACHE)).match(app ? "/app.html" : url.pathname).then(value => value ?? Response.error())));
});
