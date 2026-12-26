const CACHE_NAME = "crivo-shell-v34";
const ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/favicon.ico",
  "./icons/apple-touch-icon.png",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./src/app.js",
  "./src/utils/email-parser.js",
  "./src/utils/pdf-extractor.js",
  "./src/utils/sugestao-arquivamento.js",
  "./src/utils/mp-resolver.js",
  "./src/data/mp-competencia.json",
  "./src/config/prompt.js",
  "./src/storage/db.js",
  "./src/storage/crypto.js",
  "./src/storage/share-package.js",
  "./src/storage/network-tree.js",
  "./src/workers/crypto-search.worker.js",
  "./src/ai/gemini-client.js",
  "./src/validators/guardrails.js",
  "./src/ui/styles.css",
  "./src/ui/checklist.js",
  "./src/ui/drafts-editor.js",
  "./tests/fixtures-anonimizadas.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.hostname.includes("generativelanguage.googleapis.com")) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  const isAppShell =
    event.request.mode === "navigate" ||
    /\.(html|js|css|json)$/i.test(url.pathname);

  if (isAppShell) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          return response;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
