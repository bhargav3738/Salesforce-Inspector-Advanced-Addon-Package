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
import {
  getPopupSobjectsSignature,
  loadSobjectsWithSWR,
  createDebouncer,
  createThrottler,
  syncControlledInputState,
  isSalesforceId,
  buildContextExportQuery,
  skipUnknownColumns
} from "../addon/perf-utils.js";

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
    runtime: {},
    storage: {
      local: chromeStorageMock.api
    }
  };
  return {localStorageMock, chromeStorageMock};
}

let dataLoadModulePromise;
function loadDataLoadModule() {
  if (!dataLoadModulePromise) {
    if (!globalThis.localStorage || !globalThis.chrome) {
      setupEnvironment();
    }
    if (!globalThis.chrome.runtime) {
      globalThis.chrome.runtime = {};
    }
    dataLoadModulePromise = Promise.all([
      import("../addon/data-load.js"),
      import("../addon/inspector.js")
    ]).then(([dataLoad, inspector]) => ({
      DescribeInfo: dataLoad.DescribeInfo,
      apiVersion: inspector.apiVersion
    }));
  }
  return dataLoadModulePromise;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

async function flushMicrotasks(ticks = 10) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out waiting for " + label)), ms);
    })
  ]).finally(() => clearTimeout(timer));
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

