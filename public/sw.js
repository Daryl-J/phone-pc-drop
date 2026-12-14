const SHELL_CACHE = "desktop-drop-shell-v5";
const SHARE_DB_NAME = "desktop-drop-share-v1";
const SHARE_STORE_NAME = "pending";
const SHARE_LATEST_KEY = "latest";

const SHELL_ASSETS = [
  "/",
  "/styles.css",
  "/app.js",
  "/uploader.js",
  "/inbox.js",
  "/manifest.webmanifest",
  "/icon.svg",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/icon-512.png",
];

function savePendingShare(payload) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      resolve(false);
      return;
    }
    const req = indexedDB.open(SHARE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME);
      }
    };
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(SHARE_STORE_NAME, "readwrite");
      const store = tx.objectStore(SHARE_STORE_NAME);
      store.put(payload, SHARE_LATEST_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error("IndexedDB write failed"));
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error || new Error("IndexedDB write aborted"));
      };
    };
  });
}

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const titleVal = formData.get("title");
    const textVal = formData.get("text");
    const urlVal = formData.get("url");
    const mediaEntries = formData.getAll("media").filter(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.arrayBuffer === "function" &&
        Number(entry.size) > 0,
    );

    await savePendingShare({
      title: typeof titleVal === "string" ? titleVal : "",
      text: typeof textVal === "string" ? textVal : "",
      url: typeof urlVal === "string" ? urlVal : "",
      files: mediaEntries,
      createdAt: Date.now(),
    });
  } catch {
    // Redirect cleanly to home even if share parsing fails
  }

  return Response.redirect(new URL("/?shared=1", self.location.origin).href, 303);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== SHELL_CACHE)
            .map((staleKey) => caches.delete(staleKey)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // Pass through Android native WebViewClient share byte-slice streams without SW interception
  if (url.pathname.startsWith("/__android_share/")) {
    return;
  }

  // Strictly network-only for update manifests and APK downloads
  if (url.pathname === "/app-update.json" || url.pathname.startsWith("/downloads/")) {
    return;
  }

  // Strictly network-only for all API endpoints (including download & download-ticket); never touch CacheStorage
  if (url.pathname.startsWith("/api/")) {
    return;
  }

  if (request.method === "POST" && url.pathname === "/share-target") {
    event.respondWith(handleShareTarget(request));
    return;
  }

  if (request.method !== "GET") {
    return;
  }

  if (request.mode === "navigate") {
    const fetchAndCache = fetch(request).then((response) => {
      let cacheWrite = Promise.resolve();
      if (
        response &&
        response.ok &&
        response.type === "basic" &&
        !response.redirected
      ) {
        const copy = response.clone();
        cacheWrite = caches
          .open(SHELL_CACHE)
          .then((cache) => cache.put("/", copy))
          .catch(() => {});
      }
      return { response, cacheWrite };
    });

    event.waitUntil(
      fetchAndCache.then(({ cacheWrite }) => cacheWrite).catch(() => {}),
    );
    event.respondWith(
      fetchAndCache
        .then(({ response }) => response)
        .catch(async () => (await caches.match("/")) || Response.error()),
    );
    return;
  }

  if (!SHELL_ASSETS.includes(url.pathname)) {
    return;
  }

  const cachePromise = caches.open(SHELL_CACHE);
  let cacheWritePromise = Promise.resolve();
  const networkPromise = fetch(request).then((response) => {
    if (
      response &&
      response.ok &&
      response.type === "basic" &&
      !response.redirected
    ) {
      const copy = response.clone();
      cacheWritePromise = cachePromise
        .then((cache) => cache.put(request, copy))
        .catch(() => {});
    }
    return response;
  });

  event.waitUntil(
    networkPromise.then(() => cacheWritePromise).catch(() => {}),
  );
  event.respondWith(
    cachePromise.then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) {
        return cached;
      }
      try {
        return await networkPromise;
      } catch {
        return Response.error();
      }
    }),
  );
});
