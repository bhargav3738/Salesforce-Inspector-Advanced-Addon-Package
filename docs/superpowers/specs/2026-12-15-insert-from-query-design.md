# Design: Insert New Records from Query Results Without `Id`

## Intent & Why

Admins frequently clone records such as `PermissionSetAssignment` across users (for example, querying `SELECT AssigneeId, PermissionSetId FROM PermissionSetAssignment WHERE AssigneeId = '...'` to assign the same permission sets to another user). Today, Export blocks inline cell editing whenever `Id` is not queried, forcing users to copy results into Excel, edit the column (such as `AssigneeId`), and paste back into Data Import.

This feature lets users edit query results inline in Data Export even when `Id` is omitted, optionally apply an edited value across all visible rows in the grid, and open Data Import (`Insert`) preloaded with those rows in one click.

## Goals

- Allow inline cell/row editing in Data Export for SObject queries that omit `Id`.
- Provide a row-level **Apply to all** action (when `Id` is absent) that copies the row's edited value(s) across all visible rows locally while preserving unedited columns (e.g., `PermissionSetId`).
- Provide a toolbar **Insert New Records** button in Data Export that opens `data-import.html` preloaded with visible rows (including local edits) and `action=create`.
- Respect active result filters (`getVisibleTable()`), custom CSV separators (`csvSeparator`), Tooling API queries, and non-ASCII characters.

## Non-Goals & Anti-Goals

- **Non-goal:** Executing inserts directly inside Data Export without opening `data-import.html` (Data Import already owns batching, field mapping, Bulk/Enterprise selection, and error reporting).
- **Non-goal:** Supporting `localStorage`/`dataKey` payload handoff for arbitrarily huge datasets in this iteration (deferred to a follow-up enhancement if URL length limits become an issue).
- **Non-goal:** Enabling inline editing or insert actions on `AggregateResult` queries, SOSL search results, Bulk query job previews, or non-Export `TableModel` consumers (`apex-runner.js`, `org-analyzer.js`, `streaming.js`). *(Design call: block all SOSL queries in insert-edit mode for consistency with `canTransfer()`, rather than scanning rows to distinguish single-object vs. multi-object SOSL; single-object SOSL can be relaxed in a follow-up if needed.)*
- **Anti-goal:** Dropping unedited columns during cloning (unlike `Apply all` for updates, which only sends `"Id"` + edited fields), or accidentally issuing `PATCH` calls (`Save` / `Save all`) when `Id` is absent.

## Constraints

- **Architecture & stack:** Plain ES2020 modules in `addon/` using `React.createElement` (`h`), no bundler/JSX (`CLAUDE.md`).
- **Linting & tests:** Must pass `npm run eslint` (`.eslintrc.js`) and extend browser tests in `addon/data-export-test.js`.
- **Isolation of other `TableModel` callers:** `apex-runner.js`, `org-analyzer.js`, and `streaming.js` instantiate `TableModel` without `localEditOnly`; editing without `Id` must be opt-in via a `TableModel` option (`allowEditWithoutId: true`) passed only by `data-export.js`.
- **URL handoff compatibility:** Must remain compatible with `data-import.js`'s existing `data=` query parameter contract (`host`, `data`, `sobject`, `action`, `apitype`).

## Approaches Considered

1. **Approach 1 (Selected): Local grid edits + URL `data=` handoff**
   - Enable local-only editing in `TableModel` when `allowEditWithoutId` is set and `Id` is absent, add row-level **Done** / **Apply to all** buttons, and add a toolbar **Insert New Records** button that serializes `getVisibleTable()` to UTF-8-safe base64 in `?data=...&action=create`.
   - *Pros:* Small, self-contained change reusing `RecordTable.csvSerialize()` and `data-import.js`'s existing `data=` + `skipAllUnknownFields()` pipeline.
   - *Cons:* Bound by URL length limits for very large/wide result sets.
2. **Approach 2: Local grid edits + `localStorage` payload handoff (`dataKey=`)**
   - Same grid UI, but stores serialized CSV in `localStorage` under a temporary key instead of the URL.
   - *Pros:* Scales to multi-megabyte payloads.
   - *Cons:* Adds cross-tab storage key lifecycle and stale-key cleanup complexity; easy to upgrade to later without changing the Export UI.
3. **Approach 3 (Dropped): In-page insert modal inside Data Export**
   - *Why dropped:* Duplicates Data Import's batching, validation, and error-handling UI and goes against opening the Import page.

## Design Details

### 1. Opt-in Local Editing Without `Id` (`addon/record-table.js` & `addon/data-export.js`)

