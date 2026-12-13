import test from "node:test";
import assert from "node:assert/strict";
import {
  SWR_STALE_MS,
  clearAllCache,
  getCache,
  getCacheEntry,
  setBoundedCache,
  removeCacheByPrefix
} from "../addon/cache.js";

function createMockLocalStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    get length() {
      return store.size;
    },
    key(index) {
      return Array.from(store.keys())[index] ?? null;
    },
    clear() {
      store.clear();
    }
  };
}

function createMockChromeStorageLocal() {
  const store = new Map();
  return {
    store,
    api: {
      async get(keys) {
        if (keys == null) {
          return Object.fromEntries(store.entries());
        }
        if (typeof keys === "string") {
          return store.has(keys) ? {[keys]: store.get(keys)} : {};
        }
        if (Array.isArray(keys)) {
          const out = {};
          for (const k of keys) {
            if (store.has(k)) {
              out[k] = store.get(k);
            }
          }
          return out;
        }
        return {};
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          store.set(k, v);
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) {
          store.delete(k);
        }
      }
    }
  };
}

function setupEnvironment() {
  const localStorageMock = createMockLocalStorage();
  const chromeStorageMock = createMockChromeStorageLocal();
  globalThis.localStorage = localStorageMock;
  globalThis.chrome = {
    storage: {
      local: chromeStorageMock.api
    }
  };
  return {localStorageMock, chromeStorageMock};
}

test("getCacheEntry returns fresh, stale, and null on TTL expiry", async () => {
  const {localStorageMock, chromeStorageMock} = setupEnvironment();
  assert.equal(SWR_STALE_MS, 5 * 60 * 1000);

  assert.equal(await getCacheEntry("missingKey"), null);

  const now = Date.now();
  chromeStorageMock.store.set("sfInspectorCache_freshKey", {
    data: {sobjects: ["Account"]},
    timestamp: now - 60 * 1000
  });
  const fresh = await getCacheEntry("freshKey", SWR_STALE_MS);
  assert.equal(fresh.isStale, false);
  assert.deepEqual(fresh.data, {sobjects: ["Account"]});
  assert.equal(typeof fresh.timestamp, "number");

  localStorageMock.setItem("cacheTTLHours", "24");
  chromeStorageMock.store.set("sfInspectorCache_staleKey", {
    data: {sobjects: ["Contact"]},
    timestamp: now - 10 * 60 * 1000
  });
  const stale = await getCacheEntry("staleKey");
  assert.equal(stale.isStale, true);
  assert.deepEqual(stale.data, {sobjects: ["Contact"]});
  assert.deepEqual(await getCache("staleKey"), {sobjects: ["Contact"]});

  localStorageMock.setItem("cacheTTLHours", "0.05");
  const expired = await getCacheEntry("staleKey");
  assert.equal(expired, null);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_staleKey"), false);
  assert.equal(await getCache("staleKey"), undefined);
});

test("setBoundedCache enforces maxEntries and maxBytes via LRU eviction and survives quota error", async () => {
  const {chromeStorageMock} = setupEnvironment();

  await setBoundedCache("k1", {name: "one"}, {maxEntries: 2});
  await setBoundedCache("k2", {name: "two"}, {maxEntries: 2});
  await setBoundedCache("k1", {name: "one-touched"}, {maxEntries: 2});
  await setBoundedCache("k3", {name: "three"}, {maxEntries: 2});

  assert.equal(chromeStorageMock.store.has("sfInspectorCache_k2"), false);
  assert.deepEqual(chromeStorageMock.store.get("sfInspectorCache_k1").data, {name: "one-touched"});
  assert.deepEqual(chromeStorageMock.store.get("sfInspectorCache_k3").data, {name: "three"});
  const indexAfterEntries = chromeStorageMock.store.get("sfInspectorCache__describeIndex");
  assert.deepEqual(indexAfterEntries.map(e => e.key), ["k1", "k3"]);

  chromeStorageMock.store.clear();
  const payloadA = {v: "aaaaaaaaaa"};
  const payloadB = {v: "bbbbbbbbbb"};
  const payloadC = {v: "cccccccccc"};
  const itemBytes = JSON.stringify(payloadA).length * 2;
  await setBoundedCache("b1", payloadA, {maxBytes: itemBytes * 2});
  await setBoundedCache("b2", payloadB, {maxBytes: itemBytes * 2});
  await setBoundedCache("b3", payloadC, {maxBytes: itemBytes * 2});

  assert.equal(chromeStorageMock.store.has("sfInspectorCache_b1"), false);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_b2"), true);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_b3"), true);
  const indexAfterBytes = chromeStorageMock.store.get("sfInspectorCache__describeIndex");
  const totalBytes = indexAfterBytes.reduce((sum, item) => sum + item.approxBytes, 0);
  assert.ok(totalBytes <= itemBytes * 2);

  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    await setBoundedCache("oversized", {v: "x".repeat(200)}, {maxBytes: 100});
  } finally {
    console.warn = origWarn;
  }
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_oversized"), false);
  assert.equal(warnings.length, 1);

  chromeStorageMock.store.clear();
  await setBoundedCache("q1", {v: 1});
  await setBoundedCache("q2", {v: 2});

  const origSet = chromeStorageMock.api.set;
  let shouldFailOnce = true;
  chromeStorageMock.api.set = async items => {
    if (shouldFailOnce && Object.prototype.hasOwnProperty.call(items, "sfInspectorCache_q3")) {
      shouldFailOnce = false;
      throw new Error("QUOTA_BYTES quota exceeded");
    }
    return origSet(items);
  };

  await setBoundedCache("q3", {v: 3});
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_q1"), false);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_q2"), true);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_q3"), true);
  assert.deepEqual(
    chromeStorageMock.store.get("sfInspectorCache__describeIndex").map(e => e.key),
    ["q2", "q3"]
  );

  chromeStorageMock.api.set = async items => {
    if (Object.prototype.hasOwnProperty.call(items, "sfInspectorCache_q4")) {
      throw new Error("QUOTA_BYTES quota exceeded");
    }
    return origSet(items);
  };
  const retryWarnings = [];
  console.warn = (...args) => retryWarnings.push(args);
  try {
    await setBoundedCache("q4", {v: 4});
  } finally {
    console.warn = origWarn;
  }
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_q2"), false);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_q4"), false);
  assert.equal(retryWarnings.length, 1);
  assert.deepEqual(
    chromeStorageMock.store.get("sfInspectorCache__describeIndex").map(e => e.key),
    ["q3"]
  );
});

