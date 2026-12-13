# Extension Performance Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate startup/metadata loading delays, dev-mode React runtime overhead, and Data Export UI stutter across the extension using Stale-While-Revalidate caching, production React bundles, and hot-path debouncing/throttling.

**Architecture:** Extend `addon/cache.js` with Stale-While-Revalidate (`getCacheEntry`), prefix invalidation (`removeCacheByPrefix`), and bounded LRU storage (`setBoundedCache`), then wire both `DescribeInfo` (`addon/data-load.js`) and `AllDataBox.loadSobjects` (`addon/popup.js`) to render cached org metadata immediately and quietly revalidate when >5 minutes old. Extract pure scheduling primitives into `addon/perf-utils.js` to debounce `Filter Results`, isolate `Query Label` keystrokes from full-root renders, and throttle intermediate multi-page redraws in `addon/data-export.js`, while switching all 17 React HTML pages from dev React to minified production React.

**Tech Stack:** Unbundled browser ES modules, Chrome Extension MV3 (`chrome.storage.local` + `localStorage`), React 15.4.0 (`React.createElement`), Node.js v26 built-in test runner (`node --test`).

**Spec:** `docs/superpowers/specs/2026-12-13-extension-performance-design.md`

## Global Constraints

- Maintain plain unbundled ES modules + React 15.4.0 directly loadable via Chrome **Load unpacked** with no build step.
- Follow `.eslintrc.js` formatting rules: 2-space indent, double quotes, semicolons, `operator-linebreak: "before"`, no tabs or trailing whitespace, trailing newline (`eol-last`).
- Keep `"permissions": ["cookies", "storage"]` (~10 MB Chrome MV3 `chrome.storage.local` limit) unchanged—no `unlimitedStorage`.
- Isolate every cache key by Salesforce org (`instanceHostname`) and `apiVersion`; skip persistent caching gracefully when `instanceHostname` is absent (e.g., mocks/tests).
- Never display loading spinners or drop active cached UI during silent background SWR revalidation, and fail storage quota errors silently to in-memory/network fallback.
- Preserve compatibility with `scripts/release-build.js`, `addon/test-framework.html`, and **Options → API → Clear cache** (`clearAllCache()`).

## Review Focus

- Cross-org / missing-session `DescribeInfo`: Using `new DescribeInfo(..., conn)` on a secondary org (`data-transfer.js`) must isolate cache keys by `conn.instanceHostname`, and missing `instanceHostname` must skip `cache.js` cleanly without writing shared keys (`Task 2`).
- Chrome MV3 storage quota overflow on large org describes: Writing an oversized describe payload when `storage.local.set` rejects must evict oldest LRU describe entries, retry once, and resolve gracefully instead of throwing (`Task 1`).
- In-flight `reloadAll()` invalidation: Calling `describeInfo.reloadAll()` while a cached hydrate or stale background refresh is in flight must discard late stale writes and re-fetch fresh data via `spinFor` (`Task 2`).
- Offline/timeout during Popup background SWR: When `loadSobjects()` already displayed cached objects and background revalidation fails, it must preserve the cached `sobjectsList` and keep `sobjectsError: false` (`Task 3`).
- Timer cancellation on filter clear or new/stopped export: Clearing `Filter Results` (`""`) or changing filter field/operator must execute immediately without waiting for the 150ms debounce, and `doExport()` / `stopExport()` must cancel stale intermediate redraw timers (`Task 4`).

---

## File Structure

- Modify: `addon/cache.js` — add `SWR_STALE_MS`, `getCacheEntry`, `setBoundedCache`, `removeCacheByPrefix` alongside existing exports.
- Create: `addon/perf-utils.js` — pure, browser-independent `createDebouncer(fn, delayMs)` and `createThrottler(fn, intervalMs)` helpers.
- Modify: `addon/data-load.js` — integrate SWR cache + `reloadAll()` cache busting into `DescribeInfo`.
- Modify: `addon/popup.js` — integrate SWR cache into `AllDataBox.loadSobjects()`.
- Modify: `addon/data-export.js` — localize `QueryLabelInput`, debounce `Filter Results`, and throttle intermediate `doExport()` table redraws.
- Modify: 17 React `.html` pages in `addon/` — swap `react.js` / `react-dom.js` to `react.min.js` / `react-dom.min.js`.
- Modify: `CHANGES.md`, `README.md` — document the performance & caching improvements.
- Create: `scripts/perf-unit-tests.mjs` — zero-dependency Node test suite run via `node --test scripts/perf-unit-tests.mjs`.

