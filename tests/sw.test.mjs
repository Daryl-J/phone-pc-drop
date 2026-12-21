import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

const SW_SOURCE = readFileSync(
  path.resolve(import.meta.dirname, "../public/sw.js"),
  "utf8",
);

function createFakeIndexedDb() {
  const databases = new Map();

  function open(dbName) {
    const req = {
      result: null,
      error: null,
      onupgradeneeded: null,
      onsuccess: null,
      onerror: null,
    };

    queueMicrotask(() => {
      let isNew = false;
      if (!databases.has(dbName)) {
        databases.set(dbName, new Map());
        isNew = true;
      }
      const storesMap = databases.get(dbName);
      const db = {
        objectStoreNames: {
          contains(name) {
            return storesMap.has(name);
          },
        },
        createObjectStore(name) {
          if (!storesMap.has(name)) {
            storesMap.set(name, new Map());
          }
          return {};
        },
        transaction(storeName) {
          const storeData = storesMap.get(storeName) || new Map();
          const tx = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore() {
              return {
                put(value, key) {
                  storeData.set(key, value);
                  queueMicrotask(() => tx.oncomplete?.());
                  return {};
                },
                get(key) {
                  const getReq = { result: storeData.get(key), onsuccess: null };
                  queueMicrotask(() => getReq.onsuccess?.());
                  return getReq;
                },
                delete(key) {
                  storeData.delete(key);
                  return {};
                },
              };
            },
          };
          return tx;
        },
        close() {},
      };
      req.result = db;
      if (isNew && typeof req.onupgradeneeded === "function") {
        req.onupgradeneeded();
      }
      req.onsuccess?.();
    });

    return req;
  }

  return { databases, open };
}

function createSwHarness({ fetchImpl, initialCaches = {} } = {}) {
  const listeners = new Map();
  const cacheStores = new Map();
  const indexedDB = createFakeIndexedDb();

  for (const [cacheName, entries] of Object.entries(initialCaches)) {
    cacheStores.set(cacheName, new Map(Object.entries(entries)));
  }

  function makeCacheObj(store) {
    return {
      async addAll(urls) {
        for (const u of urls) {
          const res = await fetchImpl(u);
          store.set(u, res);
        }
      },
      async put(req, res) {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        store.set(key, res);
      },
      async match(req) {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        return store.get(key);
      },
    };
  }

  const caches = {
    async open(name) {
      if (!cacheStores.has(name)) {
        cacheStores.set(name, new Map());
      }
      return makeCacheObj(cacheStores.get(name));
    },
    async keys() {
      return Array.from(cacheStores.keys());
    },
    async delete(name) {
      return cacheStores.delete(name);
    },
    async match(req) {
      const key = typeof req === "string" ? req : new URL(req.url).pathname;
      for (const store of cacheStores.values()) {
        if (store.has(key)) {
          return store.get(key);
        }
      }
      return undefined;
    },
  };

  const self = {
    location: { origin: "https://drop.example.com" },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    async skipWaiting() {},
    clients: {
      async claim() {},
    },
  };

  const context = {
    self,
    caches,
    indexedDB,
    fetch: fetchImpl,
    URL,
    Response,
    Promise,
  };
  vm.runInNewContext(SW_SOURCE, context);

  return {
    cacheStores,
    indexedDB,
    async triggerLifecycle(type) {
      const handler = listeners.get(type);
      const waitPromises = [];
      handler({
        waitUntil(p) {
          waitPromises.push(Promise.resolve(p));
        },
      });
      await Promise.all(waitPromises);
    },
    async dispatchFetch({ url, method = "GET", mode = "cors", formData } = {}) {
      const handler = listeners.get("fetch");
      const waitUntilPromises = [];
      let responsePromise = null;
      let eventActive = true;

      const event = {
        request: {
          url,
          method,
          mode,
          async formData() {
            if (typeof formData === "function") {
              return formData();
            }
            return formData;
          },
        },
        waitUntil(p) {
          assert.equal(
            eventActive,
            true,
            "event.waitUntil must be called synchronously inside fetch handler",
          );
          waitUntilPromises.push(Promise.resolve(p));
        },
        respondWith(p) {
          responsePromise = Promise.resolve(p);
        },
      };

      handler(event);
      eventActive = false;

      const response = responsePromise ? await responsePromise : null;
      return {
        response,
        waitUntilCount: waitUntilPromises.length,
        async settleBackground() {
          await Promise.all(waitUntilPromises);
        },
      };
    },
  };
}