test("removeCacheByPrefix deletes matching cache entries and updates describe index", async () => {
  const {localStorageMock, chromeStorageMock} = setupEnvironment();

  await setBoundedCache("globalDescribe_orgA_en", {org: "A1"});
  await setBoundedCache("globalDescribe_orgA_fr", {org: "A2"});
  await setBoundedCache("globalDescribe_orgB_en", {org: "B1"});

  await removeCacheByPrefix("globalDescribe_orgA_");

  assert.equal(chromeStorageMock.store.has("sfInspectorCache_globalDescribe_orgA_en"), false);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_globalDescribe_orgA_fr"), false);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_globalDescribe_orgB_en"), true);
  assert.deepEqual(
    chromeStorageMock.store.get("sfInspectorCache__describeIndex").map(e => e.key),
    ["globalDescribe_orgB_en"]
  );

  await clearAllCache();
  assert.equal(chromeStorageMock.store.size, 0);

  delete globalThis.chrome;
  await setBoundedCache("globalDescribe_orgA_ls", {org: "ALS"});
  await setBoundedCache("globalDescribe_orgB_ls", {org: "BLS"});
  await removeCacheByPrefix("globalDescribe_orgA_");
  assert.equal(localStorageMock.getItem("sfInspectorCache_globalDescribe_orgA_ls"), null);
  assert.notEqual(localStorageMock.getItem("sfInspectorCache_globalDescribe_orgB_ls"), null);
});

test("setBoundedCache serializes concurrent calls so _describeIndex preserves entries and stays bounded", async () => {
  const {chromeStorageMock} = setupEnvironment();
  const origGet = chromeStorageMock.api.get;
  const origSet = chromeStorageMock.api.set;

  chromeStorageMock.api.get = async keys => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return origGet(keys);
  };
  chromeStorageMock.api.set = async items => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return origSet(items);
  };

  await Promise.all([
    setBoundedCache("c1", {name: "Account"}, {maxEntries: 3}),
    setBoundedCache("c2", {name: "Contact"}, {maxEntries: 3}),
    setBoundedCache("c3", {name: "Opportunity"}, {maxEntries: 3}),
    setBoundedCache("c4", {name: "Case"}, {maxEntries: 3})
  ]);

  const index = chromeStorageMock.store.get("sfInspectorCache__describeIndex");
  assert.equal(index.length, 3);
  assert.deepEqual(index.map(e => e.key), ["c2", "c3", "c4"]);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_c1"), false);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_c2"), true);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_c3"), true);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_c4"), true);

  await Promise.all([
    setBoundedCache("c5", {name: "Lead"}, {maxEntries: 3}),
    removeCacheByPrefix("c"),
    setBoundedCache("d1", {name: "Task"}, {maxEntries: 3})
  ]);

  const indexAfterPrefix = chromeStorageMock.store.get("sfInspectorCache__describeIndex");
  assert.deepEqual(indexAfterPrefix.map(e => e.key), ["d1"]);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_c5"), false);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_d1"), true);
});
