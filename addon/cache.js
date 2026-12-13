// Persistent cache for metadata that is expensive to (re)fetch from the Salesforce API
// (describeGlobal, describeSobject, flow dependencies, ...).
// Uses browser.storage.local / chrome.storage.local when available (larger quota than
// localStorage), and falls back to localStorage otherwise (e.g. if the "storage"
// permission is ever missing). Both backends are exposed behind the same async API.

const CACHE_PREFIX = "sfInspectorCache_";
const DEFAULT_TTL_HOURS = 24;
const DESCRIBE_INDEX_KEY = "_describeIndex";

export const SWR_STALE_MS = 5 * 60 * 1000;

function getCurrentBrowser() {
  if (typeof browser !== "undefined") {
    return browser;
  }
  if (typeof chrome !== "undefined") {
    return chrome;
  }
  return null;
}

function hasStorageLocal() {
  let currentBrowser = getCurrentBrowser();
  return !!(currentBrowser && currentBrowser.storage && currentBrowser.storage.local);
}

function getTtlMs() {
  let hours = parseFloat(localStorage.getItem("cacheTTLHours"));
  if (!hours || hours <= 0) {
    hours = DEFAULT_TTL_HOURS;
  }
  return hours * 60 * 60 * 1000;
}

async function storageGet(fullKey) {
  if (hasStorageLocal()) {
    let res = await getCurrentBrowser().storage.local.get(fullKey);
    return res[fullKey];
  }
  let raw = localStorage.getItem(fullKey);
  return raw == null ? undefined : JSON.parse(raw);
}

async function storageSet(fullKey, value) {
  if (hasStorageLocal()) {
    await getCurrentBrowser().storage.local.set({[fullKey]: value});
    return;
  }
  localStorage.setItem(fullKey, JSON.stringify(value));
}

async function storageRemove(fullKey) {
  if (hasStorageLocal()) {
    await getCurrentBrowser().storage.local.remove(fullKey);
    return;
  }
  localStorage.removeItem(fullKey);
}

async function storageRemoveByFullPrefix(fullPrefix) {
  if (hasStorageLocal()) {
    let currentBrowser = getCurrentBrowser();
    let all = await currentBrowser.storage.local.get(null);
    let keys = Object.keys(all).filter(k => k.startsWith(fullPrefix));
    if (keys.length > 0) {
      await currentBrowser.storage.local.remove(keys);
    }
    return;
  }
  let keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    let key = localStorage.key(i);
    if (key && key.startsWith(fullPrefix)) {
      keys.push(key);
    }
  }
  keys.forEach(key => localStorage.removeItem(key));
}

async function storageRemoveAllCacheKeys() {
  await storageRemoveByFullPrefix(CACHE_PREFIX);
}

// Returns {data, timestamp, isStale} for `key`, or null if missing, unreadable, or expired.
export async function getCacheEntry(key, staleAfterMs = SWR_STALE_MS) {
  let entry;
  try {
    entry = await storageGet(CACHE_PREFIX + key);
  } catch (e) {
    console.warn("[SFInspector] cache read failed for " + key, e);
    return null;
  }
  if (!entry) {
    return null;
  }
  if (typeof entry !== "object" || typeof entry.timestamp !== "number" || !Number.isFinite(entry.timestamp)) {
    await removeCache(key);
    return null;
  }
  let ttlMs = getTtlMs();
  let ageMs = Date.now() - entry.timestamp;
  if (ageMs > ttlMs) {
    await removeCache(key);
    return null;
  }
  let effectiveStaleMs = Math.min(staleAfterMs, ttlMs);
  return {
    data: entry.data,
    timestamp: entry.timestamp,
    isStale: effectiveStaleMs > 0 && ageMs > effectiveStaleMs
  };
}

// Returns the cached value for `key`, or undefined if missing or expired.
export async function getCache(key) {
  let entry = await getCacheEntry(key, 0);
  return entry ? entry.data : undefined;
}

