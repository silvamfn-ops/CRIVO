const CACHE_NAME = "crivo-shell-v12";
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
  "./src/config/prompt.js",
  "./src/storage/db.js",
  "./src/storage/crypto.js",
  "./src/storage/share-package.js",
  "./src/storage/network-tree.js",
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
  const url = new URL(event.request.url);
  if (url.hostname.includes("generativelanguage.googleapis.com")) {
    return;
  }
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