- `data-export.js` instantiates `this.tableModel = new TableModel(sfHost, this.didUpdate.bind(this), {allowEditWithoutId: true});`.
- Add helper `hasIdColumn()` on `TableModel` (case-insensitive check on `this.data?.table?.[0]` for `"id"`), fixing the existing case-sensitivity bug in `editCell` (`"Id"` vs `"id"`).
- `data-export.js` records `exportedData.isSearch = vm.isSearchMode()` when creating `RecordTable` in `doExport`, so edit/insert eligibility depends on the exported dataset itself rather than live editor text.
- Add helper `isRowInsertEditable(row)` (or check in `editRow`/`editCell`): when `hasIdColumn()` is false and `!this.options.localEditOnly`, editing is allowed only if `this.options.allowEditWithoutId` is true, `!this.data?.isSearch`, AND the row/table has a concrete SObject type (`tableRow[0]?.attributes?.type` exists and is not `"AggregateResult"`).
- Existing field guards remain active: skip `Id`, `CreatedById`, `LastModifiedById`, `CreatedDate`, `LastModifiedDate`, linkable non-ID object cells, and dot-notation/subquery columns (`.`).
- Track `this.hasLocalEdits = false` on `TableModel` (reset to `false` on `dataChange(newData)` when a new query result loads; set to `true` when edits are made/applied), and track per-cell dirty state (`isDirty: true` when modified via `setEditCell` on input/suggestion selection) so `editRow` (which opens all editable cells in a row) does not treat untouched cells as edited.

### 2. Row-Level Edit Controls (`addon/record-table.js`)

In `ScrollTableRow`:
- When `row.cells.some(c => c.isEditing)` is true:
  - **If `model.hasIdColumn()` is true:** Keep existing `Save` and `Apply all` buttons unchanged.
  - **If `model.hasIdColumn()` is false (insert-edit mode):**
    - Do **not** render `Save` (no `Id` to PATCH).
    - Render **Done** (commits the row's edited values locally into `data.table` and exits edit mode via `endEdit(row.id)`, setting `hasLocalEdits = true`).
    - Render **Apply to all** (`doApplyAllLocal(row.id)`): *(Design call)* selects the cells on `row` that were actually modified (`c.isDirty === true`, or if none are `isDirty` and exactly one cell on `row` has `isEditing === true`, uses that single cell so double-clicking a cell whose existing value you want to copy works without retyping). It writes each selected cell's `dataEditValue` into `data.table[r][cellIdx]` for **all visible data rows** (`this.data.rowVisibilities[r] !== false`, skipping header `r === 0`), clears `isEditing` on `row` (and updates any matching `editedRows` entries so stale textarea values don't linger), sets `hasLocalEdits = true`, and calls `didUpdate()`. Untouched cells opened by `editRow` (such as `PermissionSetId`) stay intact per row.

### 3. Toolbar Controls & Import Handoff (`addon/data-export.js` & `addon/data-import.js`)

- **`Save all` guard (`data-export.js`):** Only show `Save all` when `model.tableModel.hasIdColumn()` is true (in addition to having pending `dataEditValue != null`), preventing `doSaveAll()` from running without an `Id`.
- **`canInsert()` (`data-export.js`):** Returns true when:
  - `this.exportedData != null`
  - `!this.isWorking` / `!this.exportStatus.includes("Exporting")`
  - `this.apiType !== "bulk"` and `!this.exportedData.isSearch`
  - `!this.hasIdColumn()` (derived from `exportedData.table[0]` case-insensitively)
  - SObject type is known and insertable: `this.getExportedSObject()` returns a non-empty type and `!== "AggregateResult"`
  - Visible row count is `> 0` and `records.length < 20001`
  - At least one local edit exists (`this.tableModel.hasLocalEdits || this.tableModel.hasPendingEdits()`).
- **`Insert New Records` button (`data-export.js`):** Rendered in `.button-group` (see **Left to the Builder** below regarding always-visible disabled vs. conditional rendering when `!hasId`; placing it beside `Delete Records` and highlighting it when `model.canInsert()` makes the action easy to spot once edited).
- **`insertRecords(e)` (`data-export.js`):**
  1. Flush any open inline edits into `data.table` (`this.tableModel.commitPendingLocalEdits()`) so the user does not have to click **Done** first if a cell textarea is still open.
  2. Serialize `this.exportedData.csvSerialize(getSeparator())` (which uses `getVisibleTable()`, honoring active filters and `skipTechnicalColumns`).
  3. Encode CSV as UTF-8-safe base64 (`TextEncoder` bytes → binary string → `window.btoa`).
  4. Open `data-import.html` with `URLSearchParams`:
     - `host`: `this.sfHost`
     - `data`: encoded CSV
     - `sobject`: resolved SObject type (e.g., `PermissionSetAssignment`)
     - `action`: `sobject.endsWith("__mdt") ? "upsertMetadata" : "create"` (since `data-import.js` switches `__mdt` to the Metadata API, matching how `delete` maps to `deleteMetadata`)
     - `apitype`: `"Tooling"` if `this.queryTooling || this.apiType === "tooling"`
- **`data-import.js` UTF-8 decode:** Update base64 decoding (`args.has("data")`) to decode UTF-8 bytes via `TextDecoder` (falling back safely if needed; UTF-8 decode is backward-compatible with all ASCII payloads).

## Left to the Builder

- Exact button styling/CSS class reuse (`.highlighted` vs `.button-brand`, tooltip copy).
- Whether **Insert New Records** is always rendered (disabled until `!hasId && hasEdits`) like **Delete Records**, or conditionally rendered when `!hasId` and edited (either satisfies the spec; keeping it visible/disabled with a tooltip or showing it on edit should match `.button-group` layout).
- Unit tests in `addon/data-export-test.js` (and `data-import-test.js` if touching UTF-8 decoding), plus updating `CHANGES.md` and `docs/how-to.md`.