// Like getCache, but never expires/deletes the entry. For caches that track their own
// freshness (e.g. a "last synced at" field used to fetch only what changed since then),
// where losing the previous value on expiry would defeat the delta sync.
export async function getCacheRaw(key) {
  try {
    let entry = await storageGet(CACHE_PREFIX + key);
    return entry ? entry.data : undefined;
  } catch (e) {
    console.warn("[SFInspector] cache read failed for " + key, e);
    return undefined;
  }
}

export async function setCache(key, data) {
  try {
    await storageSet(CACHE_PREFIX + key, {data, timestamp: Date.now()});
  } catch (e) {
    console.warn("[SFInspector] cache write failed for " + key, e);
  }
}

export async function removeCache(key) {
  try {
    await storageRemove(CACHE_PREFIX + key);
  } catch (e) {
    console.warn("[SFInspector] cache remove failed for " + key, e);
  }
}

let boundedCacheQueue = Promise.resolve();

function withBoundedCacheLock(fn) {
  let run = boundedCacheQueue.then(fn, fn);
  boundedCacheQueue = run.catch(() => {});
  return run;
}

// Writes `data` under `key` while bounding the LRU set tracked in `_describeIndex`
// by entry count and total approximate UTF-16 byte size, surviving storage quota errors.
export async function setBoundedCache(key, data, {maxEntries = 25, maxBytes = 4 * 1024 * 1024} = {}) {
  let serialized = JSON.stringify(data);
  let approxBytes = (serialized ? serialized.length : 0) * 2;
  if (approxBytes > maxBytes) {
    console.warn("[SFInspector] cache entry exceeds maxBytes for " + key);
    return;
  }

  await withBoundedCacheLock(async () => {
    let index;
    try {
      index = await storageGet(CACHE_PREFIX + DESCRIBE_INDEX_KEY);
    } catch (e) {
      index = [];
    }
    if (!Array.isArray(index)) {
      index = [];
    }
    index = index.filter(item => item && item.key !== key);
    let totalBytes = index.reduce((sum, item) => sum + (item.approxBytes || 0), 0);

    while (index.length > 0 && (index.length >= maxEntries || totalBytes + approxBytes > maxBytes)) {
      let evicted = index.shift();
      totalBytes -= evicted.approxBytes || 0;
      await removeCache(evicted.key);
    }
    if (maxEntries <= 0) {
      try {
        await storageSet(CACHE_PREFIX + DESCRIBE_INDEX_KEY, index);
      } catch (e) {
        console.warn("[SFInspector] cache index write failed", e);
      }
      return;
    }

    let now = Date.now();
    let entry = {data, timestamp: now};
    let wroteData = false;
    try {
      await storageSet(CACHE_PREFIX + key, entry);
      wroteData = true;
    } catch (e) {
      if (index.length > 0) {
        let oldest = index.shift();
        await removeCache(oldest.key);
        try {
          await storageSet(CACHE_PREFIX + key, entry);
          wroteData = true;
        } catch (retryErr) {
          console.warn("[SFInspector] bounded cache write failed after eviction for " + key, retryErr);
        }
      } else {
        console.warn("[SFInspector] bounded cache write failed for " + key, e);
      }
    }

    if (wroteData) {
      index.push({key, approxBytes, lastAccessed: now});
    }
    try {
      await storageSet(CACHE_PREFIX + DESCRIBE_INDEX_KEY, index);
    } catch (e) {
      console.warn("[SFInspector] cache index write failed", e);
    }
  });
}

export async function removeCacheByPrefix(prefix) {
  await withBoundedCacheLock(async () => {
    try {
      await storageRemoveByFullPrefix(CACHE_PREFIX + prefix);
      let index = await storageGet(CACHE_PREFIX + DESCRIBE_INDEX_KEY);
      if (Array.isArray(index)) {
        let filtered = index.filter(item => item && item.key && !item.key.startsWith(prefix));
        if (filtered.length !== index.length) {
          await storageSet(CACHE_PREFIX + DESCRIBE_INDEX_KEY, filtered);
        }
      }
    } catch (e) {
      console.warn("[SFInspector] cache prefix remove failed for " + prefix, e);
    }
  });
}

// Clears every cache entry, for every org, regardless of which backend stored it.
export async function clearAllCache() {
  await withBoundedCacheLock(async () => {
    await storageRemoveAllCacheKeys();
  });
}