---

### Task 1: Add SWR Cache Entries, Prefix Removal, and Bounded LRU Storage in `addon/cache.js`

**Files:**
- Modify: `addon/cache.js:1-126`
- Test: `scripts/perf-unit-tests.mjs`

**Interfaces:**
- Consumes: Existing `storageGet`, `storageSet`, `storageRemove`, `getTtlMs`, `CACHE_PREFIX` inside `addon/cache.js`.
- Produces:
  - `export const SWR_STALE_MS = 5 * 60 * 1000;`
  - `export async function getCacheEntry(key, staleAfterMs = SWR_STALE_MS)` -> `Promise<{data: any, timestamp: number, isStale: boolean} | null>`
  - `export async function setBoundedCache(key, data, {maxEntries = 25, maxBytes = 4 * 1024 * 1024} = {})` -> `Promise<void>`
  - `export async function removeCacheByPrefix(prefix)` -> `Promise<void>`

- [ ] **Step 1: Write failing unit tests for `cache.js` SWR & bounded LRU helpers**

Create `scripts/perf-unit-tests.mjs` with `node:test` and `node:assert/strict` mocking `globalThis.chrome.storage.local` and `globalThis.localStorage`:
- `test("getCacheEntry returns fresh, stale, and null on TTL expiry")`:
  - Returns `null` when missing.
  - Entry age 1 min with `staleAfterMs = SWR_STALE_MS` returns `{data, timestamp, isStale: false}`.
  - Entry age 10 min with `cacheTTLHours = 24` returns `{data, timestamp, isStale: true}`.
  - Entry age 10 min when `cacheTTLHours = 0.05` (3 min) expires, removes key from storage, and returns `null`.
- `test("setBoundedCache enforces maxEntries and maxBytes via LRU eviction and survives quota error")`:
  - Writing 4 entries with `{maxEntries: 2}` leaves only the 2 most recently accessed/written entries (touching entry 1 via `setBoundedCache` updates its order so entry 2 is evicted before entry 1).
  - Review Focus quota test: when `storage.local.set` rejects once with `"QUOTA_BYTES quota exceeded"`, evicts oldest bounded entry and retries write without rejecting.
- `test("removeCacheByPrefix deletes matching cache entries and updates describe index")`:
  - Removes all keys matching `"globalDescribe_orgA_"` while keeping `"globalDescribe_orgB_"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test scripts/perf-unit-tests.mjs`
Expected: FAIL because `getCacheEntry`, `setBoundedCache`, `removeCacheByPrefix`, and `SWR_STALE_MS` are not exported yet.

- [ ] **Step 3: Implement `SWR_STALE_MS`, `getCacheEntry`, `setBoundedCache`, and `removeCacheByPrefix` in `addon/cache.js`**

- Export `SWR_STALE_MS = 5 * 60 * 1000`.
- Implement `getCacheEntry(key, staleAfterMs = SWR_STALE_MS)`:
  - Read `CACHE_PREFIX + key`. Return `null` on missing or error.
  - Check `Date.now() - entry.timestamp > getTtlMs()`; if expired, call `removeCache(key)` and return `null`.
  - Compute `effectiveStaleMs = Math.min(staleAfterMs, getTtlMs())`; return `{data: entry.data, timestamp: entry.timestamp, isStale: effectiveStaleMs > 0 && (Date.now() - entry.timestamp > effectiveStaleMs)}`.
  - Simplify `getCache(key)` to call `getCacheEntry(key, 0)` and return `entry ? entry.data : undefined`.