function makeFakeBasicResponse(body, { status = 200, redirected = false, type = "basic" } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    type,
    redirected,
    async text() {
      return body;
    },
    clone() {
      return makeFakeBasicResponse(body, { status, redirected, type });
    },
  };
}

test("sw.js uses desktop-drop-shell-v7, includes /inbox.js, excludes /index.html, caches PNG icons, and registers event.waitUntil synchronously", async () => {
  const fetchedUrls = [];
  let failNetwork = false;
  let versionCounter = 1;
  let nextRedirected = false;

  const harness = createSwHarness({
    initialCaches: {
      "desktop-drop-shell-v6": { "/": makeFakeBasicResponse("stale") },
    },
    fetchImpl: async (input) => {
      const urlStr = typeof input === "string" ? input : input.url;
      fetchedUrls.push(urlStr);
      if (failNetwork) {
        throw new Error("Offline");
      }
      if (nextRedirected) {
        nextRedirected = false;
        return makeFakeBasicResponse("redirected-body", { redirected: true });
      }
      return makeFakeBasicResponse(`body:${urlStr}:v${versionCounter}`);
    },
  });

  await harness.triggerLifecycle("install");
  assert.equal(harness.cacheStores.has("desktop-drop-shell-v7"), true);
  const v7Cache = harness.cacheStores.get("desktop-drop-shell-v7");
  assert.equal(v7Cache.has("/"), true);
  assert.equal(v7Cache.has("/index.html"), false);
  assert.equal(v7Cache.has("/app.js"), true);
  assert.equal(v7Cache.has("/inbox.js"), true);
  assert.equal(v7Cache.has("/icon-192.png"), true);
  assert.equal(v7Cache.has("/icon-512.png"), true);

  await harness.triggerLifecycle("activate");
  assert.equal(harness.cacheStores.has("desktop-drop-shell-v6"), false);

  // Navigation fetch wraps background cache.put("/", copy) in event.waitUntil
  versionCounter = 2;
  const navDispatch = await harness.dispatchFetch({
    url: "https://drop.example.com/",
    mode: "navigate",
  });
  assert.equal(navDispatch.waitUntilCount, 1);
  assert.equal(await navDispatch.response.text(), "body:https://drop.example.com/:v2");
  await navDispatch.settleBackground();
  assert.equal(await v7Cache.get("/").text(), "body:https://drop.example.com/:v2");

  // Redirected navigation responses must not overwrite cached "/"
  nextRedirected = true;
  const redirDispatch = await harness.dispatchFetch({
    url: "https://drop.example.com/index.html",
    mode: "navigate",
  });
  assert.equal(await redirDispatch.response.text(), "redirected-body");
  await redirDispatch.settleBackground();
  assert.equal(await v7Cache.get("/").text(), "body:https://drop.example.com/:v2");

  // Stale-while-revalidate asset returns cached response immediately and updates cache inside event.waitUntil
  versionCounter = 3;
  const assetDispatch = await harness.dispatchFetch({
    url: "https://drop.example.com/app.js",
    mode: "cors",
  });
  assert.equal(assetDispatch.waitUntilCount, 1);
  assert.equal(await assetDispatch.response.text(), "body:/app.js:v1");
  await assetDispatch.settleBackground();
  assert.equal(
    await v7Cache.get("/app.js").text(),
    "body:https://drop.example.com/app.js:v3",
  );

  // Offline navigation falls back to cached "/"
  failNetwork = true;
  const offlineNav = await harness.dispatchFetch({
    url: "https://drop.example.com/",
    mode: "navigate",
  });
  assert.equal(await offlineNav.response.text(), "body:https://drop.example.com/:v2");
  await offlineNav.settleBackground();
});

