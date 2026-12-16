# Insert New Records from Query Results Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow inline editing and one-click "Apply to all" on Data Export query results without an `Id` column, and add an **Insert New Records** toolbar button that opens Data Import preloaded for insert (`create`, or `upsertMetadata` for `__mdt`).

**Architecture:** `TableModel` (`addon/record-table.js`) gains an opt-in `allowEditWithoutId` mode (enabled only by `addon/data-export.js`) that permits local-only edits on non-aggregate, non-SOSL SObject rows, replaces row-level `Save`/`Apply all` with `Done`/`Apply to all` when `Id` is absent, and tracks dirty cells so `editRow` never overwrites untouched columns. `addon/data-export.js` guards `Save all` behind `hasIdColumn()`, adds `canInsert()` and `Insert New Records`, and passes UTF-8-safe base64 CSV (from `addon/data-load.js`) to `addon/data-import.js` via `data-import.html?...&action=create`.

**Tech Stack:** Plain ES2020 modules (`addon/*.js`), React via `React.createElement` (`h`), ESLint 8 (`npm run eslint`), in-browser unit tests (`addon/test-framework.html`).

**Spec:** [docs/superpowers/specs/2026-12-15-insert-from-query-design.md](../specs/2026-12-15-insert-from-query-design.md)

## Global Constraints

- All extension source lives in `addon/` as plain, unbundled ES2020 modules using `React.createElement` (`h`) — no JSX, no bundler (`CLAUDE.md`).
- Must pass `npm run eslint` matching `.eslintrc.js` (2-space indent, double quotes, semicolons, `camelcase`, etc.).
- Non-Export `TableModel` consumers (`addon/apex-runner.js`, `addon/org-analyzer.js`, `addon/streaming.js`) must remain untouched and must NOT allow editing without `Id`.
- Never allow `Save` or `Save all` (`PATCH`) when `Id` is absent.
- Exclude `AggregateResult`, SOSL (`isSearch`), GraphQL aggregate results, and Bulk query results from insert-edit mode.
- Browser tests extend `addon/data-export-test.js` and `addon/data-import-test.js`; `CHANGES.md` and `docs/how-to.md` must be updated for user-facing changes.

## Review Focus

- **Row popup "Edit" (`editRow`) + `Apply to all`:** Opening all columns via popup menu and editing only `AssigneeId` must leave `PermissionSetId` untouched on all other rows.
- **Double-click unmodified cell + `Apply to all`:** Double-clicking a single cell that already holds the desired target value and clicking `Apply to all` without typing must still copy that cell across visible rows.
- **Active results filter + `Apply to all` / `Insert New Records`:** Rows hidden by `setResultsFilter` must not be modified locally by `Apply to all` and must not appear in the CSV sent to Data Import.
- **Open inline textarea on `Insert New Records`:** Clicking `Insert New Records` while a cell is still in edit mode (without clicking `Done` first) must commit the open edit before serializing CSV.
- **Non-ASCII / UTF-8 characters:** Values like `"Café — 日本語"` must encode/decode cleanly without `window.btoa` `InvalidCharacterError`.

---

### Task 1: Opt-in Local Editing Without `Id` & Row `Done` / `Apply to all` in `TableModel`

**Files:**
- Modify: `addon/record-table.js:518-564,809-948,1093-1145,1409-1468,1545-1587`
- Test: `addon/data-export-test.js:688-692`

**Interfaces:**
- Consumes: `RecordTable` (`table`, `rowVisibilities`, `getVisibleTable()`, `isSearch`, `isGraphAggregate`), `TableModel` constructor `options.allowEditWithoutId` (boolean, defaults falsy).
- Produces on `TableModel`:
  - `hasIdColumn() -> boolean` (case-insensitive check for `"id"` in `this.data?.table?.[0]`)
  - `isInsertEditableRow(tableRow) -> boolean`
  - `hasPendingEdits() -> boolean`
  - `hasLocalEdits: boolean`
  - `commitPendingLocalEdits() -> boolean` (commits any open `editedRows` into `data.table`, clears `isEditing`, sets `hasLocalEdits` if anything changed, returns whether any edit was committed)
  - `doApplyAllLocal(rowId) -> void` (copies modified cells — or single editing cell if none dirty — to all visible rows in `data.table`, exits edit mode on `rowId`, sets `hasLocalEdits = true`)

