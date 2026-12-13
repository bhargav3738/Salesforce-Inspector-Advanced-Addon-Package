# Extension Performance Optimization Design (Approach B: Stale-While-Revalidate)

**Date:** 2026-12-13  
**Branch:** `Superpower-Edits`  
**Status:** Draft (Pending Builder Check & User Approval)

---

## Intent & Why

Salesforce Inspector Advanced currently feels slow during everyday use—especially when opening the extension popup, opening **Data Export**, filtering exported rows, or exporting >2,000-row datasets.

Code inspection surfaced three concrete causes:
1. **Uncached Salesforce metadata on every open**: `addon/cache.js` exists (`chrome.storage.local` + `cacheTTLHours`), yet `popup.js` (`AllDataBox.loadSobjects()`) only caches `User` describe and re-runs `/sobjects/`, `/tooling/sobjects/`, and paginated `EntityDefinition` queries on every popup open. Likewise, `DescribeInfo` in `addon/data-load.js` only caches in JS memory and re-fetches `describeGlobal` and per-object `/describe/` on every new tab.
2. **React development runtime loaded on every unpacked page**: All 17 React HTML pages in `addon/*.html` load unminified `react.js` (`127 KB`) + `react-dom.js` (`619 KB`) instead of `react.min.js` (`21 KB`) + `react-dom.min.js` (`124 KB`), adding ~600 KB of extra JS parse/eval and slow React 15 dev-mode runtime validation on every render. `scripts/release-build.js` only swaps them during release builds.
3. **Unthrottled UI hot paths in `addon/data-export.js`**: Every keystroke in **Filter Results** scans all exported records and re-renders the entire page; every keystroke in **Query Label** re-renders the entire `App` tree; and multi-page (`nextRecordsUrl`) / batched (`$1`) exports redraw `ScrollTable` and `App` on every 2,000-record page.

**Why Approach B (Stale-While-Revalidate):** The user wants the extension to feel fast everywhere while still automatically picking up schema changes (new custom objects/fields in Setup) without needing manual cache clears or risking stale autocomplete.

---

## Goals, Non-Goals, and Anti-Goals

### Goals
- Make Popup object lookup (`AllDataBox`) and Data Export autocomplete (`DescribeInfo`) populate in milliseconds on repeat opens using persisted org metadata.
- Keep persisted metadata automatically fresh via quiet background revalidation (Stale-While-Revalidate) without blocking UI interaction or spinning loading indicators when cached data is already shown.
- Switch all 17 React extension pages in `addon/` to load production React (`react.min.js` + `react-dom.min.js`) so GitHub ZIP / unpacked installs get production speed immediately.
- Eliminate keystroke lag (`Filter Results`, `Query Label`) and mid-export table stuttering (`doExport()`) in `addon/data-export.js`.
- Add zero-dependency Node unit tests covering cache SWR/eviction, debounce/throttle helpers, and `DescribeInfo` cache integration.

### Non-Goals
- Migrating away from unbundled ES modules + React 15 to a build pipeline (Vite/Webpack) or React 18+.
- Rewriting `editorAutocompleteHandler`'s SOQL/SOSL/GraphQL parser or micro-optimizing negligible header scans (`canDelete()`, `getSearchFields()`).
- Caching Salesforce record data (`query`, `queryAll`, `Bulk` results, or user records)—only schema/metadata is cached.
- Adding `unlimitedStorage` permission to `addon/manifest-chrome.json` / `addon/manifest-firefox.json`.

### Anti-Goals
- Do **not** show loading spinners or disrupt active user typing/cursor state during silent background metadata refreshes.
- Do **not** share cached metadata across different Salesforce orgs or API versions (`instanceHostname` + `apiVersion` isolation is mandatory).
- Do **not** let `chrome.storage.local` 10 MB quota errors break metadata loading; storage failures must fail silently and fall back to network/in-memory behavior.
- Do **not** break `npm run chrome-release-build` / `firefox-release-build` (`scripts/release-build.js`), `addon/test-framework.html`, or **Options → API → Clear cache** (`clearAllCache()`).

---

## Constraints