test("sw.js intercepts POST /share-target, saves payload to IndexedDB, and redirects 303 -> /?shared=1", async () => {
  const harness = createSwHarness({
    fetchImpl: async () => makeFakeBasicResponse("ok"),
  });

  const sharedForm = new FormData();
  sharedForm.append("title", "极简桌面视频");
  sharedForm.append("text", "看看这个作品 https://v.douyin.com/iAbC123/");
  sharedForm.append("url", "https://v.douyin.com/iAbC123/");
  sharedForm.append(
    "media",
    new File([new Uint8Array([1, 2, 3, 4])], "clip.mp4", { type: "video/mp4" }),
  );
  sharedForm.append(
    "media",
    new File([new Uint8Array([5, 6, 7])], "shot.jpg", { type: "image/jpeg" }),
  );

  const shareDispatch = await harness.dispatchFetch({
    url: "https://drop.example.com/share-target",
    method: "POST",
    mode: "navigate",
    formData: sharedForm,
  });

  assert.ok(shareDispatch.response, "POST /share-target must call respondWith");
  assert.equal(shareDispatch.response.status, 303);
  const locationUrl = new URL(shareDispatch.response.headers.get("location"));
  assert.equal(`${locationUrl.pathname}${locationUrl.search}`, "/?shared=1");

  const shareDb = harness.indexedDB.databases.get("desktop-drop-share-v1");
  assert.ok(shareDb, "IndexedDB desktop-drop-share-v1 should be opened");
  const pendingStore = shareDb.get("pending");
  assert.ok(pendingStore, "Object store 'pending' should exist");
  const saved = pendingStore.get("latest");
  assert.ok(saved, "Key 'latest' should be stored");
  assert.equal(saved.title, "极简桌面视频");
  assert.equal(saved.text, "看看这个作品 https://v.douyin.com/iAbC123/");
  assert.equal(saved.url, "https://v.douyin.com/iAbC123/");
  assert.equal(saved.files.length, 2);
  assert.equal(saved.files[0].name, "clip.mp4");
  assert.equal(saved.files[1].name, "shot.jpg");
});

test("sw.js passes through /__android_share/* requests untouched without respondWith or cache access", async () => {
  let fetchCalled = 0;
  const harness = createSwHarness({
    fetchImpl: async () => {
      fetchCalled += 1;
      return makeFakeBasicResponse("unexpected");
    },
  });

  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    const dispatched = await harness.dispatchFetch({
      url: "https://drop.example.com/__android_share/abcdef0123456789/0?start=0&end=8388608",
      method,
      mode: "cors",
    });
    assert.equal(dispatched.response, null, `${method} /__android_share/ must not call respondWith`);
    assert.equal(dispatched.waitUntilCount, 0);
  }
  assert.equal(fetchCalled, 0);
});

test("sw.js passes through /api/* endpoints including /api/items/123/download?dt=abc strictly network-only", async () => {
  let fetchCalled = 0;
  const harness = createSwHarness({
    fetchImpl: async () => {
      fetchCalled += 1;
      return makeFakeBasicResponse("unexpected");
    },
  });

  const apiCases = [
    { url: "https://drop.example.com/api/items/123/download?dt=abc", method: "GET", mode: "navigate" },
    { url: "https://drop.example.com/api/items/123/download?dt=abc&inline=1", method: "GET", mode: "cors" },
    { url: "https://drop.example.com/api/items/123/download-ticket", method: "POST", mode: "cors" },
    { url: "https://drop.example.com/api/queue?direction=pc_to_phone", method: "GET", mode: "cors" },
    { url: "https://drop.example.com/api/items/123/ack", method: "POST", mode: "cors" },
  ];

  for (const tc of apiCases) {
    const dispatched = await harness.dispatchFetch(tc);
    assert.equal(dispatched.response, null, `${tc.method} ${tc.url} must not call respondWith`);
    assert.equal(dispatched.waitUntilCount, 0);
  }
  assert.equal(fetchCalled, 0);
});

test("sw.js passes through /app-update.json and /downloads/* strictly network-only", async () => {
  let fetchCalled = 0;
  const harness = createSwHarness({
    fetchImpl: async () => {
      fetchCalled += 1;
      return makeFakeBasicResponse("unexpected");
    },
  });

  for (const url of [
    "https://drop.example.com/app-update.json",
    "https://drop.example.com/app-update.json?t=12345",
    "https://drop.example.com/downloads/desktop-drop.apk",
  ]) {
    const dispatched = await harness.dispatchFetch({ url, method: "GET", mode: "cors" });
    assert.equal(dispatched.response, null, `${url} must not call respondWith`);
    assert.equal(dispatched.waitUntilCount, 0);
  }
  assert.equal(fetchCalled, 0);
});
