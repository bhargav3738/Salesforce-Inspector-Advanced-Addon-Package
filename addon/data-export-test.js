/* eslint-disable require-atomic-updates */
import {buildSavedQueriesBackup, parseSavedQueriesBackup, mergeSavedQueriesBackup} from "./history-box.js";
import {RecordTable, TableModel} from "./record-table.js";

export async function dataExportTest(test) {
  console.log("TEST data-export");
  let {assertEquals, assert, loadPage, anonApex} = test;

  localStorage.removeItem("insextQueryHistory");
  localStorage.removeItem("insextSavedQueryHistory");

  let {model, sfConn} = await loadPage("data-export.html");
  let vm = model;
  let queryInput = model.editor;
  function editorAutocompleteEvent() {
    model.editorAutocompleteHandler();
  }

  function setQuery(a, b, c) {
    queryInput.value = a + b + c;
    queryInput.selectionStart = a.length;
    queryInput.selectionEnd = a.length + b.length;
    editorAutocompleteEvent();
  }

  function waitForSpinner() {
    return new Promise(resolve => {
      assertEquals(undefined, model.testCallback);
      model.testCallback = () => {
        if (model.spinnerCount == 0) {
          model.testCallback = undefined;
          resolve();
        }
      };
    });
  }

  function getValues(list) {
    return list.map(el => el.value);
  }

  assertEquals("SELECT Id FROM Account LIMIT 200", queryInput.value);
  queryInput.selectionStart = queryInput.selectionEnd = "SELECT Id FROM Account".length; // When the cursor is placed after object name, we will try to autocomplete that once the global describe loads, and we will not try to load object field describes, so we can test loading those separately
  vm.editorAutocompleteHandler();

  // Load global describe and user info
  await waitForSpinner();

  // Autocomplete object names
  assertEquals("Objects suggestions:", vm.autocompleteResults.title);
  let accountAutocompletes = getValues(vm.autocompleteResults.results);
  assert(accountAutocompletes.length > 1);
  assert(accountAutocompletes.includes("Account"));
  //assert(accountAutocompletes.includes("AccountContactRelation"));

  // Autocomplete field name in SELECT with no field metadata
  setQuery("select Id, nam", "", " from Account");
  assertEquals("Loading Account metadata...", vm.autocompleteResults.title);
  assertEquals([], vm.autocompleteResults.results);

  // Load Account field describe
  await waitForSpinner();

  // Autocomplete field name in SELECT, sould automatically update when describe call completes
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals("Name", getValues(vm.autocompleteResults.results)[0]);

  // Select autocomplete value in SELECT
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id, Name,  from Account", queryInput.value);
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  //assertEquals("Name", getValues(vm.autocompleteResults.results)[0]);

  // Select multiple values in SELECT using Ctrl+Space
  setQuery("select Id, shipp", "", " from Account");
  assertEquals("select Id, shipp from Account", queryInput.value);
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  const shippingSuggestionValues = getValues(vm.autocompleteResults.results);
  const hasShippingCountryCode = shippingSuggestionValues.includes("ShippingCountryCode");
  const hasShippingStateCode = shippingSuggestionValues.includes("ShippingStateCode");
  const expectedShippingSuggestionValues = ["ShippingCity", "ShippingCountry"];
  if (hasShippingCountryCode) {
    expectedShippingSuggestionValues.push("ShippingCountryCode");
  }
  expectedShippingSuggestionValues.push("ShippingGeocodeAccuracy", "ShippingLatitude", "ShippingLongitude", "ShippingPostalCode", "ShippingState");
  if (hasShippingStateCode) {
    expectedShippingSuggestionValues.push("ShippingStateCode");
  }
  expectedShippingSuggestionValues.push("ShippingStreet");
  assertEquals(expectedShippingSuggestionValues, shippingSuggestionValues);
  const {sobjectDescribe: accountDescribe} = vm.describeInfo.describeSobject(vm.queryTooling, "Account");
  const expectedShippingFieldOrder = accountDescribe.fields
    .filter(field => field.type != "address" && (field.name.toLowerCase().includes("shipp") || field.label.toLowerCase().includes("shipp")))
    .map(field => field.name);
  vm.editorAutocompleteHandler({ctrlSpace: true});
  assertEquals("select Id, " + expectedShippingFieldOrder.join(", ") + " from Account", queryInput.value);

  // Autocomplete relationship field in SELECT
  setQuery("select Id, OWNE", "", " from Account");
  assertEquals("select Id, OWNE from Account", queryInput.value);
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals(["Owner.", "OwnerId", "Ownership"], getValues(vm.autocompleteResults.results));
  // Select relationship field in SELECT
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id, Owner. from Account", queryInput.value);
  assertEquals("Loading User metadata...", vm.autocompleteResults.title);
  assertEquals([], vm.autocompleteResults.results);

  // Load User field describe
  await waitForSpinner();
  assertEquals("User fields suggestions:", vm.autocompleteResults.title);

  // Autocomplete related field in SELECT
  setQuery("select Id, OWNER.USERN", "", " from Account");
  assertEquals("User fields suggestions:", vm.autocompleteResults.title);
  assertEquals(["Username"], getValues(vm.autocompleteResults.results));
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id, OWNER.Username,  from Account", queryInput.value);

  // Autocomplete function
  setQuery("select Id, Count_di", "", " from Account");
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals(["COUNT_DISTINCT"], getValues(vm.autocompleteResults.results));
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id, COUNT_DISTINCT( from Account", queryInput.value);

  // Autocomplete field in function
  setQuery("select Id, count(nam", "", " from Account");
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals("Name", getValues(vm.autocompleteResults.results)[0]);
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id, count(Name,  from Account", queryInput.value); // not ideal suffix

  // Autocomplete field in WHERE
  setQuery("select Id from Account where sic", "", "");
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals(["Sic", "SicDesc"], getValues(vm.autocompleteResults.results));
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id from Account where Sic ", queryInput.value);

  // Autocomplete picklist value
  const typeField = accountDescribe.fields.find(field => field.name == "Type");
  assert(typeField, "Expected Account describe to include the Type field");
  const typePicklistValue = typeField.picklistValues.find(picklistValue => picklistValue.active !== false);
  assert(typePicklistValue, "Expected Account.Type to have an active picklist value");
  const typeSearchTerm = typePicklistValue.value.match(/[a-zA-Z0-9]+/);
  assert(typeSearchTerm, "Expected Account.Type picklist value to contain a searchable character");
  setQuery("select Id from Account where Type = " + typeSearchTerm[0], "", "");
  assertEquals("Account.Type values:", vm.autocompleteResults.title);
  const typePicklistResult = vm.autocompleteResults.results.find(result => result.value == "'" + typePicklistValue.value + "'");
  assert(typePicklistResult, "Expected Account.Type autocomplete to include a described picklist value");
  vm.autocompleteClick(typePicklistResult, vm.autocompleteResults.results.indexOf(typePicklistResult));
  assertEquals("select Id from Account where Type = '" + typePicklistValue.value + "' ", queryInput.value);

  // Autocomplete boolean value
  setQuery("select Id from Account where IsDeleted != ", "", "");
  assertEquals("Account.IsDeleted values:", vm.autocompleteResults.title);
  assertEquals(["false", "true"], getValues(vm.autocompleteResults.results));
  vm.autocompleteClick(vm.autocompleteResults.results[1], 1);
  assertEquals("select Id from Account where IsDeleted != true ", queryInput.value);

  // Autocomplete datetime value
  setQuery("select Id from Account where LastModifiedDate < TOD", "", " and IsDeleted = false");
  assertEquals("Account.LastModifiedDate values:", vm.autocompleteResults.title);
  assertEquals(["TODAY", "N_DAYS_AGO:n"], getValues(vm.autocompleteResults.results));
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id from Account where LastModifiedDate < TODAY  and IsDeleted = false", queryInput.value);

  // Autocomplete object
  setQuery("select Id from OpportunityLi", "", "");
  assertEquals("Objects suggestions:", vm.autocompleteResults.title);
  assert(getValues(vm.autocompleteResults.results).includes("OpportunityLineItem"), "Expected OpportunityLineItem autocomplete suggestion");

  // Autocomplete unknown object
  setQuery("select Id from UnknownObj", "", "");
  assertEquals("Objects suggestions:", vm.autocompleteResults.title);
  assertEquals([], getValues(vm.autocompleteResults.results));

  // Autocomplete from
  setQuery("select Id fr", "", "");
  assertEquals("FROM", getValues(vm.autocompleteResults.results)[0]);

  // Autocomplete field name when cursor is just after the "from" keyword
  setQuery("select Id, nam", "", " from Account");
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals("Name", getValues(vm.autocompleteResults.results)[0]);
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id, Name,  from Account", queryInput.value);

  // Autocomplete upper case
  setQuery("SELECT ID, NAM", "", " FROM ACCOUNT");
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals("Name", getValues(vm.autocompleteResults.results)[0]);
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("SELECT ID, Name,  FROM ACCOUNT", queryInput.value);

  // Autocomplete with "from" substring before the from keyword
  setQuery("select Id, FieldFrom, FromField, nam", "", " from Account");
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals("Name", getValues(vm.autocompleteResults.results)[0]);
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id, FieldFrom, FromField, Name,  from Account", queryInput.value);

  // Autocomplete field value
  setQuery("select Id from Account where owner.profile.name = admini", "", "");
  assertEquals("Loading Profile metadata...", vm.autocompleteResults.title);
  assertEquals([], getValues(vm.autocompleteResults.results));
  await waitForSpinner();
  assertEquals("Profile.Name values (Press Ctrl+Space to load suggestions):", vm.autocompleteResults.title);
  assertEquals([], getValues(vm.autocompleteResults.results));
  vm.editorAutocompleteHandler({ctrlSpace: true});
  assertEquals("Loading Profile.Name values...", vm.autocompleteResults.title);
  assertEquals([], getValues(vm.autocompleteResults.results));
  await waitForSpinner();
  assertEquals("Profile.Name values suggestions:", vm.autocompleteResults.title);
  assertEquals(["'System Administrator'"], getValues(vm.autocompleteResults.results));
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id from Account where owner.profile.name = 'System Administrator' ", queryInput.value);

  // Autocomplete field value error
  setQuery("select Id from Account where Id = foo", "", ""); // LIKE query not supported by Id field
  assertEquals("Account.Id values (Press Ctrl+Space to load suggestions):", vm.autocompleteResults.title);
  assertEquals([], getValues(vm.autocompleteResults.results));
  vm.editorAutocompleteHandler({ctrlSpace: true});
  assertEquals("Loading Account.Id values...", vm.autocompleteResults.title);
  assertEquals([], getValues(vm.autocompleteResults.results));
  await waitForSpinner();
  assert(vm.autocompleteResults.title.indexOf("Error:") == 0);
  assertEquals([], getValues(vm.autocompleteResults.results));

  // Autocomplete field value unknown field
  setQuery("select Id from Account where UnknownField = ", "", "");
  assertEquals("Unknown field: Account.UnknownField", vm.autocompleteResults.title);
  assertEquals([], getValues(vm.autocompleteResults.results));

  // Autocomplete unknown relation
  setQuery("select Id from Account where UnknownRelation.FieldName", "", "");
  assertEquals("Unknown field: Account.UnknownRelation.", vm.autocompleteResults.title);
  assertEquals([], getValues(vm.autocompleteResults.results));

  // Autocomplete sort order
  setQuery("select Id", "", " from Account");
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals("Id", getValues(vm.autocompleteResults.results)[0]);

  // Autocomplete before subquery
  setQuery("select Id from Opportunity where AccountId", "", " in (select AccountId from Asset where Price = null) and StageName = 'Closed Won'");
  await waitForSpinner();
  assertEquals("Opportunity fields suggestions:", vm.autocompleteResults.title);

  // Autocomplete in subquery
  setQuery("select Id from Opportunity where AccountId in (select AccountId from Asset where Price", "", " = null) and StageName = 'Closed Won'");
  await waitForSpinner();
  assertEquals("Asset fields suggestions:", vm.autocompleteResults.title);

  // Autocomplete after subquery
  setQuery("select Id from Opportunity where AccountId in (select AccountId from Asset where Price = null) and StageName", "", " = 'Closed Won'");
  assertEquals("Opportunity fields suggestions:", vm.autocompleteResults.title);

  // Autocomplete relation subquery
  setQuery("select Id, (select Id from Contacts", "", ") from Account where AccountId");
  await waitForSpinner();
  assertEquals("Relations suggestions:", vm.autocompleteResults.title);
  assertEquals("Contacts", getValues(vm.autocompleteResults.results)[0]);

  // Autocomplete before subquery
  setQuery("select Id, ", "", "(select Id from Contacts) from Account where AccountId");
  await waitForSpinner();
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);

  // Autocomplete in subquery
  setQuery("select Id, (select Id", "", " from Contacts) from Account where AccountId");
  await waitForSpinner();
  assertEquals("Contact fields suggestions:", vm.autocompleteResults.title);

  // Autocomplete after subquery
  setQuery("select Id, (select Id from Contacts), A ", "", " from Account where AccountId");
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);

  // Autocomplete after subquery
  setQuery("select Id, (select Id from Contacts) from Account where ", "", "AccountId");
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);

  // Autocomplete tooling API
  setQuery("select Id from LeadCon", "", "");
  vm.queryTooling = true;
  vm.editorAutocompleteHandler();
  await waitForSpinner();
  assertEquals("Objects suggestions:", vm.autocompleteResults.title);
  assertEquals(["LeadConfigSettings", "LeadConvertSettings"], getValues(vm.autocompleteResults.results));
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("select Id from LeadConfigSettings ", queryInput.value);
  await waitForSpinner();
  vm.queryTooling = false;
  vm.editorAutocompleteHandler();

  // Show keywords after FROM
  assertEquals(["WHERE", "GROUP", "ORDER", "LIMIT", "HAVING"], getValues(vm.autocompleteResults.results));

  // Set up test records
  await anonApex(`
    delete [select Id from Inspector_Test__c];
    insert new Inspector_Test__c(Name = 'test1', Checkbox__c = false, Number__c = 100.01);
    insert new Inspector_Test__c(Name = 'test2', Checkbox__c = true, Number__c = 200.02, Lookup__r = new Inspector_Test__c(Name = 'test1'));
    insert new Inspector_Test__c(Name = 'test3', Checkbox__c = false, Number__c = 300.03);
    insert new Inspector_Test__c(Name = 'test4', Checkbox__c = true, Number__c = 400.04, Lookup__r = new Inspector_Test__c(Name = 'test3'));
  `);

  // Export data
  queryInput.value = "select Name, Checkbox__c, Number__c from Inspector_Test__c order by Name";
  assertEquals(false, vm.isWorking);
  assertEquals("Ready", vm.exportStatus);
  assertEquals(null, vm.exportedData);
  assertEquals(null, vm.exportError);

  vm.doExport();

  assertEquals(true, vm.isWorking);
  assertEquals("Exporting...", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  await waitForSpinner();

  assertEquals(false, vm.isWorking);
  assertEquals("Exported 4 records", vm.exportStatus);
  assertEquals([
    ["_", "Name", "Checkbox__c", "Number__c"],
    [{type: "Inspector_Test__c"}, "test1", false, 100.01],
    [{type: "Inspector_Test__c"}, "test2", true, 200.02],
    [{type: "Inspector_Test__c"}, "test3", false, 300.03],
    [{type: "Inspector_Test__c"}, "test4", true, 400.04]
  ], vm.exportedData.table.map(row => row.map(cell => cell && cell.attributes ? {type: cell.attributes.type} : cell)));
  assertEquals(null, vm.exportError);
  assertEquals([true, true, true, true, true], vm.exportedData.rowVisibilities);
  assertEquals([true, true, true, true], vm.exportedData.colVisibilities);

  // Copy Excel
  assertEquals(true, vm.canCopy());
  vm.copyAsExcel();
  assertEquals('"_"\t"Name"\t"Checkbox__c"\t"Number__c"\r\n"[Inspector_Test__c]"\t"test1"\t"false"\t"100.01"\r\n"[Inspector_Test__c]"\t"test2"\t"true"\t"200.02"\r\n"[Inspector_Test__c]"\t"test3"\t"false"\t"300.03"\r\n"[Inspector_Test__c]"\t"test4"\t"true"\t"400.04"', window.testClipboardValue);

  // Copy CSV
  vm.copyAsCsv();
  assertEquals('"_","Name","Checkbox__c","Number__c"\r\n"[Inspector_Test__c]","test1","false","100.01"\r\n"[Inspector_Test__c]","test2","true","200.02"\r\n"[Inspector_Test__c]","test3","false","300.03"\r\n"[Inspector_Test__c]","test4","true","400.04"', window.testClipboardValue);

  // Copy JSON
  vm.copyAsJson();
  assert(window.testClipboardValue.indexOf("Inspector_Test__c") > -1);

  // Filter results
  vm.setResultsFilter("TRU");
  assertEquals(false, vm.isWorking);
  assertEquals("Filtered 2 records out of 4 records", vm.exportStatus);
  assertEquals([
    ["_", "Name", "Checkbox__c", "Number__c"],
    [{type: "Inspector_Test__c"}, "test1", false, 100.01],
    [{type: "Inspector_Test__c"}, "test2", true, 200.02],
    [{type: "Inspector_Test__c"}, "test3", false, 300.03],
    [{type: "Inspector_Test__c"}, "test4", true, 400.04]
  ], vm.exportedData.table.map(row => row.map(cell => cell && cell.attributes ? {type: cell.attributes.type} : cell)));
  assertEquals(null, vm.exportError);
  assertEquals([true, false, true, false, true], vm.exportedData.rowVisibilities);
  assertEquals([true, true, true, true], vm.exportedData.colVisibilities);

  // Clear filter
  vm.setResultsFilter("");
  assertEquals(false, vm.isWorking);
  assertEquals("Filtered 4 records out of 4 records", vm.exportStatus);
  assertEquals([
    ["_", "Name", "Checkbox__c", "Number__c"],
    [{type: "Inspector_Test__c"}, "test1", false, 100.01],
    [{type: "Inspector_Test__c"}, "test2", true, 200.02],
    [{type: "Inspector_Test__c"}, "test3", false, 300.03],
    [{type: "Inspector_Test__c"}, "test4", true, 400.04]
  ], vm.exportedData.table.map(row => row.map(cell => cell && cell.attributes ? {type: cell.attributes.type} : cell)));
  assertEquals(null, vm.exportError);
  assertEquals([true, true, true, true, true], vm.exportedData.rowVisibilities);
  assertEquals([true, true, true, true], vm.exportedData.colVisibilities);

  // Export relationships
  queryInput.value = "select Name, Lookup__r.Name from Inspector_Test__c order by Name";

  vm.doExport();

  assertEquals(true, vm.isWorking);
  assertEquals("Exporting...", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  await waitForSpinner();

  assertEquals(false, vm.isWorking);
  assertEquals("Exported 4 records", vm.exportStatus);
  assertEquals([
    ["_", "Name", "Lookup__r.Name", "Lookup__r"],
    [{type: "Inspector_Test__c"}, "test1", null, null],
    [{type: "Inspector_Test__c"}, "test2", "test1", null],
    [{type: "Inspector_Test__c"}, "test3", null, null],
    [{type: "Inspector_Test__c"}, "test4", "test3", null]
  ], vm.exportedData.table.map(row => row.map(cell => cell && cell.attributes ? {type: cell.attributes.type} : cell)));
  assertEquals(null, vm.exportError);
  assertEquals([true, true, true, true, true], vm.exportedData.rowVisibilities);
  assertEquals([true, true, true, true], vm.exportedData.colVisibilities);

  // Export error
  queryInput.value = "select UnknownField from Inspector_Test__c";
  vm.doExport();
  await waitForSpinner();
  assertEquals(false, vm.isWorking);
  assertEquals("Error", vm.exportStatus);
  assertEquals(null, vm.exportedData);
  assert(vm.exportError.indexOf("UnknownField") > -1);

  // Export no data
  queryInput.value = "select Id from Inspector_Test__c where name = 'no such name'";

  vm.doExport();

  assertEquals(true, vm.isWorking);
  assertEquals("Exporting...", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  await waitForSpinner();

  assertEquals(false, vm.isWorking);
  assertEquals("No data exported.", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  // Export count
  queryInput.value = "select count() from Inspector_Test__c";

  vm.doExport();

  assertEquals(true, vm.isWorking);
  assertEquals("Exporting...", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  await waitForSpinner();

  assertEquals(false, vm.isWorking);
  assertEquals("No data exported. 4 records.", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  // Stop export
  queryInput.value = "select count() from Inspector_Test__c";

  vm.doExport();

  assertEquals(true, vm.isWorking);
  assertEquals("Exporting...", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  vm.stopExport();
  await waitForSpinner();

  assertEquals(false, vm.isWorking);
  assertEquals("No data exported.", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  // Set up test records
  await anonApex(`
    delete [select Id from Inspector_Test__c];
    List<Inspector_Test__c> records = new List<Inspector_Test__c>();
    for (Integer i = 0; i < 3000; i++) { // More than one batch when exporting (a batch is 2000)
      records.add(new Inspector_Test__c());
    }
    insert records;
  `);

  // Export many
  queryInput.value = "select Id from Inspector_Test__c";

  vm.doExport();

  assertEquals(true, vm.isWorking);
  assertEquals("Exporting...", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  await waitForSpinner();

  assertEquals(false, vm.isWorking);
  assertEquals("Exported 3000 records", vm.exportStatus);
  assertEquals(3001, vm.exportedData.table.length);
  assertEquals(3001, vm.exportedData.rowVisibilities.length);
  assertEquals(2, vm.exportedData.colVisibilities.length);
  assertEquals(null, vm.exportError);

  // Set up test records
  await anonApex("delete [select Id from Inspector_Test__c];");

  // Query all
  vm.queryAll = true;
  queryInput.value = "select Id from Inspector_Test__c";

  vm.doExport();

  assertEquals(true, vm.isWorking);
  assertEquals("Exporting...", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  await waitForSpinner();

  assertEquals(false, vm.isWorking);
  assert(vm.exportStatus.indexOf("Exported") > -1);
  assert(vm.exportedData.table.length > 3000);
  assert(vm.exportedData.rowVisibilities.length > 3000);
  assertEquals(2, vm.exportedData.colVisibilities.length);
  assertEquals(null, vm.exportError);

  vm.queryAll = false;

  // Query tooling
  vm.queryTooling = true;
  vm.editorAutocompleteHandler();
  queryInput.value = "select Name from ApexClass";

  vm.doExport();

  assertEquals(true, vm.isWorking);
  assertEquals("Exporting...", vm.exportStatus);
  assertEquals([], vm.exportedData.table);
  assertEquals([], vm.exportedData.rowVisibilities);
  assertEquals([true], vm.exportedData.colVisibilities);
  assertEquals(null, vm.exportError);

  await waitForSpinner();

  assertEquals(false, vm.isWorking);
  assert(vm.exportStatus.indexOf("Exported") > -1);
  assert(vm.exportedData.table.length > 1);
  assert(vm.exportedData.rowVisibilities.length > 1);
  assertEquals(2, vm.exportedData.colVisibilities.length);
  assertEquals(null, vm.exportError);

  vm.queryTooling = false;
  vm.editorAutocompleteHandler();

  // Query history
  assertEquals([
    {query: "select Name from ApexClass", useToolingApi: true, apiType: "query", tags: ["ApexClass"]},
    {query: "select Id from Inspector_Test__c", useToolingApi: false, apiType: "query", tags: ["Inspector_Test__c"]},
    {query: "select count() from Inspector_Test__c", useToolingApi: false, apiType: "query", tags: ["Inspector_Test__c"]},
    {query: "select Id from Inspector_Test__c where name = 'no such name'", useToolingApi: false, apiType: "query", tags: ["Inspector_Test__c"]},
    {query: "select Name, Lookup__r.Name from Inspector_Test__c order by Name", useToolingApi: false, apiType: "query", tags: ["Inspector_Test__c"]},
    {query: "select Name, Checkbox__c, Number__c from Inspector_Test__c order by Name", useToolingApi: false, apiType: "query", tags: ["Inspector_Test__c"]}
  ], vm.queryHistory.list);
  vm.selectedHistoryEntry = vm.queryHistory.list[2];
  vm.selectHistoryEntry();
  assertEquals("select count() from Inspector_Test__c", queryInput.value);
  vm.clearHistory();
  assertEquals([], vm.queryHistory.list);

  // Saved queries (Favorites)
  vm.apiType = "query";
  vm.queryTooling = false;
  queryInput.value = "SELECT Id FROM Account WHERE CreatedDate > 2026-01-01T00:00:00Z";
  vm.setQueryName("");
  assertEquals(true, vm.addToHistory());

  queryInput.value = "SELECT Id FROM Account";
  vm.setQueryName("Accounts Query");
  assertEquals(true, vm.addToHistory());

  vm.apiType = "tooling";
  vm.queryTooling = true;
  vm.setQueryName("Accounts Tooling");
  assertEquals(true, vm.addToHistory());

  vm.apiType = "query";
  vm.queryTooling = false;
  queryInput.value = vm.queryTemplates[0];
  vm.setQueryName("Saved Template");
  assertEquals(true, vm.addToHistory());

  let savedSuggestions = vm.getHistory().filter(entry => entry.type === "saved");
  assertEquals(4, savedSuggestions.length);
  let colonSaved = savedSuggestions.find(entry => entry.value === "SELECT Id FROM Account WHERE CreatedDate > 2026-01-01T00:00:00Z");
  assertEquals("SELECT Id FROM Account WHERE CreatedDate > 2026-01-01T00:00:00Z", colonSaved.label);
  assertEquals(true, savedSuggestions.some(entry => entry.label === "Accounts Query" && entry.apiType === "query"));
  assertEquals(true, savedSuggestions.some(entry => entry.label === "Accounts Tooling" && entry.apiType === "tooling"));
  assertEquals(true, savedSuggestions.some(entry => entry.label === "Saved Template" && entry.value === vm.queryTemplates[0]));

  // Rename and tag saved query
  let toUpdate = savedSuggestions.find(entry => entry.label === "Accounts Query");
  toUpdate.name = "Renamed Accounts";
  toUpdate.label = "Renamed Accounts";
  toUpdate.tags = ["CustomTag"];
  vm.updateHistoryItem(toUpdate);
  let reloadedSaved = vm.getHistory().filter(entry => entry.type === "saved");
  let renamed = reloadedSaved.find(entry => entry.label === "Renamed Accounts");
  assertEquals(["CustomTag"], renamed.tags);

  // Delete saved query
  vm.deleteHistoryItem(renamed);
  assertEquals(false, vm.getHistory().some(entry => entry.type === "saved" && entry.label === "Renamed Accounts"));
  vm.clearSavedHistory();
  assertEquals([], vm.savedHistory.list);

  // Backup and restore saved queries (JSON backup + legacy array + smart merge)
  let backupObj = buildSavedQueriesBackup({
    savedQueries: [
      {query: "SELECT Id FROM Account", name: "Accounts", useToolingApi: false, apiType: "query", tags: ["Account", "Core"]},
      {query: "SELECT Id FROM ApexClass", name: "Classes", useToolingApi: true, apiType: "tooling", tags: ["ApexClass"]}
    ],
    queryTemplates: ["SELECT Id FROM Contact"]
  });
  let parsedBackup = parseSavedQueriesBackup(JSON.stringify(backupObj));
  assertEquals(2, parsedBackup.savedQueries.length);
  assertEquals(["SELECT Id FROM Contact"], parsedBackup.queryTemplates);

  let merged = mergeSavedQueriesBackup(
    [{query: "SELECT Id FROM Account", name: "Accounts", useToolingApi: false, apiType: "query", tags: ["Account"]}],
    ["SELECT Id FROM Account"],
    parsedBackup
  );
  assertEquals(1, merged.addedCount);
  assertEquals(1, merged.updatedCount);
  assertEquals(["Account", "Core"], merged.savedQueries.find(q => q.name === "Accounts").tags);
  assertEquals(["SELECT Id FROM Account", "SELECT Id FROM Contact"], merged.queryTemplates);

  // Legacy array format import
  let parsedLegacy = parseSavedQueriesBackup(JSON.stringify([
    {query: "SELECT Id FROM Lead LIMIT 10", useToolingApi: false},
    null
  ]));
  assertEquals(1, parsedLegacy.savedQueries.length);
  assertEquals(1, parsedLegacy.invalidCount);
  assertEquals(["Lead"], parsedLegacy.savedQueries[0].tags);

  await anonApex(`
    delete [select Id from Inspector_Test__c];
    insert new Inspector_Test__c(Name = 'test1', Checkbox__c = false, Number__c = 100.01);
    insert new Inspector_Test__c(Name = 'test2', Checkbox__c = true, Number__c = 200.02, Lookup__r = new Inspector_Test__c(Name = 'test1'));
    insert new Inspector_Test__c(Name = 'test3', Checkbox__c = false, Number__c = 300.03);
    insert new Inspector_Test__c(Name = 'test4', Checkbox__c = true, Number__c = 400.04, Lookup__r = new Inspector_Test__c(Name = 'test3'));
  `);

  // "Delete Records" button
  queryInput.value = "select Name from Inspector_Test__c";
  vm.doExport();
  await waitForSpinner();
  assert(!vm.canDelete(), "Delete button should be disabled as there is no Id field included in the query");

  queryInput.value = "select Id, Name from Inspector_Test__c where Name = 'no such name'";
  vm.doExport();
  await waitForSpinner();
  assert(!vm.canDelete(), "Delete button should be disabled as there are no records to delete"); //Id field is not included in the query

  queryInput.value = "select Id, Name from Inspector_Test__c";
  vm.doExport();
  await waitForSpinner();
  assert(vm.canDelete(), "The Delete button should be enabled");

  vm.setResultsFilter("test3");
  assert(vm.canDelete(), "The Delete button should be enabled");

  vm.setResultsFilter("test5");
  assert(!vm.canDelete(), "The Delete button should be disabled as there are no results after filtering");

  vm.setResultsFilter("");

  // Local edit without Id (TableModel)
  let noIdTable = new RecordTable(() => {}, null);
  noIdTable.describeInfo = vm.describeInfo;
  await noIdTable.addToTable([
    // eslint-disable-next-line camelcase
    {attributes: {type: "Inspector_Test__c"}, Name: "old1", Number__c: 100.01},
    // eslint-disable-next-line camelcase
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

  // commitPendingLocalEdits flushes open edits into data.table and clears pending state
  insertModel.editCell(1, 0);
  insertModel.setEditCell(1, 0, "committed2");
  assert(insertModel.hasPendingEdits(), "hasPendingEdits should be true while edit is open");
  assert(insertModel.commitPendingLocalEdits(), "commitPendingLocalEdits should return true when committing open edits");
  assertEquals("committed2", noIdTable.table[2][1]);
  assert(!insertModel.hasPendingEdits(), "hasPendingEdits should be false after commitPendingLocalEdits");
  assert(!insertModel.commitPendingLocalEdits(), "commitPendingLocalEdits should return false when nothing is pending");

  // cancelEditCell clears dirty/editing state and endEdit preserves cancelled cells
  insertModel.editRow(0);
  insertModel.setEditCell(0, 0, "cancelled");
  insertModel.cancelEditCell(0, 0);
  insertModel.setEditCell(0, 1, "999.99");
  insertModel.endEdit(0);
  assertEquals("cloned", noIdTable.table[1][1]);
  assertEquals("999.99", noIdTable.table[1][2]);

  // Untouched open edits exit edit mode without marking hasLocalEdits or returning true
  let noopModel = new TableModel(vm.sfHost, () => {}, {allowEditWithoutId: true});
  noopModel.dataChange(noIdTable);
  noopModel.header = [{name: "Name", idx: 1, id: 0}, {name: "Number__c", idx: 2, id: 1}];
  noopModel.rows = [
    {id: 0, idx: 1, ref: noIdTable.table[1], cells: [{id: 0, idx: 1, label: "cloned"}, {id: 1, idx: 2, label: "999.99"}]},
    {id: 1, idx: 2, ref: noIdTable.table[2], cells: [{id: 0, idx: 1, label: "committed2"}, {id: 1, idx: 2, label: 200.02}]}
  ];
  noopModel.editCell(0, 0);
  assert(!noopModel.hasDirtyPendingEdits(), "hasDirtyPendingEdits should stay false for untouched open cell");
  assert(!noopModel.commitPendingLocalEdits(), "commitPendingLocalEdits should return false when open cell was not modified");
  assert(!noopModel.hasLocalEdits, "hasLocalEdits should stay false when open cell was not modified");
  assert(!noopModel.hasPendingEdits(), "commitPendingLocalEdits should still clear untouched open cell");
  noopModel.editRow(0);
  noopModel.endEdit(0);
  assert(!noopModel.hasLocalEdits, "endEdit should not mark hasLocalEdits when no cell was modified");
  assert(!noopModel.hasPendingEdits(), "endEdit should exit edit mode for untouched cells");
  noopModel.editRow(0);
  noopModel.doApplyAllLocal(0);
  assert(!noopModel.hasLocalEdits, "doApplyAllLocal should not mark hasLocalEdits when editRow cells were not modified");
  assert(!noopModel.hasPendingEdits(), "doApplyAllLocal should exit edit mode for untouched editRow cells");
  assert(!noopModel.rows[0].cells.some(c => c.isEditing), "doApplyAllLocal should clear isEditing on source row cells");
  assertEquals("cloned", noIdTable.table[1][1]);
  assertEquals("999.99", noIdTable.table[1][2]);
  assertEquals("committed2", noIdTable.table[2][1]);
  assertEquals(200.02, noIdTable.table[2][2]);

  // Synthetic null-label cell opened without typing preserves null on endEdit and commitPendingLocalEdits
  let nullTable = new RecordTable(() => {}, null);
  nullTable.describeInfo = vm.describeInfo;
  // eslint-disable-next-line camelcase
  await nullTable.addToTable([{attributes: {type: "Inspector_Test__c"}, Name: null, Number__c: 50}]);
  let nullModel = new TableModel(vm.sfHost, () => {}, {allowEditWithoutId: true});
  nullModel.dataChange(nullTable);
  nullModel.header = [{name: "Name", idx: 1, id: 0}, {name: "Number__c", idx: 2, id: 1}];
  nullModel.rows = [{id: 0, idx: 1, ref: nullTable.table[1], cells: [{id: 0, idx: 1, label: null}, {id: 1, idx: 2, label: 50}]}];
  nullModel.editCell(0, 0);
  nullModel.endEdit(0);
  assert(!nullModel.hasLocalEdits, "endEdit on untouched null-label cell should not mark hasLocalEdits");
  assertEquals(null, nullTable.table[1][1]);
  nullModel.editCell(0, 0);
  assert(!nullModel.commitPendingLocalEdits(), "commitPendingLocalEdits on untouched null-label cell should return false");
  assert(!nullModel.hasLocalEdits, "commitPendingLocalEdits on untouched null-label cell should not mark hasLocalEdits");
  assertEquals(null, nullTable.table[1][1]);

  // Horizontally scrolled wide table: offscreen dirty cell in editedRows still applies in doApplyAllLocal
  let scrolledTable = new RecordTable(() => {}, null);
  scrolledTable.describeInfo = vm.describeInfo;
  await scrolledTable.addToTable([
    // eslint-disable-next-line camelcase
    {attributes: {type: "Inspector_Test__c"}, Name: "wide1", Number__c: 10.5},
    // eslint-disable-next-line camelcase
    {attributes: {type: "Inspector_Test__c"}, Name: "wide2", Number__c: 20.5}
  ]);
  let scrolledModel = new TableModel(vm.sfHost, () => {}, {allowEditWithoutId: true});
  scrolledModel.dataChange(scrolledTable);
  scrolledModel.header = [{name: "Name", idx: 1, id: 0}, {name: "Number__c", idx: 2, id: 1}];
  scrolledModel.rows = [
    {id: 0, idx: 1, ref: scrolledTable.table[1], cells: [{id: 0, idx: 1, label: "wide1"}, {id: 1, idx: 2, label: "10.5"}]},
    {id: 1, idx: 2, ref: scrolledTable.table[2], cells: [{id: 0, idx: 1, label: "wide2"}, {id: 1, idx: 2, label: "20.5"}]}
  ];
  scrolledModel.editRow(0);
  scrolledModel.setEditCell(0, 0, "scrolledEdit");
  // Simulate column 1 (Name) scrolled offscreen while column 2 (Number__c) stays visible
  scrolledModel.header = [{name: "Number__c", idx: 2, id: 0}];
  scrolledModel.rows[0].cells = [scrolledModel.rows[0].cells[1]];
  scrolledModel.rows[1].cells = [scrolledModel.rows[1].cells[1]];
  scrolledModel.doApplyAllLocal(0);
  assertEquals("scrolledEdit", scrolledTable.table[1][1]);
  assertEquals("scrolledEdit", scrolledTable.table[2][1]);
  assertEquals(10.5, scrolledTable.table[1][2]);
  assertEquals(20.5, scrolledTable.table[2][2]);
  assert(scrolledModel.hasLocalEdits, "hasLocalEdits should be true when offscreen dirty cell is applied");
  assert(!scrolledModel.hasPendingEdits(), "doApplyAllLocal should clear both visible and offscreen edit state");

  // AggregateResult, GraphQL aggregate, and SOSL isSearch must block edit without Id
  let aggTable = new RecordTable(() => {}, null);
  aggTable.describeInfo = vm.describeInfo;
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

  noIdTable.isSearch = false;
  noIdTable.isGraphAggregate = true;
  let graphModel = new TableModel(vm.sfHost, () => {}, {allowEditWithoutId: true});
  graphModel.dataChange(noIdTable);
  graphModel.header = [{name: "Name", idx: 1, id: 0}];
  graphModel.rows = [{id: 0, idx: 1, ref: noIdTable.table[1], cells: [{id: 0, idx: 1, label: "cloned"}]}];
  graphModel.editCell(0, 0);
  assert(!graphModel.hasPendingEdits(), "GraphQL aggregate results should not allow edit without Id");
  noIdTable.isGraphAggregate = false;

  // Lowercase "id" column is recognized by hasIdColumn and blocked from inline edit
  let lowerIdTable = new RecordTable(() => {}, null);
  lowerIdTable.describeInfo = vm.describeInfo;
  await lowerIdTable.addToTable([{attributes: {type: "Inspector_Test__c"}, id: "a00000000000001AAA", Name: "lower"}]);
  insertModel.dataChange(lowerIdTable);
  assert(insertModel.hasIdColumn(), "hasIdColumn should detect lowercase id column");
  insertModel.header = [{name: "id", idx: 1, id: 0}, {name: "Name", idx: 2, id: 1}];
  insertModel.rows = [{id: 0, idx: 1, ref: lowerIdTable.table[1], cells: [{id: 0, idx: 1, label: "a00000000000001AAA"}, {id: 1, idx: 2, label: "lower"}]}];
  insertModel.editCell(0, 0);
  assert(!insertModel.hasPendingEdits(), "Lowercase id cell should not be editable");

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
  if (vm.tableModel.rows.length === 0) {
    vm.tableModel.header = [{name: "Name", idx: 1, id: 0}, {name: "Number__c", idx: 2, id: 1}];
    vm.tableModel.rows = [{
      id: 0,
      idx: 1,
      ref: vm.exportedData.table[1],
      cells: [{id: 0, idx: 1, label: "test1"}, {id: 1, idx: 2, label: "100.01"}]
    }];
  }
  let nameColIdx = vm.tableModel.header.findIndex(col => col.name === "Name");
  assert(nameColIdx !== -1, "Expected Name column in tableModel.header");
  vm.tableModel.editCell(0, nameColIdx);
  assert(!vm.canInsert(), "Insert button should stay disabled when an open cell has not been modified");
  vm.tableModel.setEditCell(0, nameColIdx, "Café — cloned");
  assert(vm.tableModel.hasPendingEdits(), "Expected pending edits before flush");
  assert(vm.tableModel.hasDirtyPendingEdits(), "Expected dirty pending edits after modifying cell");
  assert(!(vm.tableModel.hasIdColumn() && vm.tableModel.hasPendingEdits()), "Save all must stay guarded when Id is absent");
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
  assertEquals(null, vm.buildInsertImportArgs().get("apitype"));
  vm.apiType = "query";
  vm.exportedData.isTooling = true;
  assertEquals("Tooling", vm.buildInsertImportArgs().get("apitype"));
  vm.exportedData.isTooling = false;
  vm.exportedData.table[1][0].attributes.type = "Sample_Setting__mdt";
  assertEquals("upsertMetadata", vm.buildInsertImportArgs().get("action"));

  // SOSL search and GraphQL aggregate flags must keep Insert disabled
  vm.exportedData.table[1][0].attributes.type = "Inspector_Test__c";
  assert(vm.canInsert(), "Insert button should be enabled with local edits");
  vm.exportedData.isSearch = true;
  assert(!vm.canInsert(), "Insert button should be disabled for SOSL search results");
  vm.exportedData.isSearch = false;
  vm.exportedData.isGraphAggregate = true;
  assert(!vm.canInsert(), "Insert button should be disabled for GraphQL aggregate results");
  vm.exportedData.isGraphAggregate = false;

  // Aggregate query must keep Insert disabled
  queryInput.value = "select COUNT(Id) cnt from Inspector_Test__c";
  vm.doExport();
  await waitForSpinner();
  assert(!vm.canInsert(), "Insert button should be disabled for aggregate queries");

  // Autocomplete load errors
  let restOrig = sfConn.rest;
  let restError = () => Promise.reject();

  // Autocomplete load errors for global describe
  setQuery("select Id from Acco", "", "");
  sfConn.rest = restError;
  vm.autocompleteReload();
  assertEquals("Loading metadata...", vm.autocompleteResults.title);
  assertEquals(0, vm.autocompleteResults.results.length);
  await waitForSpinner();
  assertEquals("Loading metadata failed.", vm.autocompleteResults.title);
  assertEquals(1, vm.autocompleteResults.results.length);
  sfConn.rest = restOrig;
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("Loading metadata...", vm.autocompleteResults.title);
  assertEquals(0, vm.autocompleteResults.results.length);
  await waitForSpinner();
  assertEquals("Objects suggestions:", vm.autocompleteResults.title);

  // Autocomplete load errors for object describe
  sfConn.rest = restError;
  setQuery("select Id", "", " from Account");
  assertEquals("Loading Account metadata...", vm.autocompleteResults.title);
  assertEquals(0, vm.autocompleteResults.results.length);
  await waitForSpinner();
  assertEquals("Loading Account metadata failed.", vm.autocompleteResults.title);
  assertEquals(1, vm.autocompleteResults.results.length);
  sfConn.rest = restOrig;
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("Loading Account metadata...", vm.autocompleteResults.title);
  assertEquals(0, vm.autocompleteResults.results.length);
  await waitForSpinner();
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);

  // Autocomplete load errors for relationship object describe
  sfConn.rest = restError;
  setQuery("select Id, OWNER.USERN", "", " from Account");
  assertEquals("Loading User metadata...", vm.autocompleteResults.title);
  assertEquals(0, vm.autocompleteResults.results.length);
  await waitForSpinner();
  assertEquals("Loading User metadata failed.", vm.autocompleteResults.title);
  assertEquals(1, vm.autocompleteResults.results.length);
  sfConn.rest = restOrig;
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("Loading Account metadata...", vm.autocompleteResults.title);
  assertEquals(0, vm.autocompleteResults.results.length);
  await waitForSpinner();
  assertEquals("User fields suggestions:", vm.autocompleteResults.title);

  assertEquals("SELECT Id, name, foo, bar,\n  tst\nFROM Account", vm.formatQuery("select Id,name,foo,bar,tst from Account"));
  assertEquals("SELECT Id,\n  (\n    SELECT Id\n    FROM contacts\n  ),\n  (\n    SELECT Id\n    FROM cases\n  )\nFROM Account", vm.formatQuery("select Id, (select Id from contacts), (select Id from cases) from Account"));
  assertEquals("SELECT Id\nFROM Account\nWHERE test = 1\nAND toto like '%A%'", vm.formatQuery("select Id from Account where test=1 and toto like '%A%'"));

  // Autocomplet find object name
  setQuery("find {test} returning Account", "", "");
  //await waitForSpinner();

  // Autocomplete find object names
  assertEquals("Objects suggestions:", vm.autocompleteResults.title);
  let findaccountsAutocompletes = getValues(vm.autocompleteResults.results);
  assert(findaccountsAutocompletes.length > 1);
  assert(findaccountsAutocompletes.includes("Account"));
  //assert(findaccountsAutocompletes.includes("AccountContactRelation"));

  // Autocomplet find object name
  setQuery("find {test} returning User,Account", "", "");
  //await waitForSpinner();

  // Autocomplete object names
  assertEquals("Objects suggestions:", vm.autocompleteResults.title);
  let findaccountAutocompletes = getValues(vm.autocompleteResults.results);
  assert(findaccountAutocompletes.length > 1);
  assert(findaccountAutocompletes.includes("Account"));
  //assert(findaccountAutocompletes.includes("AccountContactRelation"));

  // Autocomplete field name in FIND with no field metadata
  setQuery("find {test} returning Account(Id, nam", "", ")");
  //await waitForSpinner();

  // Autocomplete field name in FIND, sould automatically update when describe call completes
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals("Name", getValues(vm.autocompleteResults.results)[0]);

  // Select multiple values in SELECT using Ctrl+Space
  setQuery("find {test} returning Account(Id, shipp", "", ")");
  assertEquals("find {test} returning Account(Id, shipp)", queryInput.value);
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals(expectedShippingSuggestionValues, getValues(vm.autocompleteResults.results));
  vm.editorAutocompleteHandler({ctrlSpace: true});
  assertEquals("find {test} returning Account(Id, " + expectedShippingFieldOrder.join(", ") + ")", queryInput.value);

  // Autocomplete relationship field in SELECT
  setQuery("find {test} returning Account(Id, OWNE", "", ")");
  assertEquals("find {test} returning Account(Id, OWNE)", queryInput.value);
  assertEquals("Account fields suggestions:", vm.autocompleteResults.title);
  assertEquals(["Owner.", "OwnerId", "Ownership"], getValues(vm.autocompleteResults.results));

  // Select relationship field in SELECT
  vm.autocompleteClick(vm.autocompleteResults.results[0], 0);
  assertEquals("find {test} returning Account(Id, Owner.)", queryInput.value);
  assertEquals("User fields suggestions:", vm.autocompleteResults.title);
  let findUserAutocompletes = getValues(vm.autocompleteResults.results);
  assert(findUserAutocompletes.includes("AboutMe"));
}