- Plain ES modules + React 15.4.0 (`React.createElement`), directly loadable via Chrome **Load unpacked** with no build step.
- Follows `.eslintrc.js` formatting rules (2-space indent, double quotes, semicolons, `operator-linebreak: "before"`, etc.).
- `manifest-chrome.json` / `manifest.json` has `"permissions": ["cookies", "storage"]` (no `unlimitedStorage`, ~10 MB Chrome MV3 `chrome.storage.local` limit).
- `DescribeInfo` is shared across `data-export.js`, `data-import.js`, `data-transfer.js` (including cross-org connections on `source`/`target`), `apex-code.js`, `apex-runner.js`, `dependency.js`, `formula-helper.js`, `options.js`, and `org-analyzer.js`.

---

## Approaches Considered

1. **Approach A: Cache-First with TTL + Manual Refresh Button**
   - Uses `cache.js` within `cacheTTLHours` (24h default) with zero background network calls until TTL expires or user clicks Refresh/Clear Cache.
   - *Trade-off*: Lowest Salesforce API usage, but newly deployed fields/objects remain invisible until manual refresh/TTL expiry.
2. **Approach B: Stale-While-Revalidate (SWR) Metadata Cache + Production React + Hot-Path Throttling** *(Selected)*
   - Renders cached metadata immediately (~5 ms), then silently revalidates in the background when cached entries exceed a short freshness threshold (e.g., 5 minutes), updating in place only when metadata changes.
   - *Trade-off*: Instant UI plus automatic freshness for schema edits, at the cost of one quiet background refresh after the freshness window elapses.
3. **Approach C: Bundler & Framework Rewrite (Vite + React 18 + Virtualized Grid)** *(Ruled out)*
   - Breaks the repository's zero-build unpacked extension philosophy and direct GitHub ZIP loading.

---

## Architecture & Design Decisions

### 1. Metadata SWR Cache & Quota Management (`addon/cache.js`)

Extend `addon/cache.js` alongside existing `getCache`, `getCacheRaw`, `setCache`, `removeCache`, `clearAllCache`:

- **Entry shape**: Keep `{data, timestamp: Date.now()}` under `sfInspectorCache_<key>` (preserving compatibility with `clearAllCache()`, which deletes all `sfInspectorCache_*` keys).
- **`getCacheEntry(key, staleAfterMs)`**:
  - Reads `sfInspectorCache_<key>`.
  - If missing or `Date.now() - entry.timestamp > getTtlMs()` (from `cacheTTLHours`, default 24h), deletes and returns `null`.
  - Otherwise returns `{data: entry.data, timestamp: entry.timestamp, isStale: staleAfterMs > 0 && (Date.now() - entry.timestamp > staleAfterMs)}`.
  - Keep `getCache(key)` returning `entry ? entry.data : undefined` so existing callers (`userDescribe`, `flow`, etc.) continue working identically.
- **LRU eviction / storage budget (`setBoundedCache` or sobject-describe cap)**:
  - Individual `/sobjects/<Object>/describe/` payloads can reach 200 KB–2 MB in large Salesforce orgs, risking the 10 MB `chrome.storage.local` limit.
  - Maintain a lightweight index key `sfInspectorCache_describeIndex` (or prefix scan over `sfInspectorCache_sobjectDescribe_`) tracking `{key, lastAccessed, approxBytes}` and cap persistent per-object describes to a bounded budget (e.g., max **25** `sobjectDescribe` entries or **~4 MB** total cache budget for per-object describes), evicting least-recently-used entries before writing new ones.
  - Wrap writes in try/catch (and on quota error, evict oldest describe entries once and retry write, otherwise skip silently).
- **Default freshness window**: `5 * 60 * 1000` ms (5 minutes) for background SWR revalidation (capped by `getTtlMs()` if the user configured `cacheTTLHours` smaller than 5 minutes).

### 2. Popup Object List SWR (`addon/popup.js`)

In `AllDataBox.loadSobjects()`:

- **Cache key**: `"popupSobjects_" + (sfConn.instanceHostname || this.props.sfHost) + "_" + apiVersion`
  - Guard: Wait/check for valid org host (`sfConn.instanceHostname || this.props.sfHost`). Never read/write without a non-empty org key.