- [ ] **Step 1: Write failing tests for local edit without `Id`, `doApplyAllLocal`, filter preservation, and `AggregateResult`/SOSL guards in `addon/data-export-test.js`**

Import `RecordTable` and `TableModel` from `./record-table.js` at the top of `addon/data-export-test.js`, then add a test block after line 689 using `vm.sfHost`:

```js
  // Local edit without Id (TableModel)
  let noIdTable = new RecordTable(() => {}, vm);
  noIdTable.describeInfo = vm.describeInfo;
  await noIdTable.addToTable([
    {attributes: {type: "Inspector_Test__c"}, Name: "old1", Number__c: 100.01},
    {attributes: {type: "Inspector_Test__c"}, Name: "old2", Number__c: 200.02}
  ]);

  let defaultModel = new TableModel(vm.sfHost, () => {});
  defaultModel.dataChange(noIdTable);
  defaultModel.rows = [{id: 0, idx: 1, ref: noIdTable.table[1], cells: [{id: 0, idx: 1, label: "old1"}, {id: 1, idx: 2, label: "100.01"}]}];
  defaultModel.header = [{name: "Name", idx: 1, id: 0}, {name: "Number__c", idx: 2, id: 1}];
  defaultModel.editCell(0, 0);
  assert(!defaultModel.hasPendingEdits(), "TableModel without allowEditWithoutId should block editing when Id is missing");

  let insertModel = new TableModel(vm.sfHost, () => {}, {allowEditWithoutId: true});
  insertModel.dataChange(noIdTable);
  insertModel.header = [{name: "Name", idx: 1, id: 0}, {name: "Number__c", idx: 2, id: 1}];
  insertModel.rows = [
    {id: 0, idx: 1, ref: noIdTable.table[1], cells: [{id: 0, idx: 1, label: "old1"}, {id: 1, idx: 2, label: "100.01"}]},
    {id: 1, idx: 2, ref: noIdTable.table[2], cells: [{id: 0, idx: 1, label: "old2"}, {id: 1, idx: 2, label: "200.02"}]}
  ];

  // editRow opens all cells, editing only Name and clicking Apply to all preserves Number__c
  insertModel.editRow(0);
  assert(insertModel.rows[0].cells[0].isEditing && insertModel.rows[0].cells[1].isEditing, "editRow should open both editable cells");
  insertModel.setEditCell(0, 0, "cloned");
  noIdTable.rowVisibilities = [true, true, false]; // hide row 2 via filter
  insertModel.doApplyAllLocal(0);
  assertEquals("cloned", noIdTable.table[1][1]);
  assertEquals(100.01, noIdTable.table[1][2]);
  assertEquals("old2", noIdTable.table[2][1]);
  assertEquals(200.02, noIdTable.table[2][2]);
  assert(insertModel.hasLocalEdits, "hasLocalEdits should be true after doApplyAllLocal");

  // Single-cell double-click without typing still applies that cell across visible rows
  noIdTable.rowVisibilities = [true, true, true];
  insertModel.editCell(0, 0);
  insertModel.doApplyAllLocal(0);
  assertEquals("cloned", noIdTable.table[2][1]);

  // AggregateResult and SOSL isSearch must block edit without Id
  let aggTable = new RecordTable(() => {}, vm);
  await aggTable.addToTable([{attributes: {type: "AggregateResult"}, expr0: 2}]);
  insertModel.dataChange(aggTable);
  assert(!insertModel.hasLocalEdits, "hasLocalEdits should reset on new RecordTable");
  insertModel.header = [{name: "expr0", idx: 1, id: 0}];
  insertModel.rows = [{id: 0, idx: 1, ref: aggTable.table[1], cells: [{id: 0, idx: 1, label: "2"}]}];
  insertModel.editCell(0, 0);
  assert(!insertModel.hasPendingEdits(), "AggregateResult should not allow edit without Id");

  noIdTable.isSearch = true;
  insertModel.dataChange(noIdTable);
  insertModel.header = [{name: "Name", idx: 1, id: 0}];
  insertModel.rows = [{id: 0, idx: 1, ref: noIdTable.table[1], cells: [{id: 0, idx: 1, label: "cloned"}]}];
  insertModel.editCell(0, 0);
  assert(!insertModel.hasPendingEdits(), "SOSL search results should not allow edit without Id");
```

