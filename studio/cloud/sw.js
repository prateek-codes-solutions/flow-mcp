// App-shell cache only. /api/* and /media/* always go to the network and are never cached.
// Bump VERSION whenever a shell file changes, so phones pick up the new app.
const VERSION = "ugc-shell-v3";
const SHELL = ["./", "index.html", "app.js", "net.js", "app.css", "signin.js", "manifest.webmanifest", "fonts/figtree.woff2", "fonts/figtree-ext.woff2",
  "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png", "icons/maskable-512.png", "icons/apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const old = (await caches.keys()).filter((k) => k.startsWith("ugc-shell-") && k !== VERSION);
    await Promise.all(old.map((k) => caches.delete(k)));
    await self.clients.claim();
    // An update: the open app is still the old one, so open it again. What was typed is kept (the draft). Not awaited: the
    // new page waits for this worker to be active.
    if (old.length) for (const c of await self.clients.matchAll({ type: "window" })) c.navigate(c.url).catch(() => {});
  })());
});

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/media/")) return; // network only
  const scope = new URL(self.registration.scope);
  const key = req.mode === "navigate" ? new URL("./", scope).href : req.url;
  e.respondWith(caches.open(VERSION).then((c) => c.match(key, { ignoreSearch: req.mode === "navigate" })).then((hit) => hit || fetch(req)));
});