- **Startup flow**:
  1. Immediately check `getCacheEntry(cacheKey, SWR_STALE_MS)`.
  2. If cached `list` exists: populate `sobjectsList` and set `sobjectsLoading: false, sobjectsError: false` immediately (re-triggering active search matches on `AllDataSearch` just like `publishSobjects`).
  3. If `!cached || cached.isStale`: run the existing `/sobjects/`, `/tooling/sobjects/`, and `EntityDefinition` fetches **without** clearing or blanking the already-rendered cached `sobjectsList` and **without** turning `sobjectsLoading` back to `true` when cached data is already displayed (quiet background refresh, `{logErrors: false}`).
  4. On network completion, call `setCache(cacheKey, list)` and publish the updated `list` **only if** `_isMounted` and content actually changed (`changed` signature check or JSON equality/length+hash check so React doesn't needlessly re-render identical data or disrupt active typing).
  5. Note: On **hard cache miss** (`!cached`), preserve exact existing progressive behavior (`sobjectsLoading: true` until done, progressive `publishSobjects(false)` after `regularApi` / `toolingApi` arrive, `sobjectsError: true` only if all APIs fail and `list.length === 0`).
- **Explicit refresh**: Add a small `refreshSobjects()` support (e.g., when user clicks retry or clears cache / reloads) or hook existing error-retry path cleanly.

### 3. Shared `DescribeInfo` SWR Caching (`addon/data-load.js`)

All tools sharing `DescribeInfo` (`data-export.js`, `data-import.js`, `data-transfer.js`, `apex-code.js`, `apex-runner.js`, `dependency.js`, `formula-helper.js`, `org-analyzer.js`) benefit automatically.

- **Key isolation**: Compute an org prefix from `(conn.instanceHostname || "")` + `apiVersion` (e.g. `globalDescribe_<host>_v<ver>_<tool|data>` and `sobjectDescribe_<host>_v<ver>_<tool|data>_<sobjectLower>`).
  - If `!conn || !conn.instanceHostname` (e.g., unit test mocks or before session init), skip `cache.js` reads/writes cleanly and behave identically to today's in-memory `DescribeInfo`.
- **Global describe (`getGlobal`)**:
  - Cache stores a compact global object metadata projection or raw `DescribeGlobalResult` (`{sobjects: res.sobjects.map(...)}`). (Retaining exact `res.sobjects` properties used across callers avoids breaking `data-transfer` / `inspect` / `dependency`.)
  - On `"pending"` -> `"loading"`: race/resolve `getCacheEntry(globalKey, SWR_STALE_MS)` first!
    - **If cache hit**: hydrate `apiDescribes.global.globalDescribe`, populate `apiDescribes.sobjects` map, set `globalStatus = "ready"`, call `didUpdate()`, and settle `apiDescribes.global.promise` immediately **without calling `spinFor()`** if cache hit (then if `isStale`, fire a silent background `conn.rest(...)` refresh that overwrites `apiDescribes` + cache + calls `didUpdate()` only if `res.sobjects` metadata changed).
    - **If cache miss**: call `spinFor(apiDescribes.global.promise)` and run `conn.rest(...)` as today, saving via `setCache(globalKey, res)` on success.
- **Per-object describe (`describeSobject` / `describeSobjectPromise`)**:
  - Same SWR pattern per `<sobjectLower>`:
    - On cache hit: set `sobjectStatus = "ready"`, `sobjectDescribe = cached.data`, call `didUpdate()` / `onUpdate()`, skip `spinFor()`, and if `isStale`, quietly revalidate in the background (`{logErrors: false}`), updating in-memory + bounded LRU cache + calling `didUpdate()` only on meaningful diff.
    - On cache miss: `spinFor` + `conn.rest(sobjectInfo.global.urls.describe)` + store via bounded describe cache (`setBoundedDescribeCache`).
- **`reloadAll()` (called by Data Export & Apex Runner reload buttons)**:
  - Clears in-memory `sobjectAllDescribes = initialState()` **and** removes cached global & object describe keys for that `(conn.instanceHostname, apiVersion)` org before calling `didUpdate()` so reload truly bypasses stale cache.

### 4. Production React Bundles (`addon/*.html` & `scripts/release-build.js`)

- Update all 17 React HTML pages (`apex-code.html`, `apex-runner.html`, `data-export.html`, `data-import.html`, `data-transfer.html`, `dependency.html`, `explore-api.html`, `flow-analyze.html`, `formula-helper.html`, `inspect.html`, `limits.html`, `log.html`, `metadata-retrieve.html`, `options.html`, `org-analyzer.html`, `popup.html`, `streaming.html`) to load:
  ```html
  <script src="react.min.js"></script>
  <script src="react-dom.min.js"></script>
  ```
- Verify `scripts/release-build.js`:
  - Keeping `.min.js` in HTML files makes `replace.sync` in `release-build.js` a harmless no-op (no longer matches `react.js` / `react-dom.js`), while still excluding `addon/react.js` and `addon/react-dom.js` from release bundles cleanly.
  - Double-check `addon/test-framework.html` and `addon/options.js` (remember React `15.4.0` dev vs prod both support `React.Component`, `this.refs`, `React.PureComponent`, and `React.createElement`; test `options.html`, `data-export.html`, and `popup.html` smoke loads!).

### 5. `addon/data-export.js` Hot-Path Responsiveness

Keep `data-export.js` focused on three surgical, high-ROI changes:

1. **Debounce `Filter Results` (`onResultsFilterInput` → `setResultsFilter`)**:
   - Store the immediate input value in UI/model state for controlled `<input value=...>` responsiveness (or update local component state immediately on input so cursor never jumps) while debouncing `exportedData.updateVisibility(...)` + `updatedExportedData()` + `didUpdate()` by **150 ms**.
   - Bypass debounce (`immediate`) when `onSearchSelectField`, `onSearchSelectOperator`, or empty clear (`""`) occurs, and clean up pending timer on unmount/new export.
2. **Stop root `App` re-renders on every keystroke in `Query Label` (`onSetQueryName`)**:
   - Extract or localize `Query Label` input state into a small React component (or keep `model.queryName` synced directly without calling root `model.didUpdate()` per character, syncing cleanly when `selectSavedEntry` loads a saved query or `addToHistory` / `removeFromHistory` runs).
3. **Throttle mid-export table & status updates in `doExport()` (`batchHandler`)**:
   - Render the **first** batch immediately (`exportedData.records` shown right away) and the **final** completion immediately.
   - For intermediate `nextRecordsUrl` pages / `$1` batches (`isWorking === true`), throttle `markPerf()`, `updatedExportedData()`, and `didUpdate()` calls so the table recalculates and re-renders at most once every **200 ms** instead of synchronously on every 2,000-record chunk.
4. *(Builder check / safety)* Confirm any helper functions extracted for debounce/throttle or cache key/LRU management are cleanly exportable or testable in Node without browser globals.

---

## Testing & Verification Strategy

Because `node_modules` is not installed locally (and live Salesforce unit tests require deploying `test/` metadata to a sandbox via `test-framework.html`):

1. **Zero-dependency Node unit test script** (e.g., `scripts/perf-unit-tests.mjs` or existing test module):
   - Test `cache.js`: `getCacheEntry` hit/stale/expired behavior, `cacheTTLHours` overrides, LRU bounded eviction under describe cap, `clearAllCache()`, and graceful failure when `storage.local.set` throws quota error.
   - Test `data-load.js` `DescribeInfo`: cache hit hydration without `spinFor`, stale background revalidation triggering `didUpdate` only on diff vs identical response, multi-org isolation (`conn.instanceHostname`), and `reloadAll()` cache clearing.
   - Test `data-export.js` / `popup.js` helpers: filter debounce coalescing + immediate clear/field change, batch redraw throttling preserving first + last updates.
2. **Syntax & bundle checks**:
   - `node --check` on all edited JS modules.
   - Verify every `<script src="react*.js">` across all `addon/*.html` points to `react.min.js` / `react-dom.min.js`, verify `scripts/release-build.js` compatibility, and run formatting checks matching `.eslintrc.js` (no tabs, trailing whitespace, missing semicolons/EOF newlines).
3. **Manual Chrome verification**:
   - Reload unpacked extension, verify Popup cold vs warm open (Network tab shows 0 blocking calls on warm open; quiet background refresh only after stale window), Data Export autocomplete instant load + Refresh (`autocompleteReload`), Filter Results typing on multi-thousand-row export, and Query Label typing.

---

## What's Left to the Builder

- Exact change-detection comparison helper used by SWR (`sobjectsList`, `globalDescribe`, `sobjectDescribe`) so identical background responses skip redundant `didUpdate()` calls cleanly.
- Exact LRU index storage key name and byte-estimation heuristic (`JSON.stringify(...).length`) for bounded `sobjectDescribe` caching.
- Clean component boundary for `Query Label` input state in `data-export.js` so `selectSavedEntry()` still updates the visible label cleanly when picking a saved query.