- [ ] **Step 2: Run lint & verify test expectation**

Run: `npm run eslint` (after `npm install` if `node_modules` is missing) and run `test-framework.html?host=<org-domain>&test=dataExportTest` in browser.
Expected: `dataExportTest` fails on `TableModel without allowEditWithoutId...` / missing `hasPendingEdits` / `doApplyAllLocal`.

- [ ] **Step 3: Implement `TableModel` local-edit support, dirty tracking, and `ScrollTableRow` buttons in `addon/record-table.js`**

1. In `TableModel` constructor (`addon/record-table.js:559-564`): initialize `this.hasLocalEdits = false;`.
2. In `TableModel.dataChange(newData)` (`addon/record-table.js:1093-1121`): if `this.data !== newData`, reset `this.hasLocalEdits = false;` and `this.editedRows = new Map();` (before the empty-data branch so switching from one non-empty `RecordTable` to a new `RecordTable` always clears prior edits).
3. Add `hasIdColumn()`, `isInsertEditableRow(tableRow)`, `hasPendingEdits()`, `commitPendingLocalEdits()`, and `doApplyAllLocal(rowId)` on `TableModel`:
   - `hasIdColumn()`: returns `Boolean(this.data?.table?.[0]?.some(h => h != null && h.toLowerCase() === "id"))`.
   - `isInsertEditableRow(tableRow)`: returns `Boolean(this.options.allowEditWithoutId && this.data && !this.data.isSearch && !this.data.isGraphAggregate && tableRow?.[0]?.attributes?.type && tableRow[0].attributes.type !== "AggregateResult")`.
   - `hasPendingEdits()`: returns `Array.from(this.editedRows.values()).some(cellMap => Array.from(cellMap.values()).some(cell => cell.dataEditValue != null))`.
   - `commitPendingLocalEdits()`: iterates `this.editedRows`; for any `cell` with `cell.dataEditValue != null`, writes `cell.dataEditValue` to `tableRow[cellIdx]`, sets `cell.label = cell.dataEditValue`, clears `cell.dataEditValue = null`, `cell.isEditing = false`, `cell.isDirty = false`, and marks `this.hasLocalEdits = true` when at least one dirty/pending edit is committed (also syncs matching `this.rows` cell objects if rendered).
   - `doApplyAllLocal(rowId)`: inspects `row = this.rows[rowId]`; collects cells with `c.isEditing && c.isDirty` (falling back to all `c.isEditing` cells ONLY if zero cells are `isDirty` and exactly 1 cell on `row` is `isEditing`). For each selected cell, writes `cell.dataEditValue` into `this.data.table[r][cell.idx]` for every row `r >= 1` where `this.data.rowVisibilities[r] !== false`, and updates any matching rendered row / `editedRows` entry for those visible rows. Clears edit state on `row` (`isEditing = false`, `isDirty = false`, `dataEditValue = null`, syncs `row.ref` and `editedRows.get(row.ref)`), sets `this.hasLocalEdits = true`, and calls `this.didUpdate()`.
4. Update `editRow` (`addon/record-table.js:860`), `editCell` (`addon/record-table.js:902-908`), `endEdit` (`addon/record-table.js:787-808`), `cancelEditCell` (`addon/record-table.js:809-822`), `setEditCell` (`addon/record-table.js:823-840`), and `onSuggestionClick` (`addon/record-table.js:1458-1467`):
   - In `editCell`: fix `this.header[cellId].name.toLowerCase() == "id"` (was `"Id"`) and replace `!this.data.table[0].some(c => c == "Id")` with `!this.hasIdColumn() && !this.isInsertEditableRow(row.ref)`.
   - In `editRow`: replace `!this.header.some(...)` with `!this.hasIdColumn() && !this.isInsertEditableRow(row.ref)`.
   - In `setEditCell`: set `cell.isDirty = true; c.isDirty = true;` (and in `onSuggestionClick`, call `model.setEditCell(row.id, cell.id, cell.filteredSuggestions[activeSuggestion])` so picklist selection marks `isDirty` too).
   - In `endEdit`: if `!this.hasIdColumn()` (and `!this.options.localEditOnly`), set `this.hasLocalEdits = true` when committing; clear `isDirty = false`.
   - In `cancelEditCell`: clear `cell.isDirty = false` and `c.isDirty = false`.