- Maintain a lightweight LRU index key `CACHE_PREFIX + "_describeIndex"` storing `[{key, approxBytes, lastAccessed}]` in chronological LRU order (oldest first).
- Implement `setBoundedCache(key, data, {maxEntries = 25, maxBytes = 4 * 1024 * 1024} = {})`:
  - Estimate size via `JSON.stringify(data).length * 2`. If a single item itself exceeds `maxBytes`, warn and skip caching rather than thrashing existing entries.
  - Drop existing entry for `key` from index, trim oldest entries while `index.length >= maxEntries` or `totalBytes + approxBytes > maxBytes`, append `{key, approxBytes, lastAccessed: Date.now()}` and write data + index.
  - On `storageSet` error, evict oldest entry from storage + index, retry data write once, and swallow error safely if retry fails.
- Implement `removeCacheByPrefix(prefix)`:
  - List all keys in `chrome.storage.local` (or `localStorage` fallback) starting with `CACHE_PREFIX + prefix`, remove them, and prune matching keys from `_describeIndex`.

- [ ] **Step 4: Run tests and syntax check to verify pass**

Run: `node --check addon/cache.js; node --test scripts/perf-unit-tests.mjs`
Expected: PASS (all Task 1 tests pass).

- [ ] **Step 5: Commit**

```powershell
git add addon/cache.js scripts/perf-unit-tests.mjs; git commit -m "perf: add SWR and LRU bounded cache helpers in cache.js"
```

---

### Task 2: Integrate SWR Cache and `reloadAll()` Invalidation into `DescribeInfo` (`addon/data-load.js`)

**Files:**
- Modify: `addon/data-load.js:1,52-193`
- Test: `scripts/perf-unit-tests.mjs`

**Interfaces:**
- Consumes: `SWR_STALE_MS`, `getCacheEntry`, `setCache`, `setBoundedCache`, `removeCacheByPrefix` from `./cache.js`.
- Produces: Same public `DescribeInfo(spinFor, didUpdate, conn = sfConn)` return object (`describeGlobal`, `describeSobject`, `describeSobjectPromise`, `reloadAll`) now backed by persistent org-isolated SWR caching.

- [ ] **Step 1: Write failing unit tests for `DescribeInfo` SWR caching**

Add tests to `scripts/perf-unit-tests.mjs` mocking `conn = {instanceHostname: "org1.my.salesforce.com", rest: async ...}`:
- `test("DescribeInfo hydrates global & sobject describe from fresh cache without spinFor or REST call")`:
  - Pre-populate `globalDescribe_org1.my.salesforce.com_v<ver>_data` and `sobjectDescribe_org1.my.salesforce.com_v<ver>_data_account` (<1 min old).
  - Call `describeGlobal(false)` and wait microtask; verify `spinFor` count `=== 0`, `conn.rest` call count `=== 0`, `sobjectStatus === "ready"`, and `didUpdate` fired.
- `test("DescribeInfo stale hit hydrates immediately then silently revalidates only calling didUpdate on diff")`:
  - Pre-populate 10-min-old global/sobject cache; verify immediate hydration without `spinFor`.
  - When `conn.rest` returns identical payload in background, verify `didUpdate` does **not** fire a second redundant time.
  - When `conn.rest` returns a modified field list (`fields` count changed), verify cache updates and `didUpdate` fires once more with the updated describe.
- `test("DescribeInfo isolates orgs and skips cache when instanceHostname missing (Review Focus)")`:
  - Verify `org2.my.salesforce.com` misses `org1` cache; verify `conn = {rest}` (no `instanceHostname`) writes zero cache keys.
