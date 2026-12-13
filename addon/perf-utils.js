import {SWR_STALE_MS} from "./cache.js";

/**
 * Returns a deterministic fingerprint of Popup sobjectsList entries for SWR diffing.
 */
export function getPopupSobjectsSignature(list) {
  if (!Array.isArray(list)) {
    return "";
  }
  return list.length + "\n" + list
    .map(item => {
      let name = (item && item.name) || "";
      let label = (item && item.label) || "";
      let keyPrefix = (item && item.keyPrefix) || "";
      let apis = item && Array.isArray(item.availableApis) ? item.availableApis.join(",") : "";
      return `${name}|${label}|${keyPrefix}|${apis}`;
    })
    .join("\n");
}

/**
 * Loads Popup sobjectsList with Stale-While-Revalidate caching.
 */
export async function loadSobjectsWithSWR({
  cacheKey,
  staleMs = SWR_STALE_MS,
  getCacheEntry,
  setCache,
  fetchFreshList,
  onData,
  onError
}) {
  let cached = null;
  if (cacheKey && getCacheEntry) {
    try {
      cached = await getCacheEntry(cacheKey, staleMs);
    } catch {
      cached = null;
    }
  }

  const hasCached = !!(cached && Array.isArray(cached.data) && cached.data.length > 0);
  if (hasCached) {
    if (onData) {
      onData(cached.data, {fromCache: true, done: true});
    }
    if (!cached.isStale) {
      return;
    }
  }

  const onPartial = partialList => {
    if (!hasCached && onData) {
      onData(partialList, {fromCache: false, done: false});
    }
  };

  try {
    const fresh = await fetchFreshList({hasCached, onPartial});
    if (Array.isArray(fresh) && fresh.length > 0) {
      if (cacheKey && setCache) {
        try {
          await setCache(cacheKey, fresh);
        } catch {
          // Cache write failures should not prevent rendering fresh results.
        }
      }
      if (!hasCached || getPopupSobjectsSignature(fresh) !== getPopupSobjectsSignature(cached.data)) {
        if (onData) {
          onData(fresh, {fromCache: false, done: true});
        }
      }
    } else if (!hasCached && onData) {
      onData([], {fromCache: false, done: true});
    }
  } catch (err) {
    if (!hasCached && onError) {
      onError(err);
    }
  }
}

/**
 * Creates a debouncer that delays invoking `fn` until `delayMs` ms have elapsed
 * since the last `trigger()` call, with `flush()` for immediate execution and `cancel()`.
 */
export function createDebouncer(fn, delayMs) {
  let timer = null;

  function cancel() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function trigger(...args) {
    cancel();
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, delayMs);
  }

  function flush(...args) {
    cancel();
    fn(...args);
  }

  return {trigger, flush, cancel};
}

/**
 * Creates a leading+trailing throttler: executes the first `trigger()` immediately,
 * coalesces subsequent calls within `intervalMs` into one trailing call with latest args,
 * and supports `cancel()` to clear any pending trailing timer and reset `lastRun`.
 */
export function createThrottler(fn, intervalMs) {
  let lastRun = 0;
  let timer = null;
  let pendingArgs = null;

  function cancel() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pendingArgs = null;
    lastRun = 0;
  }

  function trigger(...args) {
    const now = Date.now();
    const remaining = lastRun === 0 ? 0 : intervalMs - (now - lastRun);
    if (remaining <= 0) {
      cancel();
      lastRun = now;
      fn(...args);
      return;
    }
    pendingArgs = args;
    if (timer === null) {
      timer = setTimeout(() => {
        timer = null;
        const latestArgs = pendingArgs;
        pendingArgs = null;
        lastRun = Date.now();
        fn(...latestArgs);
      }, remaining);
    }
  }

  return {trigger, cancel};
}

/**
 * Returns the next input state value when `nextPropValue` (normalized to string)
 * differs from `currentStateValue`, or `null` when no state update is needed.
 */
export function syncControlledInputState(nextPropValue, currentStateValue) {
  const nextValue = nextPropValue || "";
  return nextValue !== currentStateValue ? nextValue : null;
}

/**
 * Validates whether `value` is a syntactically valid 15-character alphanumeric
 * or 18-character checksummed Salesforce record ID.
 */
export function isSalesforceId(value) {
  if (typeof value != "string") {
    return false;
  }
  if (value.startsWith("000")) {
    return false;
  }
  if (/^[a-zA-Z0-9]{18}$/.test(value)) {
    let checksum = "";
    for (let chunk = 0; chunk < 3; chunk++) {
      let bits = 0;
      for (let i = 0; i < 5; i++) {
        let c = value[(chunk * 5) + i];
        if (c >= "A" && c <= "Z") {
          bits += 1 << i;
        }
      }
      checksum += "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"[bits];
    }
    return value.substring(15) == checksum;
  }
  return /^[a-zA-Z0-9]{15}$/.test(value);
}

/**
 * Builds the default Data Export SOQL query for `contextSobject`, appending a
 * `WHERE Id = '...'` filter only when `contextRecordId` is a valid Salesforce ID.
 */
export function buildContextExportQuery(contextSobject, contextRecordId) {
  let query = "SELECT Id FROM " + contextSobject;
  if (contextRecordId && isSalesforceId(contextRecordId)) {
    query += " WHERE Id = '" + contextRecordId.replace(/([\\'])/g, "\\$1") + "'";
  }
  return query;
}

/**
 * Marks unknown or errored columns in `importTable` as skipped, returning `true`
 * when the table exists (guarding against null `importTable` on invalid/empty input).
 */
export function skipUnknownColumns(importTable) {
  if (!importTable || !Array.isArray(importTable.header)) {
    return false;
  }
  for (let column of importTable.header) {
    if (column.columnUnknownField() || column.columnError()) {
      column.columnSkip();
    }
  }
  return true;
}