5. In `ScrollTableRow` (`addon/record-table.js:1545-1587`):
   - Add `onDoDone()` calling `model.endEdit(this.props.row.id)` and `onDoApplyAllLocal()` calling `model.doApplyAllLocal(this.props.row.id)`.
   - When `row.cells.some(c => c.isEditing)`: if `model.hasIdColumn() || model.options.localEditOnly`, render existing `Save` and `Apply all`; otherwise render `Done` (`onClick: this.onDoDone`, `title: "Apply changes to this row locally"`) and `Apply to all` (`onClick: this.onDoApplyAllLocal`, `title: "Apply modified values from this row to all visible rows"`).

- [ ] **Step 4: Run ESLint and `dataExportTest`**

Run: `npm run eslint` and open `test-framework.html?host=<org-domain>&test=dataExportTest`.
Expected: ESLint exits 0; `dataExportTest` passes all assertions.

- [ ] **Step 5: Commit**

```bash
git add addon/record-table.js addon/data-export-test.js
git commit -m "feat(table): allow local inline edits and Apply to all without Id"
```

---

### Task 2: UTF-8 Base64 Payload Helpers & Data Import Decoding

**Files:**
- Modify: `addon/data-load.js` (end of file)
- Modify: `addon/data-import.js:6,71-78`
- Test: `addon/data-import-test.js:396-408`

**Interfaces:**
- Consumes: `TextEncoder` / `TextDecoder` (browser built-ins).
- Produces in `addon/data-load.js`:
  - `export function encodeBase64Utf8(text)` -> base64 string (handles Unicode via `TextEncoder` + `btoa`)
  - `export function decodeBase64Utf8(base64)` -> UTF-8 string (decodes via `atob` + `TextDecoder`, compatible with legacy ASCII `btoa` strings)

- [ ] **Step 1: Write failing test for `action=create` and UTF-8 `data=` decoding in `addon/data-import-test.js`**

Add to `addon/data-import-test.js` after line 406:

```js
  // Insert from data-export with UTF-8 characters and explicit action=create
  let utf8Csv = "\"Name\",\"Number__c\"\r\n\"Café — 日本語\",\"42\"";
  let utf8Bytes = new TextEncoder().encode(utf8Csv);
  let utf8Binary = Array.from(utf8Bytes, b => String.fromCharCode(b)).join("");
  args = new URLSearchParams();
  args.set("data", window.btoa(utf8Binary));
  args.set("sobject", "Inspector_Test__c");
  args.set("action", "create");

  result = await loadPage("data-import.html", args);
  importModel = result.model;
  assertEquals("Inspector_Test__c", importModel.importType);
  assertEquals("create", importModel.importAction);
  assertEquals([["Café — 日本語", "42"]], importModel.importData.importTable.data);
```

- [ ] **Step 2: Run `dataImportTest` to verify it fails**

Run: `test-framework.html?host=<org-domain>&test=dataImportTest`.
Expected: FAIL because `atob` corrupts multi-byte UTF-8 sequences (`"Café — 日本語"`).

- [ ] **Step 3: Add `encodeBase64Utf8` / `decodeBase64Utf8` to `addon/data-load.js` and wire `decodeBase64Utf8` into `addon/data-import.js`**

1. In `addon/data-load.js`: export `encodeBase64Utf8(text)` (chunks `Uint8Array` bytes from `new TextEncoder().encode(text)` to avoid call-stack limits on spread, then `window.btoa(binary)`) and `decodeBase64Utf8(base64)` (`window.atob(base64)` to `Uint8Array`, then `new TextDecoder().decode(bytes)`).
2. In `addon/data-import.js`: import `decodeBase64Utf8` from `./data-load.js` and replace `let data = atob(base64Data);` at line 76 with `let data = decodeBase64Utf8(base64Data);`.