- `test("DescribeInfo.reloadAll() clears org cache and invalidates in-flight refreshes (Review Focus)")`:
  - Track generation counter across `reloadAll()`: in-flight pre-reload promise resolution is ignored, org cache keys matching prefix are removed, and fresh `conn.rest` fetches run with `spinFor`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test scripts/perf-unit-tests.mjs`
Expected: FAIL because `DescribeInfo` does not use `cache.js` yet.

- [ ] **Step 3: Implement SWR cache hydration and `reloadAll()` invalidation in `addon/data-load.js`**

- Import `{SWR_STALE_MS, getCacheEntry, setCache, setBoundedCache, removeCacheByPrefix}` from `./cache.js`.
- Track `generation = 0` inside `DescribeInfo(...)` so any async cache read or background refresh checks `if (myGen !== generation) return;` before mutating `sobjectAllDescribes`.
- Derive `orgHost = conn && conn.instanceHostname ? conn.instanceHostname : ""` dynamically when building cache keys (`describeGlobal_<orgHost>_v<apiVersion>_<api>` and `describeSobject_<orgHost>_v<apiVersion>_<api>_<sobjectLower>`); skip cache helpers when `!orgHost`.
- In `getGlobal(useToolingApi)` (`"pending"` -> `"loading"`):
  - Check `getCacheEntry(globalKey, SWR_STALE_MS)` first.
  - On cache hit (valid `data && Array.isArray(data.sobjects)`): hydrate `apiDescribes.global`, build `apiDescribes.sobjects` map, call `didUpdate()`, resolve `global.promise` **without** `spinFor`; if `cached.isStale`, fire quiet `conn.rest(..., {logErrors: false})` in background and update map/cache/`didUpdate()` only if `describeFingerprint` (sobjects length + name/label/urls signature) changed.
  - On cache miss: `spinFor(apiDescribes.global.promise)` -> `conn.rest(...)` -> `setCache(globalKey, res)`.
- Same pattern in `describeSobject(useToolingApi, sobjectName, onUpdate)`:
  - Check `getCacheEntry(sobjectKey, SWR_STALE_MS)` when `sobjectStatus == "pending"`.
  - On cache hit: set `"ready"`, notify `didUpdate()` & `onUpdate`, skip `spinFor`; if `cached.isStale`, quietly re-fetch `{logErrors: false}`, compare compact signature (e.g., `fields.length`, field names/types/labels, `childRelationships.length`), and update `setBoundedCache(sobjectKey, fresh)` + call `didUpdate()` on diff.
  - On cache miss: `spinFor(sobjectInfo.sobject.promise)` -> `conn.rest(sobjectInfo.global.urls.describe)` -> `setBoundedCache(sobjectKey, res)`.
- In `reloadAll()`: increment `generation++`, reset `sobjectAllDescribes = initialState()`, remove persisted keys via `removeCacheByPrefix("describeGlobal_" + orgHost + "_")` and `removeCacheByPrefix("describeSobject_" + orgHost + "_")` if `orgHost`, and call `didUpdate()`.

- [ ] **Step 4: Run tests and syntax check to verify pass**

Run: `node --check addon/data-load.js; node --test scripts/perf-unit-tests.mjs`
Expected: PASS (Task 1 & Task 2 tests pass).

- [ ] **Step 5: Commit**

```powershell
git add addon/data-load.js scripts/perf-unit-tests.mjs; git commit -m "perf: add SWR persistent metadata cache to DescribeInfo"
```

---

### Task 3: Integrate SWR Caching into Popup `AllDataBox.loadSobjects()` (`addon/popup.js`)

**Files:**
- Modify: `addon/popup.js:7,1102-1247`
- Test: `scripts/perf-unit-tests.mjs`

**Interfaces:**
- Consumes: `SWR_STALE_MS`, `getCacheEntry`, `setCache` from `./cache.js` (line 7 of `addon/popup.js`).
- Produces: Pure exportable (or helper-factored) helper `buildPopupSobjectsFingerprint(list)` / `loadSobjects` SWR flow in `addon/popup.js` (note: guard popup DOM boot or test the extracted SWR cache coordinator helper cleanly if `popup.js` executes top-level browser listeners—prefer extracting `loadCachedSobjectsWithSWR` into a small exported helper or testing `popup.js` with minimal DOM mock + exported helper).

- [ ] **Step 1: Write failing unit test for Popup `loadSobjects` SWR flow**

Check lines 3500-3558 of `addon/popup.js` when implementing to see if `popup.js` self-boots on import. Extract a clean helper `loadSobjectsWithSWR({cacheKey, staleMs, getCacheEntry, setCache, fetchFreshList, onData, onError})` (in `addon/perf-utils.js` or exported from `addon/popup.js`) and write tests in `scripts/perf-unit-tests.mjs`:
- `test("Popup loadSobjects SWR renders fresh cached list immediately with 0 API fetches")`:
  - Returns cached list (`isStale: false`), invokes `onData(cachedList, {fromCache: true, done: true})`, calls `fetchFreshList` 0 times.
- `test("Popup loadSobjects SWR keeps cached list and suppresses error when stale background refresh fails offline (Review Focus)")`:
  - Returns cached list (`isStale: true`) via `onData` with `sobjectsError` untouched; background `fetchFreshList` rejects -> `onError` is **not** called and cached `sobjectsList` stays intact.
  - When background `fetchFreshList` succeeds with new object count, `setCache(cacheKey, freshList)` runs and `onData` publishes updated list.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test scripts/perf-unit-tests.mjs`
