# Salesforce Inspector Advanced — Custom Addon Package

Chrome and Firefox browser extension that adds a metadata and productivity layer on top of the standard Salesforce UI for admins, developers, and integrators.

This repository (`bhargav3738/Salesforce-Inspector-Advanced-Addon-Package`) is a customized fork of [Salesforce Inspector Advanced](https://github.com/dufoli/Salesforce-Inspector-Advanced) (by Olivier Dufour), which itself builds on [Salesforce Inspector Reloaded](https://github.com/tprouvot/Salesforce-Inspector-reloaded) and the original [Salesforce Inspector](https://github.com/sorenkrabbe/Chrome-Salesforce-inspector) by Søren Krabbe.

---

## Table of Contents

- [Recent Fixes & Improvements in This Fork](#recent-fixes--improvements-in-this-fork)
- [Features](#features)
- [Security and Privacy](#security-and-privacy)
- [Use with an External Client App](#use-with-an-external-client-app)
- [Local Installation & Development](#local-installation--development)
  - [Chrome / Edge](#chrome--edge)
  - [Firefox](#firefox)
  - [Reloading After Code Changes](#reloading-after-code-changes)
  - [Unit Tests](#unit-tests)
  - [Linting](#linting)
- [Design Principles](#design-principles)
- [About & License](#about--license)

---

## Recent Fixes & Improvements in This Fork

All user-facing updates are also tracked in [CHANGES.md](./CHANGES.md).

### 1. Data Export — Saved Queries, Favorites & History (`addon/data-export.js`, `addon/history-box.js`, `addon/data-export.css`)
- **Fixed saved queries overwritten or disappearing**:
  - Saved queries in `Favorite` are no longer overwritten by matching entries in `queryTemplates`, and saving multiple queries with the same SQL under different labels or API types (`query` / `tooling` / `bulk`) no longer overwrites earlier entries.
  - Unnamed saved queries containing colons (e.g., ISO timestamps like `2026-01-01T00:00:00Z`, GraphQL syntax, or comments) are no longer split and truncated at the first `:`; legacy `label:query` parsing now only applies when `name` is absent and the query matches `/:\s*(select|find)[\S\s]*$/i`.
  - Saved queries now show brief `"Saved ✓"` button feedback, guard against empty saves, restore `apiType` (including `bulk`) from history on load, and wrap query controls cleanly on narrower viewports.
- **Hardened `QueryHistory` and `HistoryBox` (`addon/history-box.js`)**:
  - Fixed `QueryHistory` constructor ordering so `compare` and `sorter` are assigned before `_get()` runs the initial sort.
  - Filtered out `null` and non-object `localStorage` entries safely, and preserved explicit tag deletions (instead of re-injecting the main object tag on every load).
  - Synced `HistoryBox` suggestions via `componentWillReceiveProps`, fixed `onFocus()` sorting with active search terms, fixed `onKeyDown()` `ArrowDown` bounds and empty-list `Enter` handling, improved icon/button click detection (`closest("button, input")`), saved renames cleanly on `onRenameBlur()`, and assigned unique listbox IDs.
  - Fixed `updateHistoryItem()` and `deleteHistoryItem()` to locate items reliably even after re-sorting or when `useToolingApi` is `undefined`.
- **Added unit tests** in `addon/data-export-test.js` covering saved queries with colons, template overlap, multi-API/multi-label saves, rename/tag updates, and deletion.

### 2. Popup — Users Tab Alias/Email Search, Pasted Whitespace & Record Detection (`addon/popup.js`, `addon/inspector.js`)
- **Users tab search by Alias and Email**:
  - Updated `AllDataBoxUsers.getMatches()` so the SOQL `WHERE` clause filters on `username`, `name`, `email`, and `alias` (matching the input placeholder `"Username, email, alias or name of user"`), and updated `resultRender()` to highlight alias matches and adjust the `"⚠ "` offset on inactive users.
- **Ignore leading/trailing whitespace when pasting or typing**:
  - Updated `AllDataSearch` to strip leading spaces on input (`trimStart()`) and trim pasted/dispatched queries (`trim()`) across **Users**, **Objects**, and **Shortcuts** without stripping spaces typed between words.
- **Fixed intermittent `"No record to display"` on record pages**:
  - Buffered `insextUpdateRecordId` messages arriving before `App` finishes mounting (`sfConn.getSession()` / sandbox detection) so the latest Salesforce URL is never dropped.
  - Published `sobjectsList` progressively as `regularApi` / `toolingApi` responses arrive instead of blocking on all `EntityDefinition` Tooling queries, and retried failed background `sobjects` loads when reopening the popup.
  - Replaced `await this.setState(...)` in `AllDataBoxSObject.updateSelection()` with React 15's `setState(..., callback)` so `loadRecordIdDetails()` always reads the updated selection.
- **Eliminated Chrome Extension Errors spam**:
  - Added `_isMounted` lifecycle guards in `AllDataBox`, `AllDataBoxUsers`, `AllDataBoxSObject`, `AllDataSearch`, and `Autocomplete` to prevent `setState()` warnings on unmounted components when switching tabs or closing the popup mid-request.
  - Tracked `pagehide` / `beforeunload` in `addon/inspector.js` and passed `{logErrors: false}` on background `loadSobjects` / `RecentlyViewed` calls so tab navigation or closing no longer logs `xhr.status == 0` network/abort noise.

### 3. Data Transfer — Duplicate Child Relationship Keys (`addon/data-transfer.js`)
- Disambiguated child relationships sharing the same `relationshipName` (such as multiple `FinanceTransactions` lookup fields on an object) by including `relationship.field` in React `key`s, tree paths, caches, and selection checks, fixing React `flattenChildren` duplicate-key warnings and allowing each relationship to render and toggle independently.

### 4. Apex Runner, Options & Background Service Worker (`addon/apex-runner.js`, `addon/options.js`, `addon/background.js`)
- **Apex Runner**: Kept multiple saved scripts with different labels and templates distinct in `getHistory()`, switched `Script Label` to React `onChange`, and removed a duplicate clipboard write in `onCopyScript()`.
- **Options (`addon/options.js`)**:
  - Added **Backup & Restore Saved Queries** under **Options → Data Export** with **Download Queries (.json)** and **Upload Queries (.json)** (smart merge by default with tag merging and legacy DevTools array support, plus optional **Replace existing** mode) and raised saved query capacity to 500 so saved queries survive manual extension updates across extension IDs.
  - Fixed a class-name operator-precedence bug and filtered invalid/`null` entries in `QueryTemplatesOption`.
- **Background (`addon/background.js`)**: Guarded `sender.tab?.cookieStoreId` in `getSfHost` and `getSession` so calls from extension popups without a tab do not throw.

### 5. Performance & Caching (`addon/cache.js`, `addon/data-load.js`, `addon/popup.js`, `addon/data-export.js`, `addon/perf-utils.js`, `addon/*.html`)
- **Stale-While-Revalidate (SWR) persistent metadata cache (`addon/cache.js`, `addon/data-load.js`, `addon/popup.js`, `addon/perf-utils.js`)**:
  - Added `SWR_STALE_MS` (5-minute freshness window), `getCacheEntry()`, and serialized LRU-bounded `setBoundedCache()` (defaulting to 25 entries / 4 MB approximate UTF-16 byte cap via `_describeIndex`) in `addon/cache.js`.
  - Updated `DescribeInfo` (`addon/data-load.js`) and Popup `sobjectsList` (`addon/popup.js` via `loadSobjectsWithSWR()`) to serve cached metadata immediately, skip redundant network fetches while fresh, and revalidate in the background when stale, updating UI only when signatures differ.
- **Data Export UI hot-path optimizations (`addon/data-export.js`, `addon/perf-utils.js`)**:
  - Debounced **Filter Results** typing by 150ms (`createDebouncer`), isolated **Query Label** input state in `QueryLabelInput` (`syncControlledInputState`) to avoid full-app re-renders per keystroke, and throttled multi-page batch result redraws to 200ms (`createThrottler`).
- **Production React across unpacked HTML pages (`addon/*.html`)**:
  - Switched all 17 React extension HTML pages to load minified `react.min.js` and `react-dom.min.js` directly in unpacked builds while keeping `scripts/release-build.js` compatible.

---

## Features

**Data**
- **Data Export**: SOQL, SOSL, and GraphQL editor with syntax highlighting, autocomplete (objects, fields, relationships, subqueries, `TYPEOF`, picklist/record type values), query formatting, sorting/filtering, inline editing, Bulk API support, history & favorites with tags, CSV download, and rich copy.
- **Data Import**: Bulk API and REST import, hard delete, assignment rules, inline editing of failed rows before retry, automatic skipping of relationship columns.
- **Data Transfer**: Copy records with related child/parent records to a sandbox without writing SOQL, automatic insertion ordering, ID remapping, and external ID upsert.
- **Inspect**: Field metadata, picklist values, roll-up summaries, formula definitions, and field usage analysis.

**Development**
- **Apex Runner**: Anonymous Apex, batch/queueable tracking, log polling, autocomplete for Apex classes/methods/inline SOQL, and AI-assisted generation.
- **Log Viewer & Profiler**: Zoomable flame chart, profiler, Apex class view, resource breakdown (SOQL, DML, callouts), search, and unit test execution with coverage.
- **Formula Helper**: Syntax-highlighted formula editor with autocomplete, client-side validation checks, and formatting (standalone and inline on Setup formula/validation pages).
- **Streaming**: Subscribe, monitor, publish, and register Platform Events, PushTopics, Change Data Capture, and Real-Time Event Monitoring events with timeline view.
- **API Explorer**: REST and SOAP request builder with templates, history, and saved requests.

**Analysis & Metadata**
- **Org Analyzer**: Rule-based health/security/performance analysis with deep links to Setup.
- **Flow Analyzer**: Flow best-practice, performance, and security checks from Flow Builder, version details, and old version cleanup.
- **Metadata Retrieve**: Search by type, name, folder, date, or modifier; `Recent changes` on source-tracked orgs; `package.xml` and translation export.
- **Dependency Viewer**: Interactive metadata dependency graph.

**Everyday**
- **Popup**: Quick search on Objects, Users, Shortcuts, and Org details; clone user, reset password, incognito login, LWC debug toggle, report-to-SOQL export.
- **Org Launcher**: Quick org switcher toolbar popup with drag-and-drop ordering, custom favicons, and per-org settings.
- **AI Assistant *(opt-in)***: Generate SOQL/Apex/Formulas and analyze flows with Agentforce, OpenAI, Mistral, or Anthropic.

---

## Security and Privacy

The extension communicates directly between your browser and Salesforce servers using official Salesforce APIs on behalf of the currently logged-in user. No Salesforce data is persisted externally. Browser `cookies` permission is used strictly to read Salesforce `sid` session cookies across Salesforce domains.

**AI features are strictly opt-in.** No data is sent to third-party AI providers unless you explicitly configure an API key (OpenAI, Mistral, or Anthropic) in Options and trigger an AI action. Agentforce requests stay inside your Salesforce org.

---

## Use with an External Client App

In orgs with **API Access Control** enabled, authenticate using OAuth 2.0 (PKCE) with an External Client App via the popup's lock icon or **Options → API**. See [docs/how-to.md](./docs/how-to.md) for setup details.

---

## Local Installation & Development

All extension source lives in `addon/` as plain unbundled ES modules, HTML, CSS, and production React (`react.min.js` / `react-dom.min.js`).

### Chrome / Edge

1. Download the repository ZIP from GitHub (or `git clone`) and extract it. (`addon/manifest.json` is included and preconfigured for Chrome MV3.)
2. Open `chrome://extensions/` and enable **Developer mode**.
3. Click **Load unpacked** and select the **`addon/`** folder (do not select the outer repository root folder).
   *(Optional: If developing and switching back from Firefox, run `npm run chrome-dev-build` to restore the Chrome manifest into `addon/manifest.json`.)*

### Firefox

1. Copy the Firefox MV2 manifest into `addon/manifest.json`:
   ```bash
   npm run firefox-dev-build
   ```
2. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → select `addon/manifest.json`.

### Reloading After Code Changes

- **Extension pages** (`data-export.js`, `history-box.js`, `popup.js`, `.html`/`.css`): Reload the unpacked extension via **Reload (↻)** on `chrome://extensions/` and refresh the open tab.
- **Service worker / manifest / content scripts** (`background.js`, `manifest.json`, `button.js`, `inspect-inline.js`, `formula-inline.js`): Click **Reload (↻)** on `chrome://extensions/` **and** refresh any open Salesforce tabs (`F5`).

### Unit Tests

Browser unit tests run against a real non-production Salesforce org via `addon/test-framework.html`:

1. Deploy `test/` metadata to a Developer/Sandbox org (`sf deploy metadata -d test/ -o <org-alias>`), set user language to English, enable *Allow users to relate a contact to multiple accounts*, ensure no namespace prefix, and assign the `SfInspector` permission set.
2. Open any extension page and replace the filename with `test-framework.html` (e.g., `chrome-extension://<id>/test-framework.html?host=<org-domain>` or append `&test=dataExportTest`).
3. Check the banner and DevTools Console for `"Salesforce Inspector unit test finished successfully"`.

### Linting

```bash
npm run eslint
```

---

## Design Principles

- Stay inactive until the user interacts with it — never alter Salesforce's own behavior simply by being installed.
- Manual, ad-hoc productivity tool (not a background automation framework).
- Efficiency and performance first; contextual autocomplete everywhere; always provide access to raw Salesforce API responses.
- Support admins, standard users, person accounts, multi-currency, large data volumes, and slow networks conservatively.

---

## About & License

- Upstream: [dufoli/Salesforce-Inspector-Advanced](https://github.com/dufoli/Salesforce-Inspector-Advanced) by Olivier Dufour & contributors.
- Ancestors: [Salesforce Inspector Reloaded](https://github.com/tprouvot/Salesforce-Inspector-reloaded) (Thomas Prouvot) and [Salesforce Inspector](https://github.com/sorenkrabbe/Chrome-Salesforce-inspector) (Søren Krabbe & Jesper Kristensen).
- License: [MIT](./LICENSE)