test("getCacheEntry treats missing, non-numeric, or non-object entries as expired and removes them", async () => {
  const {chromeStorageMock} = setupEnvironment();

  chromeStorageMock.store.set("sfInspectorCache_missingTs", {data: {ok: 1}});
  chromeStorageMock.store.set("sfInspectorCache_badTs", {data: {ok: 1}, timestamp: "bad"});
  chromeStorageMock.store.set("sfInspectorCache_nanTs", {data: {ok: 1}, timestamp: NaN});
  chromeStorageMock.store.set("sfInspectorCache_primitive", "corrupt");

  assert.equal(await getCacheEntry("missingTs"), null);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_missingTs"), false);

  assert.equal(await getCacheEntry("badTs"), null);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_badTs"), false);

  assert.equal(await getCacheEntry("nanTs"), null);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_nanTs"), false);

  assert.equal(await getCacheEntry("primitive"), null);
  assert.equal(chromeStorageMock.store.has("sfInspectorCache_primitive"), false);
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

test("DescribeInfo hydrates global & sobject describe from fresh cache without spinFor or REST call", async () => {
  const {chromeStorageMock} = setupEnvironment();
  const {DescribeInfo, apiVersion} = await loadDataLoadModule();

  const globalPayload = {
    sobjects: [
      {name: "Account", label: "Account", urls: {describe: "/services/data/v" + apiVersion + "/sobjects/Account/describe"}}
    ]
  };
  const accountPayload = {
    name: "Account",
    label: "Account",
    fields: [{name: "Id", type: "id", label: "Account ID"}],
    childRelationships: []
  };
  const freshTs = Date.now() - 30 * 1000;
  chromeStorageMock.store.set("sfInspectorCache_describeGlobal_org1.my.salesforce.com_v" + apiVersion + "_data", {
    data: globalPayload,
    timestamp: freshTs
  });
  chromeStorageMock.store.set("sfInspectorCache_describeSobject_org1.my.salesforce.com_v" + apiVersion + "_data_account", {
    data: accountPayload,
    timestamp: freshTs
  });

  let spinCount = 0;
  let restCalls = 0;
  let didUpdateCount = 0;
  const conn = {
    instanceHostname: "org1.my.salesforce.com",
    rest: async url => {
      restCalls++;
      throw new Error("Unexpected REST call: " + url);
    }
  };
  const describeInfo = DescribeInfo(() => { spinCount++; }, () => { didUpdateCount++; }, conn);

  const resolvedAccount = await describeInfo.describeSobjectPromise(false, "Account");
  assert.equal(spinCount, 0);
  assert.equal(restCalls, 0);
  assert.equal(describeInfo.describeGlobal(false).globalStatus, "ready");
  assert.equal(describeInfo.describeSobject(false, "Account").sobjectStatus, "ready");
  assert.deepEqual(resolvedAccount, accountPayload);
  assert.ok(didUpdateCount >= 2);
});

test("DescribeInfo rejects cached array payload for sobjectDescribe and falls back to conn.rest", async () => {
  const {chromeStorageMock} = setupEnvironment();
  const {DescribeInfo, apiVersion} = await loadDataLoadModule();

  const accountUrl = "/services/data/v" + apiVersion + "/sobjects/Account/describe";
  const globalPayload = {
    sobjects: [
      {name: "Account", label: "Account", urls: {describe: accountUrl}}
    ]
  };
  const realAccount = {
    name: "Account",
    label: "Account",
    fields: [{name: "Id", type: "id", label: "Account ID"}],
    childRelationships: []
  };
  const freshTs = Date.now() - 30000;
  const globalKey = "sfInspectorCache_describeGlobal_org1.my.salesforce.com_v" + apiVersion + "_data";
  const sobjectKey = "sfInspectorCache_describeSobject_org1.my.salesforce.com_v" + apiVersion + "_data_account";

  chromeStorageMock.store.set(globalKey, {data: globalPayload, timestamp: freshTs});
  chromeStorageMock.store.set(sobjectKey, {data: [], timestamp: freshTs});

  let spinCount = 0;
  const restUrls = [];
  const conn = {
    instanceHostname: "org1.my.salesforce.com",
    rest: async url => {
      restUrls.push(url);
      if (url === accountUrl) {
        return realAccount;
      }
      throw new Error("Unexpected REST call: " + url);
    }
  };
  const describeInfo = DescribeInfo(() => { spinCount++; }, () => {}, conn);

  const resolvedAccount = await describeInfo.describeSobjectPromise(false, "Account");
  assert.deepEqual(resolvedAccount, realAccount);
  assert.deepEqual(restUrls, [accountUrl]);
  assert.equal(spinCount, 1);
  assert.equal(describeInfo.describeSobject(false, "Account").sobjectStatus, "ready");
  assert.deepEqual(chromeStorageMock.store.get(sobjectKey).data, realAccount);
});

test("DescribeInfo stale hit hydrates immediately then silently revalidates only calling didUpdate on diff", async () => {
  const {chromeStorageMock} = setupEnvironment();
  const {DescribeInfo, apiVersion} = await loadDataLoadModule();

  const globalUrl = "/services/data/v" + apiVersion + "/sobjects/";
  const accountUrl = "/services/data/v" + apiVersion + "/sobjects/Account/describe";
  const staleGlobal = {
    sobjects: [
      {name: "Account", label: "Account", urls: {describe: accountUrl}}
    ]
  };
  const staleAccount = {
    name: "Account",
    label: "Account",
    fields: [{name: "Id", type: "id", label: "Account ID"}],
    childRelationships: []
  };
  const staleTs = Date.now() - 10 * 60 * 1000;

  chromeStorageMock.store.set("sfInspectorCache_describeGlobal_org1.my.salesforce.com_v" + apiVersion + "_data", {
    data: staleGlobal,
    timestamp: staleTs
  });
  chromeStorageMock.store.set("sfInspectorCache_describeSobject_org1.my.salesforce.com_v" + apiVersion + "_data_account", {
    data: staleAccount,
    timestamp: staleTs
  });

  let spinCount = 0;
  let didUpdateCount = 0;
  const restCalls = [];
  const globalDeferred1 = createDeferred();
  const accountDeferred1 = createDeferred();
  const conn1 = {
    instanceHostname: "org1.my.salesforce.com",
    rest: (url, opts) => {
      restCalls.push({url, opts});
      if (url === globalUrl) {
        return globalDeferred1.promise;
      }
      if (url === accountUrl) {
        return accountDeferred1.promise;
      }
      return Promise.reject(new Error("Unexpected URL: " + url));
    }
  };
  const describeInfo1 = DescribeInfo(() => { spinCount++; }, () => { didUpdateCount++; }, conn1);

  const hydrated = await withTimeout(
    describeInfo1.describeSobjectPromise(false, "Account"),
    200,
    "stale cache hydration"
  );
  assert.deepEqual(hydrated, staleAccount);
  assert.equal(spinCount, 0);
  const updatesAfterHydrate = didUpdateCount;
  assert.ok(updatesAfterHydrate >= 2);
  assert.equal(restCalls.length, 2);
  assert.equal(restCalls[0].opts && restCalls[0].opts.logErrors, false);
  assert.equal(restCalls[1].opts && restCalls[1].opts.logErrors, false);

  globalDeferred1.resolve(JSON.parse(JSON.stringify(staleGlobal)));
  accountDeferred1.resolve(JSON.parse(JSON.stringify(staleAccount)));
  await flushMicrotasks(20);
  assert.equal(didUpdateCount, updatesAfterHydrate);
  assert.equal(spinCount, 0);

  // Now verify modified background response updates cache and triggers didUpdate once per diff
  chromeStorageMock.store.set("sfInspectorCache_describeGlobal_org1.my.salesforce.com_v" + apiVersion + "_data", {
    data: staleGlobal,
    timestamp: staleTs
  });
  chromeStorageMock.store.set("sfInspectorCache_describeSobject_org1.my.salesforce.com_v" + apiVersion + "_data_account", {
    data: staleAccount,
    timestamp: staleTs
  });

  let spinCount2 = 0;
  let didUpdateCount2 = 0;
  const globalDeferred2 = createDeferred();
  const accountDeferred2 = createDeferred();
  const conn2 = {
    instanceHostname: "org1.my.salesforce.com",
    rest: url => {
      if (url === globalUrl) {
        return globalDeferred2.promise;
      }
      if (url === accountUrl) {
        return accountDeferred2.promise;
      }
      return Promise.reject(new Error("Unexpected URL: " + url));
    }
  };
  const describeInfo2 = DescribeInfo(() => { spinCount2++; }, () => { didUpdateCount2++; }, conn2);
  await withTimeout(
    describeInfo2.describeSobjectPromise(false, "Account"),
    200,
    "stale cache hydration"
  );
  const hydrateUpdates2 = didUpdateCount2;
  assert.equal(spinCount2, 0);

  const modifiedGlobal = {
    sobjects: [
      {name: "Account", label: "Account", urls: {describe: accountUrl}},
      {name: "Contact", label: "Contact", urls: {describe: "/services/data/v" + apiVersion + "/sobjects/Contact/describe"}}
    ]
  };
  const modifiedAccount = {
    name: "Account",
    label: "Account",
    fields: [
      {name: "Id", type: "id", label: "Account ID"},
      {name: "Name", type: "string", label: "Account Name"}
    ],
    childRelationships: []
  };

  globalDeferred2.resolve(modifiedGlobal);
  await flushMicrotasks(20);
  assert.equal(didUpdateCount2, hydrateUpdates2 + 1);
  assert.equal(describeInfo2.describeGlobal(false).globalDescribe.sobjects.length, 2);

  accountDeferred2.resolve(modifiedAccount);
  await flushMicrotasks(20);
  assert.equal(didUpdateCount2, hydrateUpdates2 + 2);
  assert.equal(describeInfo2.describeSobject(false, "Account").sobjectDescribe.fields.length, 2);
  assert.equal(
    chromeStorageMock.store.get("sfInspectorCache_describeGlobal_org1.my.salesforce.com_v" + apiVersion + "_data").data.sobjects.length,
    2
  );
  assert.equal(
    chromeStorageMock.store.get("sfInspectorCache_describeSobject_org1.my.salesforce.com_v" + apiVersion + "_data_account").data.fields.length,
    2
  );

  // Silent suppression when background revalidation fails
  chromeStorageMock.store.set("sfInspectorCache_describeGlobal_org1.my.salesforce.com_v" + apiVersion + "_data", {
    data: staleGlobal,
    timestamp: staleTs
  });
  chromeStorageMock.store.set("sfInspectorCache_describeSobject_org1.my.salesforce.com_v" + apiVersion + "_data_account", {
    data: staleAccount,
    timestamp: staleTs
  });
  let didUpdateCount3 = 0;
  let spinCount3 = 0;
  const conn3 = {
    instanceHostname: "org1.my.salesforce.com",
    rest: async () => {
      throw new Error("Network failure during background revalidation");
    }
  };
  const describeInfo3 = DescribeInfo(() => { spinCount3++; }, () => { didUpdateCount3++; }, conn3);
  await describeInfo3.describeSobjectPromise(false, "Account");
  const hydrateUpdates3 = didUpdateCount3;
  await flushMicrotasks(20);
  assert.equal(spinCount3, 0);
  assert.equal(didUpdateCount3, hydrateUpdates3);
  assert.equal(describeInfo3.describeGlobal(false).globalStatus, "ready");
  assert.equal(describeInfo3.describeSobject(false, "Account").sobjectStatus, "ready");
});

test("DescribeInfo isolates orgs and skips cache when instanceHostname missing", async () => {
  const {chromeStorageMock} = setupEnvironment();
  const {DescribeInfo, apiVersion} = await loadDataLoadModule();

  const org1Global = {
    sobjects: [{name: "Account", label: "Org1 Account", urls: {describe: "/services/data/v" + apiVersion + "/sobjects/Account/describe"}}]
  };
  const org1Account = {name: "Account", label: "Org1 Account", fields: [], childRelationships: []};
  chromeStorageMock.store.set("sfInspectorCache_describeGlobal_org1.my.salesforce.com_v" + apiVersion + "_data", {
    data: org1Global,
    timestamp: Date.now()
  });
  chromeStorageMock.store.set("sfInspectorCache_describeSobject_org1.my.salesforce.com_v" + apiVersion + "_data_account", {
    data: org1Account,
    timestamp: Date.now()
  });

  const org2Global = {
    sobjects: [{name: "Account", label: "Org2 Account", urls: {describe: "/services/data/v" + apiVersion + "/sobjects/Account/describe"}}]
  };
  const org2Account = {name: "Account", label: "Org2 Account", fields: [{name: "Id", type: "id", label: "ID"}], childRelationships: []};
  let org2Spin = 0;
  let org2Rest = 0;
  const conn2 = {
    instanceHostname: "org2.my.salesforce.com",
    rest: async url => {
      org2Rest++;
      return url.endsWith("/sobjects/") ? org2Global : org2Account;
    }
  };
  const describeInfo2 = DescribeInfo(() => { org2Spin++; }, () => {}, conn2);
  const res2 = await describeInfo2.describeSobjectPromise(false, "Account");
  assert.deepEqual(res2, org2Account);
  assert.equal(org2Rest, 2);
  assert.equal(org2Spin, 2);
  assert.equal(
    chromeStorageMock.store.get("sfInspectorCache_describeGlobal_org1.my.salesforce.com_v" + apiVersion + "_data").data.sobjects[0].label,
    "Org1 Account"
  );
  assert.equal(
    chromeStorageMock.store.get("sfInspectorCache_describeGlobal_org2.my.salesforce.com_v" + apiVersion + "_data").data.sobjects[0].label,
    "Org2 Account"
  );

  chromeStorageMock.store.clear();
  let noHostRest = 0;
  let noHostSpin = 0;
  const connNoHost = {
    rest: async url => {
      noHostRest++;
      return url.endsWith("/sobjects/") ? org2Global : org2Account;
    }
  };
  const describeInfoNoHost = DescribeInfo(() => { noHostSpin++; }, () => {}, connNoHost);
  const resNoHost = await describeInfoNoHost.describeSobjectPromise(false, "Account");
  assert.deepEqual(resNoHost, org2Account);
  assert.equal(noHostRest, 2);
  assert.equal(noHostSpin, 2);
  assert.equal(chromeStorageMock.store.size, 0);
});

test("DescribeInfo.reloadAll() clears org cache and invalidates in-flight refreshes", async () => {
  const {chromeStorageMock} = setupEnvironment();
  const {DescribeInfo, apiVersion} = await loadDataLoadModule();

  const globalKey = "sfInspectorCache_describeGlobal_org1.my.salesforce.com_v" + apiVersion + "_data";
  const sobjectKey = "sfInspectorCache_describeSobject_org1.my.salesforce.com_v" + apiVersion + "_data_account";
  const org2Key = "sfInspectorCache_describeGlobal_org2.my.salesforce.com_v" + apiVersion + "_data";
  const accountUrl = "/services/data/v" + apiVersion + "/sobjects/Account/describe";
  const oldGlobal = {sobjects: [{name: "Account", label: "Old", urls: {describe: accountUrl}}]};
  const oldAccount = {name: "Account", label: "Old Account", fields: [], childRelationships: []};
  const freshGlobal = {sobjects: [{name: "Account", label: "Fresh", urls: {describe: accountUrl}}]};
  const freshAccount = {name: "Account", label: "Fresh Account", fields: [{name: "Id", type: "id", label: "Id"}], childRelationships: []};

  chromeStorageMock.store.set(globalKey, {data: oldGlobal, timestamp: Date.now()});
  chromeStorageMock.store.set(sobjectKey, {data: oldAccount, timestamp: Date.now()});
  chromeStorageMock.store.set(org2Key, {data: oldGlobal, timestamp: Date.now()});
  chromeStorageMock.store.set("sfInspectorCache__describeIndex", [
    {key: "describeSobject_org1.my.salesforce.com_v" + apiVersion + "_data_account", approxBytes: 100, lastAccessed: Date.now()},
    {key: "describeGlobal_org2.my.salesforce.com_v" + apiVersion + "_data", approxBytes: 100, lastAccessed: Date.now()}
  ]);

  // Defer the pre-reload cache read so we can call reloadAll() while it is in flight
  const origGet = chromeStorageMock.api.get;
  const deferredCacheRead = createDeferred();
  let interceptFirstGet = true;
  chromeStorageMock.api.get = async keys => {
    if (interceptFirstGet && keys === globalKey) {
      interceptFirstGet = false;
      await deferredCacheRead.promise;
    }
    return origGet(keys);
  };

  let spinCount = 0;
  let didUpdateCount = 0;
  let restCalls = 0;
  const conn = {
    instanceHostname: "org1.my.salesforce.com",
    rest: async url => {
      restCalls++;
      return url.endsWith("/sobjects/") ? freshGlobal : freshAccount;
    }
  };
  const describeInfo = DescribeInfo(() => { spinCount++; }, () => { didUpdateCount++; }, conn);

  // Start describeGlobal while cache read is deferred
  const loadingGlobal = describeInfo.describeGlobal(false);
  assert.equal(loadingGlobal.globalStatus, "loading");

  // Call reloadAll() before the cache read resolves
  describeInfo.reloadAll();
  const updatesAtReload = didUpdateCount;

  // Resolve the old pre-reload deferred cache read; it must be ignored
  deferredCacheRead.resolve();
  await flushMicrotasks(20);
  assert.equal(didUpdateCount, updatesAtReload);
  assert.equal(restCalls, 0);
  assert.equal(chromeStorageMock.store.has(globalKey), false);
  assert.equal(chromeStorageMock.store.has(sobjectKey), false);
  assert.equal(chromeStorageMock.store.has(org2Key), true);

  // Also test in-flight network promise invalidated by reloadAll()
  const preReloadRestDeferred = createDeferred();
  let useDeferredNet = true;
  const connWithNet = {
    instanceHostname: "org1.my.salesforce.com",
    rest: async url => {
      restCalls++;
      if (useDeferredNet) {
        useDeferredNet = false;
        return preReloadRestDeferred.promise;
      }
      return url.endsWith("/sobjects/") ? freshGlobal : freshAccount;
    }
  };
  const describeInfoNet = DescribeInfo(() => { spinCount++; }, () => { didUpdateCount++; }, connWithNet);
  describeInfoNet.describeGlobal(false);
  await flushMicrotasks(10);
  assert.equal(restCalls, 1);

  describeInfoNet.reloadAll();
  const updatesAfterSecondReload = didUpdateCount;
  preReloadRestDeferred.resolve(oldGlobal);
  await flushMicrotasks(20);
  assert.equal(didUpdateCount, updatesAfterSecondReload);
  assert.equal(chromeStorageMock.store.has(globalKey), false);

  // Subsequent call fetches fresh data via spinFor
  const spinBeforeFresh = spinCount;
  const freshRes = await describeInfoNet.describeSobjectPromise(false, "Account");
  assert.deepEqual(freshRes, freshAccount);
  assert.equal(spinCount - spinBeforeFresh, 2);
  assert.equal(describeInfoNet.describeGlobal(false).globalDescribe.sobjects[0].label, "Fresh");
  assert.equal(chromeStorageMock.store.has(globalKey), true);
  assert.equal(chromeStorageMock.store.has(sobjectKey), true);
});

test("Popup loadSobjects SWR renders fresh cached list immediately with 0 API fetches", async () => {
  const cachedList = [
    {name: "Account", label: "Account", keyPrefix: "001", availableApis: ["regularApi"]},
    {name: "ApexClass", label: "Apex Class", keyPrefix: "01p", availableApis: ["toolingApi"]}
  ];
  const dataCalls = [];
  const errorCalls = [];
  let fetchCalls = 0;
  let setCacheCalls = 0;
  let getCacheArg = null;

  await loadSobjectsWithSWR({
    cacheKey: "popupSobjects_org1.my.salesforce.com_v62.0",
    staleMs: SWR_STALE_MS,
    getCacheEntry: async (key, staleMs) => {
      getCacheArg = {key, staleMs};
      return {data: cachedList, timestamp: Date.now() - 30000, isStale: false};
    },
    setCache: async () => {
      setCacheCalls++;
    },
    fetchFreshList: async () => {
      fetchCalls++;
      return [];
    },
    onData: (list, meta) => {
      dataCalls.push({list, meta});
    },
    onError: err => {
      errorCalls.push(err);
    }
  });

  assert.deepEqual(getCacheArg, {
    key: "popupSobjects_org1.my.salesforce.com_v62.0",
    staleMs: SWR_STALE_MS
  });
  assert.equal(dataCalls.length, 1);
  assert.deepEqual(dataCalls[0], {
    list: cachedList,
    meta: {fromCache: true, done: true}
  });
  assert.equal(fetchCalls, 0);
  assert.equal(setCacheCalls, 0);
  assert.equal(errorCalls.length, 0);
});

test("Popup loadSobjects SWR keeps cached list and suppresses error when stale background refresh fails offline", async () => {
  const cachedList = [
    {name: "Account", label: "Account", keyPrefix: "001", availableApis: ["regularApi"]},
    {name: "Contact", label: "Contact", keyPrefix: "003", availableApis: ["regularApi"]}
  ];

  // 1. Background rejection (offline / timeout) preserves cached list and suppresses onError
  let activeList = null;
  let dataCalls = [];
  let errorCalls = [];
  let setCacheCalls = 0;
  await loadSobjectsWithSWR({
    cacheKey: "popupSobjects_org1.my.salesforce.com_v62.0",
    staleMs: SWR_STALE_MS,
    getCacheEntry: async () => ({data: cachedList, timestamp: Date.now() - 600000, isStale: true}),
    setCache: async () => {
      setCacheCalls++;
    },
    fetchFreshList: async ({hasCached, onPartial}) => {
      assert.equal(hasCached, true);
      onPartial([{name: "Account", label: "Account", keyPrefix: "001", availableApis: ["regularApi"]}]);
      throw new Error("Network error, offline or timeout");
    },
    onData: (list, meta) => {
      activeList = list;
      dataCalls.push({list, meta});
    },
    onError: err => {
      errorCalls.push(err);
    }
  });

  assert.equal(dataCalls.length, 1);
  assert.deepEqual(dataCalls[0], {list: cachedList, meta: {fromCache: true, done: true}});
  assert.deepEqual(activeList, cachedList);
  assert.equal(errorCalls.length, 0);
  assert.equal(setCacheCalls, 0);

  // 2. Background resolving to empty [] preserves cached list and skips setCache / onError
  dataCalls = [];
  errorCalls = [];
  setCacheCalls = 0;
  await loadSobjectsWithSWR({
    cacheKey: "popupSobjects_org1.my.salesforce.com_v62.0",
    staleMs: SWR_STALE_MS,
    getCacheEntry: async () => ({data: cachedList, timestamp: Date.now() - 600000, isStale: true}),
    setCache: async () => {
      setCacheCalls++;
    },
    fetchFreshList: async () => [],
    onData: (list, meta) => {
      activeList = list;
      dataCalls.push({list, meta});
    },
    onError: err => {
      errorCalls.push(err);
    }
  });

  assert.equal(dataCalls.length, 1);
  assert.deepEqual(activeList, cachedList);
  assert.equal(errorCalls.length, 0);
  assert.equal(setCacheCalls, 0);

  // 3. Background resolving with identical list refreshes cache timestamp without duplicate onData
  dataCalls = [];
  errorCalls = [];
  const savedEntries = [];
  const identicalFreshList = JSON.parse(JSON.stringify(cachedList));
  assert.equal(getPopupSobjectsSignature(identicalFreshList), getPopupSobjectsSignature(cachedList));

  await loadSobjectsWithSWR({
    cacheKey: "popupSobjects_org1.my.salesforce.com_v62.0",
    staleMs: SWR_STALE_MS,
    getCacheEntry: async () => ({data: cachedList, timestamp: Date.now() - 600000, isStale: true}),
    setCache: async (key, data) => {
      savedEntries.push({key, data});
    },
    fetchFreshList: async ({onPartial}) => {
      onPartial([{name: "Account", label: "Account", keyPrefix: "001", availableApis: ["regularApi"]}]);
      return identicalFreshList;
    },
    onData: (list, meta) => {
      dataCalls.push({list, meta});
    },
    onError: err => {
      errorCalls.push(err);
    }
  });

  assert.equal(savedEntries.length, 1);
  assert.equal(savedEntries[0].key, "popupSobjects_org1.my.salesforce.com_v62.0");
  assert.deepEqual(savedEntries[0].data, identicalFreshList);
  assert.equal(dataCalls.length, 1);
  assert.equal(errorCalls.length, 0);

  // 4. Background resolving with modified list writes fresh cache and triggers second onData
  dataCalls = [];
  errorCalls = [];
  const savedModified = [];
  const modifiedFreshList = [
    ...cachedList,
    {name: "Case", label: "Case", keyPrefix: "500", availableApis: ["regularApi"]}
  ];
  assert.notEqual(getPopupSobjectsSignature(modifiedFreshList), getPopupSobjectsSignature(cachedList));

  await loadSobjectsWithSWR({
    cacheKey: "popupSobjects_org1.my.salesforce.com_v62.0",
    staleMs: SWR_STALE_MS,
    getCacheEntry: async () => ({data: cachedList, timestamp: Date.now() - 600000, isStale: true}),
    setCache: async (key, data) => {
      savedModified.push({key, data});
    },
    fetchFreshList: async () => modifiedFreshList,
    onData: (list, meta) => {
      dataCalls.push({list, meta});
    },
    onError: err => {
      errorCalls.push(err);
    }
  });

  assert.equal(savedModified.length, 1);
  assert.deepEqual(savedModified[0].data, modifiedFreshList);
  assert.equal(dataCalls.length, 2);
  assert.deepEqual(dataCalls[0], {list: cachedList, meta: {fromCache: true, done: true}});
  assert.deepEqual(dataCalls[1], {list: modifiedFreshList, meta: {fromCache: false, done: true}});
  assert.equal(errorCalls.length, 0);
});

test("Popup loadSobjects SWR fetches on cache miss and saves non-empty results", async () => {
  const partialList = [{name: "Account", label: "Account", keyPrefix: "001", availableApis: ["regularApi"]}];
  const freshList = [
    ...partialList,
    {name: "Lead", label: "Lead", keyPrefix: "00Q", availableApis: ["regularApi"]}
  ];

  // 1. Cold miss with non-empty fresh results
  let dataCalls = [];
  let errorCalls = [];
  const saved = [];
  await loadSobjectsWithSWR({
    cacheKey: "popupSobjects_org1.my.salesforce.com_v62.0",
    staleMs: SWR_STALE_MS,
    getCacheEntry: async () => null,
    setCache: async (key, data) => {
      saved.push({key, data});
    },
    fetchFreshList: async ({hasCached, onPartial}) => {
      assert.equal(hasCached, false);
      onPartial(partialList);
      return freshList;
    },
    onData: (list, meta) => {
      dataCalls.push({list, meta});
    },
    onError: err => {
      errorCalls.push(err);
    }
  });

  assert.equal(saved.length, 1);
  assert.equal(saved[0].key, "popupSobjects_org1.my.salesforce.com_v62.0");
  assert.deepEqual(saved[0].data, freshList);
  assert.deepEqual(dataCalls, [
    {list: partialList, meta: {fromCache: false, done: false}},
    {list: freshList, meta: {fromCache: false, done: true}}
  ]);
  assert.equal(errorCalls.length, 0);

  // 2. Cold miss rejection calls onError and does not call setCache
  dataCalls = [];
  errorCalls = [];
  let setCacheCalls = 0;
  const boom = new Error("Cold miss API failure");
  await loadSobjectsWithSWR({
    cacheKey: "popupSobjects_org1.my.salesforce.com_v62.0",
    staleMs: SWR_STALE_MS,
    getCacheEntry: async () => null,
    setCache: async () => {
      setCacheCalls++;
    },
    fetchFreshList: async () => {
      throw boom;
    },
    onData: (list, meta) => {
      dataCalls.push({list, meta});
    },
    onError: err => {
      errorCalls.push(err);
    }
  });

  assert.equal(dataCalls.length, 0);
  assert.equal(setCacheCalls, 0);
  assert.equal(errorCalls.length, 1);
  assert.equal(errorCalls[0], boom);

  // 3. Null cacheKey skips cache read/write gracefully
  dataCalls = [];
  errorCalls = [];
  let getCacheCalls = 0;
  setCacheCalls = 0;
  await loadSobjectsWithSWR({
    cacheKey: null,
    staleMs: SWR_STALE_MS,
    getCacheEntry: async () => {
      getCacheCalls++;
      return null;
    },
    setCache: async () => {
      setCacheCalls++;
    },
    fetchFreshList: async () => freshList,
    onData: (list, meta) => {
      dataCalls.push({list, meta});
    },
    onError: err => {
      errorCalls.push(err);
    }
  });

  assert.equal(getCacheCalls, 0);
  assert.equal(setCacheCalls, 0);
  assert.deepEqual(dataCalls, [{list: freshList, meta: {fromCache: false, done: true}}]);
  assert.equal(errorCalls.length, 0);
});

test("createDebouncer coalesces rapid calls and supports immediate flush on clear", async () => {
  const calls = [];
  const debouncer = createDebouncer((...args) => {
    calls.push(args);
  }, 80);

  debouncer.trigger("a");
  debouncer.trigger("ab");
  debouncer.trigger("abc");
  assert.equal(calls.length, 0);

  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(calls.length, 0);

  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(calls, [["abc"]]);

  debouncer.trigger("x");
  debouncer.flush("");
  assert.deepEqual(calls, [["abc"], [""]]);

  await new Promise(resolve => setTimeout(resolve, 110));
  assert.deepEqual(calls, [["abc"], [""]]);

  debouncer.trigger("y");
  debouncer.cancel();
  await new Promise(resolve => setTimeout(resolve, 110));
  assert.deepEqual(calls, [["abc"], [""]]);
});

test("createThrottler fires first call immediately, coalesces bursts, and cancels cleanly", async () => {
  const calls = [];
  const throttler = createThrottler((...args) => {
    calls.push(args);
  }, 100);

  throttler.trigger(1);
  throttler.trigger(2);
  throttler.trigger(3);
  assert.deepEqual(calls, [[1]]);

  await new Promise(resolve => setTimeout(resolve, 140));
  assert.deepEqual(calls, [[1], [3]]);

  // Fresh window: first trigger fires immediately, second trigger inside window is cancelled
  await new Promise(resolve => setTimeout(resolve, 120));
  const freshCalls = [];
  const throttler2 = createThrottler((...args) => {
    freshCalls.push(args);
  }, 100);
  throttler2.trigger(0);
  assert.deepEqual(freshCalls, [[0]]);
  throttler2.trigger(4);
  throttler2.cancel();

  await new Promise(resolve => setTimeout(resolve, 140));
  assert.deepEqual(freshCalls, [[0]]);
});

test("syncControlledInputState resets stale typed state even when nextPropValue matches previous prop", () => {
  // User typed "foo" locally (state.value = "foo") without parent re-rendering (props.value stayed ""),
  // then model reset to "" (nextProps.value = "") and parent re-rendered.
  assert.equal(syncControlledInputState("", "foo"), "");
  assert.equal(syncControlledInputState(undefined, "foo"), "");
  assert.equal(syncControlledInputState(null, "foo"), "");

  // No-op when incoming prop already matches local state
  assert.equal(syncControlledInputState("foo", "foo"), null);
  assert.equal(syncControlledInputState("", ""), null);
  assert.equal(syncControlledInputState(undefined, ""), null);

  // Syncs when incoming prop has a new non-empty value
  assert.equal(syncControlledInputState("Name contains foo", "foo"), "Name contains foo");
});

test("isSalesforceId and buildContextExportQuery reject 15-character custom object API names", () => {
  assert.equal(isSalesforceId("Job_Postings__c"), false);
  assert.equal(isSalesforceId("foofoofoofoofoo"), true);
  assert.equal(isSalesforceId("001i0000007BlV0"), true);
  assert.equal(isSalesforceId("006fj000009I1fAAAS"), true);
  assert.equal(isSalesforceId("006fj000009I1fAAAA"), false);
  assert.equal(isSalesforceId("000000000000000"), false);

  assert.equal(
    buildContextExportQuery("Job_Postings__c", "Job_Postings__c"),
    "SELECT Id FROM Job_Postings__c"
  );
  assert.equal(
    buildContextExportQuery("Opportunity", "006fj000009I1fAAAS"),
    "SELECT Id FROM Opportunity WHERE Id = '006fj000009I1fAAAS'"
  );
});

test("skipUnknownColumns ignores null/missing importTable and skips unknown or errored columns", () => {
  assert.equal(skipUnknownColumns(null), false);
  assert.equal(skipUnknownColumns(undefined), false);
  assert.equal(skipUnknownColumns({}), false);

  let skipped = [];
  const table = {
    header: [
      {name: "Id", columnUnknownField: () => false, columnError: () => false, columnSkip: () => skipped.push("Id")},
      {name: "BadCol", columnUnknownField: () => true, columnError: () => false, columnSkip: () => skipped.push("BadCol")},
      {name: "ErrCol", columnUnknownField: () => false, columnError: () => "Error", columnSkip: () => skipped.push("ErrCol")}
    ]
  };
  assert.equal(skipUnknownColumns(table), true);
  assert.deepEqual(skipped, ["BadCol", "ErrCol"]);
});
