// Harness dashboard service worker: makes the page installable and shows the last loaded page when the PC is
// unreachable. Everything is fetched live first (the dashboard is live data); the cache is only a fallback.
const CACHE = "harness-v11";
const SHELL = ["/", "/manifest.webmanifest", "/icons/icon-192.png?v=10", "/icons/icon.svg?v=10", "/mascot.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return; // live data: network only
  // Give up on the network after 5 s for the page itself, so the app still opens quickly when the PC is off.
  e.respondWith(
    fetch(e.request, e.request.mode === "navigate" ? { signal: AbortSignal.timeout(5000) } : {})
      .then((r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((m) => m ?? caches.match("/")))
  );
});