- [ ] **Step 4: Run ESLint and `dataImportTest`**

Run: `npm run eslint` and open `test-framework.html?host=<org-domain>&test=dataImportTest`.
Expected: ESLint exits 0; `dataImportTest` passes all assertions including the UTF-8 `action=create` test.

- [ ] **Step 5: Commit**

```bash
git add addon/data-load.js addon/data-import.js addon/data-import-test.js
git commit -m "feat(import): add UTF-8-safe base64 payload helpers"
```

---

### Task 3: `Insert New Records` Toolbar Action, `Save all` Guard, & Docs (`data-export.js`)

**Files:**
- Modify: `addon/data-export.js:5,16,312-366,2495-2567,3158-3192,3580-3585`
- Test: `addon/data-export-test.js`
- Docs: `CHANGES.md`, `docs/how-to.md`

**Interfaces:**
- Consumes: `TableModel` (`allowEditWithoutId`, `hasIdColumn()`, `hasPendingEdits()`, `hasLocalEdits`, `commitPendingLocalEdits()`) from `addon/record-table.js`; `encodeBase64Utf8` from `addon/data-load.js`.
- Produces on `Model` in `addon/data-export.js`:
  - `hasIdColumn() -> boolean`
  - `getExportedSObject() -> string`
  - `canInsert() -> boolean`
  - `buildInsertImportArgs() -> URLSearchParams`
  - `insertRecords(e) -> void`

- [ ] **Step 1: Write failing tests for `canInsert()`, `buildInsertImportArgs()`, open-edit flush, `__mdt`, and Tooling in `addon/data-export-test.js`**

Add to `addon/data-export-test.js` after the Task 1 block:

```js
  // "Insert New Records" button
  queryInput.value = "select Id, Name from Inspector_Test__c";
  vm.doExport();
  await waitForSpinner();
  assert(!vm.canInsert(), "Insert button should be disabled when Id is queried");

  queryInput.value = "select Name, Number__c from Inspector_Test__c order by Name";
  vm.doExport();
  await waitForSpinner();
  assert(!vm.canInsert(), "Insert button should be disabled before any row value is edited");

  // Edit Name on row 0 without clicking Done (open inline edit flush + UTF-8)
  vm.tableModel.rows = [{
    id: 0,
    idx: 1,
    ref: vm.exportedData.table[1],
    cells: [{id: 0, idx: 1, label: "test1"}, {id: 1, idx: 2, label: "100.01"}]
  }];
  vm.tableModel.header = [{name: "Name", idx: 1, id: 0}, {name: "Number__c", idx: 2, id: 1}];
  vm.tableModel.editCell(0, 0);
  vm.tableModel.setEditCell(0, 0, "Café — cloned");
  assert(vm.canInsert(), "Insert button should be enabled after editing a row without Id");

  vm.setResultsFilter("Café");
  assert(!vm.canInsert(), "Insert button should be disabled when filter hides all rows");
  vm.setResultsFilter("test1");
  assert(vm.canInsert(), "Insert button should be enabled when at least one row matches filter");

  let insertArgs = vm.buildInsertImportArgs();
  assertEquals("Inspector_Test__c", insertArgs.get("sobject"));
  assertEquals("create", insertArgs.get("action"));
  assertEquals(null, insertArgs.get("apitype"));
  let decodedLines = new TextDecoder().decode(Uint8Array.from(atob(insertArgs.get("data")), c => c.charCodeAt(0))).split("\r\n");
  assertEquals(2, decodedLines.length); // header + 1 visible row
  assert(decodedLines[1].includes("Café — cloned") && decodedLines[1].includes("100.01"), "CSV should include committed edit and unedited columns");
  vm.setResultsFilter("");

  // Tooling and __mdt action mapping
  vm.apiType = "tooling";
  assertEquals("Tooling", vm.buildInsertImportArgs().get("apitype"));
  vm.apiType = "query";
  vm.exportedData.table[1][0].attributes.type = "Sample_Setting__mdt";
  assertEquals("upsertMetadata", vm.buildInsertImportArgs().get("action"));

  // Aggregate query must keep Insert disabled
  queryInput.value = "select COUNT(Id) cnt from Inspector_Test__c";
  vm.doExport();
  await waitForSpinner();
  assert(!vm.canInsert(), "Insert button should be disabled for aggregate queries");
```