Expected: FAIL with missing `loadSobjectsWithSWR` helper.

- [ ] **Step 3: Implement `loadSobjectsWithSWR` and wire it into `AllDataBox.loadSobjects()` in `addon/popup.js`**

- Import `{SWR_STALE_MS, getCacheEntry, setCache}` from `./cache.js`.
- Build `cacheKey = (sfConn.instanceHostname || this.props.sfHost) ? "popupSobjects_" + (sfConn.instanceHostname || this.props.sfHost) + "_v" + apiVersion : null`.
- On `loadSobjects()`:
  - Check `getCacheEntry(cacheKey, SWR_STALE_MS)` first (when `cacheKey` is set).
  - If `cached?.data?.length`: immediately update state (`sobjectsLoading: false, sobjectsError: false, sobjectsList: cached.data`) and trigger `AllDataSearch.getMatchesDelayed(..., true)` so open object/ID lookup populates in ~5 ms. If `!cached.isStale`, stop there with 0 network calls.
  - If `!cached` or `cached.isStale`: run `getObjects(...)` + `getEntityDefinitions()`.
    - During background refresh (`hasCachedList === true`), do **not** emit partial intermediate overwrites or flip `sobjectsError: true` on network failure (`keep` existing cached `sobjectsList`); once all 3 complete cleanly and `list.length > 0`, persist `setCache(cacheKey, list)` and publish state only if fingerprint (`list.length`, names/keyPrefixes/apis) changed from `cached.data`.
    - During cold miss (`hasCachedList === false`), preserve exact progressive `publishSobjects(false)` / `publishSobjects(true)` and `setCache(cacheKey, list)` when `list.length > 0`.

- [ ] **Step 4: Run tests and syntax check to verify pass**

Run: `node --check addon/popup.js; node --check addon/perf-utils.js; node --test scripts/perf-unit-tests.mjs`
Expected: PASS (Task 1–3 tests pass).

- [ ] **Step 5: Commit**

```powershell
git add addon/popup.js addon/perf-utils.js scripts/perf-unit-tests.mjs; git commit -m "perf: add SWR persistent cache for Popup sobjectsList"
```

---

### Task 4: Optimize Data Export Filtering, `Query Label` Input, and Batch Redraws (`addon/perf-utils.js`, `addon/data-export.js`)

**Files:**
- Modify: `addon/perf-utils.js`
- Modify: `addon/data-export.js:1-165,2486-2635,3325-3345,3500-3510`
- Test: `scripts/perf-unit-tests.mjs`

**Interfaces:**
- Consumes & Produces in `addon/perf-utils.js`:
  - `export function createDebouncer(fn, delayMs)` -> `{trigger(...args), flush(...args), cancel()}`
  - `export function createThrottler(fn, intervalMs)` -> `{trigger(...args), flush(), cancel()}` (renders first call immediately when `intervalMs` elapsed, coalesces intermediate bursts, executes trailing update on interval/flush).

- [ ] **Step 1: Write failing unit tests for `createDebouncer` and `createThrottler` in `scripts/perf-unit-tests.mjs`**

- `test("createDebouncer coalesces rapid calls and supports immediate flush on clear/filter change (Review Focus)")`:
  - Triggers 5 rapid calls within 10ms (`delayMs = 150`); verifies `fn` count is 0 before delay, 1 after delay with final argument (`"abc"`).
  - Triggers `trigger("x")` then `flush("")` (simulating clearing Filter Results): verifies immediate execution with `""` and pending timer cancelled so `fn` does not fire `"x"` later.
- `test("createThrottler fires first batch immediately, throttles bursts, and cancels cleanly on stop/restart (Review Focus)")`:
  - Calls `trigger` 4 times rapidly (`intervalMs = 200`): first call executes synchronously (`count === 1`), next 3 coalesce into trailing update after `flush()` or interval (`count === 2`).
  - Calling `cancel()` prevents pending trailing call from firing.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test scripts/perf-unit-tests.mjs`
Expected: FAIL because `createDebouncer` and `createThrottler` do not exist in `addon/perf-utils.js`.

- [ ] **Step 3: Implement `createDebouncer` and `createThrottler` in `addon/perf-utils.js` and wire them + `QueryLabelInput` into `addon/data-export.js`**

- In `addon/perf-utils.js`, implement `createDebouncer(fn, delayMs)` and `createThrottler(fn, intervalMs)`.
- In `addon/data-export.js`:
  1. **Filter Results debounce (`150 ms`)**:
     - Store `this.resultsFilterDebouncer = createDebouncer((value) => { this.exportedData?.updateVisibility(...); this.updatedExportedData(); this.didUpdate(); }, 150)` on `Model` (and keep `this.resultsFilter = value` updated immediately so the `<input>` remains responsive without waiting 150 ms!).
     - Update `onResultsFilterInput(e)` to update `model.resultsFilter = e.target.value`, re-render input value locally (or inside a small `ResultFilterBar` component / minimal `didUpdate` avoided? Note: Wait—if `<input value={resultFilterValue}>` lives in `App.render`, updating `ResultFilterInput` locally OR calling lightweight local state avoids full `App` re-render on each keystroke AND delays `updateVisibility` by 150 ms! Extract a tiny `QueryLabelInput` AND `FilterResultsInput` local state helper or sync `value` via local component state + `componentWillReceiveProps` when `model.resultsFilter` clears).
     - `setResultsFilter(value, {immediate = false} = {})`: when `immediate || value === ""` (e.g., field/operator change or cleared box), call `this.resultsFilterDebouncer.flush(value)`; otherwise `trigger(value)`. Cancel pending debouncer at start of `doExport()`.
  2. **`Query Label` isolation (`QueryLabelInput`)**:
     - Add small React component `QueryLabelInput` in `addon/data-export.js` managing `{value: props.value}` with `componentWillReceiveProps(nextProps)` (syncing when `selectSavedEntry()` / external state changes `model.queryName`). `onChange` updates `model.queryName = e.target.value` and `this.setState({value: e.target.value})` **without** calling root `model.didUpdate()`.
  3. **Throttle mid-export redraws (`doExport()`)**:
     - Create `const throttledBatchRefresh = createThrottler(() => { vm.markPerf(); vm.updatedExportedData(); vm.didUpdate(); }, 200)`.
     - Cancel previous export's throttler in `stopExport()` / start of `doExport()`.
     - Inside `batchHandler`: for intermediate unfinished pages/batches, call `throttledBatchRefresh.trigger()` instead of synchronous `markPerf()/updatedExportedData()/didUpdate()`. On final completion (`recs == 0` or finished) or abort, `throttledBatchRefresh.cancel()` and run the final `vm.markPerf(); vm.updatedExportedData(); vm.didUpdate();` immediately.

- [ ] **Step 4: Run tests and syntax check to verify pass**

Run: `node --check addon/perf-utils.js; node --check addon/data-export.js; node --test scripts/perf-unit-tests.mjs`
Expected: PASS (Task 1–4 tests pass).

- [ ] **Step 5: Commit**

```powershell
git add addon/perf-utils.js addon/data-export.js scripts/perf-unit-tests.mjs; git commit -m "perf: debounce Filter Results, isolate Query Label state, and throttle batch redraws"
```

---

### Task 5: Switch All React HTML Pages to Minified Production React & Update Docs

**Files:**
- Modify: `addon/apex-code.html`, `addon/apex-runner.html`, `addon/data-export.html`, `addon/data-import.html`, `addon/data-transfer.html`, `addon/dependency.html`, `addon/explore-api.html`, `addon/flow-analyze.html`, `addon/formula-helper.html`, `addon/inspect.html`, `addon/limits.html`, `addon/log.html`, `addon/metadata-retrieve.html`, `addon/options.html`, `addon/org-analyzer.html`, `addon/popup.html`, `addon/streaming.html`
- Modify: `CHANGES.md`, `README.md`

**Interfaces:**
- Consumes: Existing `addon/react.min.js` (`21 KB`) and `addon/react-dom.min.js` (`124 KB`), plus Tasks 1–4 deliverables.
- Produces: Faster cold load & production React reconciler across all 17 React extension pages, with `scripts/release-build.js` remaining compatible.

- [ ] **Step 1: Verify target `.html` files exist and confirm `scripts/release-build.js` compatibility**

Run: `Select-String -Path addon/*.html -Pattern "react(\.min)?\.js"`
Expected: Lists the 17 `.html` files loading `react.js` and `react-dom.js`. Confirm `addon/react.min.js` and `addon/react-dom.min.js` exist in `addon/`.

- [ ] **Step 2: Update all 17 `.html` files to load `react.min.js` and `react-dom.min.js`**

Replace `<script src="react.js"></script>` -> `<script src="react.min.js"></script>` and `<script src="react-dom.js"></script>` -> `<script src="react-dom.min.js"></script>` in all 17 files. Update `CHANGES.md` and `README.md` under Recent Fixes & Improvements.

- [ ] **Step 3: Run verification suite across all modified files**

Run:
1. `Select-String -Path addon/*.html -Pattern "react\.js|react-dom\.js"` -> Expected: **0 matches** (only `.min.js` remains).
2. `node --check` on `addon/cache.js`, `addon/perf-utils.js`, `addon/data-load.js`, `addon/popup.js`, `addon/data-export.js`, `scripts/perf-unit-tests.mjs` -> Expected: exit 0.
3. Trailing whitespace & tab scan matching `.eslintrc.js` across all modified `.js`/`.mjs` files -> Expected: 0 bad lines.
4. `node --test scripts/perf-unit-tests.mjs` -> Expected: all tests PASS.

- [ ] **Step 4: Commit**

```powershell
git add addon/*.html CHANGES.md README.md; git commit -m "perf: load production react.min.js bundles across extension pages and update docs"
```

---

## Self-Review Checklist (Verified Inline)
1. **Spec coverage**: Cache SWR + LRU (`Task 1`), `DescribeInfo` + `reloadAll()` (`Task 2`), Popup `loadSobjects()` SWR (`Task 3`), `data-export.js` debounce/label/throttle (`Task 4`), 17 HTML production React + docs (`Task 5`) — every requirement in `2026-12-13-extension-performance-design.md` maps 1:1 to a task.
2. **Step scan & consistency**: Method signatures (`getCacheEntry`, `setBoundedCache`, `removeCacheByPrefix`, `SWR_STALE_MS`, `createDebouncer`, `createThrottler`, `loadSobjectsWithSWR`) match verbatim between `Interfaces` blocks and dependent tasks. No TBD or placeholder steps.
3. **Review Focus coverage**: All 5 failure modes (`cross-org/missing instanceHostname`, `MV3 storage quota LRU + retry`, `reloadAll() invalidation`, `Popup offline background error preservation`, `filter clear + stopExport() timer cleanup`) have explicit tests in their owning tasks.