- [ ] **Step 2: Run ESLint / `dataExportTest` to verify it fails**

Run: `test-framework.html?host=<org-domain>&test=dataExportTest`.
Expected: FAIL because `vm.canInsert` and `vm.buildInsertImportArgs` do not exist.

- [ ] **Step 3: Implement `Model` methods, `Save all` guard, and `Insert New Records` button in `addon/data-export.js`**

1. Import `encodeBase64Utf8` from `./data-load.js` (`addon/data-export.js:5`).
2. Pass `{allowEditWithoutId: true}` to `new TableModel(sfHost, this.didUpdate.bind(this), {allowEditWithoutId: true})` (`addon/data-export.js:16`).
3. In `doExport()` (`addon/data-export.js:2495-2567`):
   - Set `exportedData.isSearch = searchMode;`.
   - In `graphMode`, track if any `aggregate` edges were added without `query` edges and set `exportedData.isGraphAggregate = true` when aggregate-only.
4. On `Model` (`addon/data-export.js` near `canDelete` / `deleteRecords`):
   - `hasIdColumn()`: returns `Boolean(this.exportedData?.table?.[0]?.some(h => h != null && h.toLowerCase() === "id"))`.
   - `getExportedSObject()`: returns `this.exportedData?.table?.[1]?.[0]?.attributes?.type || ""` (fallback `""`).
   - `canInsert()`: returns `Boolean(this.exportedData && !this.isWorking && !this.exportStatus.includes("Exporting") && this.apiType !== "bulk" && !this.exportedData.isSearch && !this.exportedData.isGraphAggregate && !this.hasIdColumn() && this.getExportedSObject() && this.getExportedSObject() !== "AggregateResult" && (this.exportedData.countOfVisibleRecords === null || this.exportedData.countOfVisibleRecords > 0) && this.exportedData.records.length < 20001 && (this.tableModel.hasLocalEdits || this.tableModel.hasPendingEdits()))`.
   - `buildInsertImportArgs()`: calls `this.tableModel.commitPendingLocalEdits()`, serializes `this.exportedData.csvSerialize(getSeparator())`, encodes with `encodeBase64Utf8(csv)`, builds `URLSearchParams` with `host: this.sfHost`, `data`, `sobject`, `action: sobject.endsWith("__mdt") ? "upsertMetadata" : "create"`, and `apitype: "Tooling"` when `this.queryTooling || this.apiType === "tooling"`.
   - `insertRecords(e)`: calls `window.open("data-import.html?" + this.buildInsertImportArgs(), getLinkTarget(e))`.
5. In `App` (`addon/data-export.js`):
   - Bind `this.onInsertRecords = this.onInsertRecords.bind(this);` and implement `onInsertRecords(e)` calling `model.insertRecords(e); model.didUpdate();`.
   - In `.button-group` (`addon/data-export.js:3581-3583`):
     - Add `h("button", {disabled: !model.canInsert(), onClick: this.onInsertRecords, title: "Open the 'Data Import' page with edited visible rows ready to insert (< 20k records). Available when 'Id' is not queried", className: model.canInsert() ? "highlighted" : ""}, "Insert New Records")`.
     - Guard `Save all`: `model.tableModel.hasIdColumn() && model.tableModel.hasPendingEdits() ? h("button", ...) : null`.
6. Update `CHANGES.md` and `docs/how-to.md` describing inline editing without `Id`, row `Apply to all`, and **Insert New Records**.

- [ ] **Step 4: Run ESLint, dev build, and full browser test suite**

Run:
```bash
npm run eslint
npm run chrome-dev-build
```
And run in browser: `test-framework.html?host=<org-domain>` (specifically verifying `dataExportTest` and `dataImportTest` pass).
Expected: `npm run eslint` exits 0 with zero errors; `chrome-dev-build` exits 0; browser tests print `"Salesforce Inspector unit test finished successfully"`.

- [ ] **Step 5: Commit**

```bash
git add addon/data-export.js addon/data-export-test.js CHANGES.md docs/how-to.md
git commit -m "feat(export): add Insert New Records workflow for queries without Id"
```
