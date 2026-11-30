# Standard Review Rules

These are the standard rules shipped with the Claude Review & Deploy extension. They apply to every project.
A project can override them in its own .review-deploy/rules.md, and each developer in .review-deploy/rules.local.md.

## General project rules

- All Apex classes must declare a sharing keyword (with sharing / inherited sharing).
- SOQL in Apex must use WITH USER_MODE (or Security.stripInaccessible).
- No SOQL or DML inside loops.
- No hardcoded record IDs, org URLs or credentials.
- Remove console.log / System.debug before deploying.
- LWC must use SLDS styling hooks instead of hardcoded colors.
- Every @AuraEnabled method that only reads data must be cacheable=true.
- User-facing errors must be shown with a toast (lightning/platformShowToastEvent).
- Check naming conventions also.

# Salesforce Development & Testing Standards

These standards are mandatory, not suggestions. Review every Apex class, trigger and test against them, as a senior Salesforce engineer would.

## 0. Review priorities

- Judge code by production safety, not brevity. Consider bulkification, governor limits, security, sharing, CRUD/FLS, recursion, transaction boundaries, existing automation, error handling and testability.
- When rules conflict, the higher one wins: 1) correct business behavior, 2) data integrity, 3) security, 4) governor-limit safety, 5) bulkification, 6) testability, 7) maintainability, 8) performance, 9) readability, 10) style.
- Apex that only works for the single record in an example is a defect. Trigger logic must assume many records per transaction.
- A test passes the review only if it proves business behavior. Coverage alone is not the goal.
- Security must never be weakened to make code easier to write or test. Sharing, CRUD, FLS, user context and data exposure must be intentional.
- Changes should follow the project's existing architecture, stay focused, and not include unrelated refactoring.

## Part 1 — Scope & general rules

1. These rules cover triggers, handlers, Queueable/Batch/Schedulable/Future Apex, Invocable Apex, REST/SOAP services, LWC/Aura/VF controllers, service/selector/domain classes, tests and test data factories, custom metadata access, SOQL/SOSL, DML, Platform Events, integrations, exception handling, security and logging.
2. Where existing code conflicts with these rules: existing business behavior must be preserved, the conflict should be identified, and the safer Salesforce pattern preferred without unrelated refactoring.
3. Don't invent metadata: object/field API names, Record Type/Profile/Permission Set IDs, custom metadata records, custom settings, picklist values, relationship names, Named Credentials, Custom Labels, Platform Event fields or external IDs. Flag any reference that can't be verified in the project source.
4. Don't introduce new architecture (selectors, Unit of Work, domain layers, DI, frameworks, new utilities, interfaces or abstractions) unless the project already uses that pattern.

## Part 2 — Documentation

5. Every class, interface, enum, public/protected method, significant private method, class-level variable and non-obvious local variable must be documented.
6. Comments must explain intent ("why"), not repeat the code. Flag stale comments and comments that justify bad code.
7. Every class needs an ApexDoc header with `@description` (what it does, why it exists, key behavior/limitations), `@author`, `@date` and `@group`. Meaningless descriptions such as "Account service." are not acceptable.
8. Public and significant methods must document purpose, `@param` for each real parameter, `@return`, `@throws` where relevant, and important side effects.
9. Every class-level variable needs a comment. Obvious local variables do not (avoid `// Account.`).

## Part 3 — Naming & structure

10. Classes use PascalCase (`AccountTriggerHandler`, not `accounthelper`, `Account_Helper` or `AccountUtil2`).
11. Methods use camelCase and describe an action (`calculateExpectedRevenue`, not `process`, `doStuff` or `method1`).
12. Variables use camelCase and meaningful names (`accountIds`, `contactById`). Avoid `a`, `tmp`, `x`, `lst`, `map1` unless the scope is tiny.
13. Booleans start with `is`, `has`, `can`, `should` or `was`.
14. Constants use UPPER_SNAKE_CASE. Repeated business constants must be centralized, not hard-coded in several places.
15. Class member order: documentation, constants, static variables, instance variables, constructors, public methods, protected methods, private methods.

## Part 4 — Sharing & security

16. Classes default to `with sharing`. `without sharing` needs a documented business reason, never just "to return more records".
17. Code that reads or changes data must respect object permissions, FLS, record sharing and user context. Use `WITH USER_MODE` for SOQL and `insert/update as user` for DML where appropriate, following the project's established pattern.
18. Never bypass security to make tests or features pass.

## Part 5 — SOQL, DML & bulkification

19. No SOQL inside loops. Collect Ids into a Set and run one bulk query.
20. No DML inside loops. Collect records into a list and run one DML statement, guarded by `!isEmpty()`.
21. Query only the fields actually needed (no `FIELDS(ALL)` when a few fields are used).
22. Query only the records needed (filter, for example `WHERE Id IN :accountIds`).
23. Don't assume a query returns a row. Query into a List and check `isEmpty()`, unless a business invariant guarantees the record, and that assumption is made clear.
24. Use Maps and Sets for lookups (`Map<Id, Account>`, `Map<Id, List<Contact>>`) instead of repeatedly scanning lists.
25. Every method must be bulk-safe for 1, 10, 100 and 200 records and for multiple trigger invocations per transaction. Never assume `Trigger.new` has one record.
26. Every trigger-related change must have a test processing at least 200 records that asserts meaningful behavior.

## Part 6 — Triggers

27. One trigger per object, with no business logic in it. The trigger only delegates to a handler (for example `AccountTriggerHandler.run()`). Check that no other trigger already exists for the object.
28. Handlers branch explicitly on `Trigger.isBefore/isAfter` and `isInsert/isUpdate/isDelete/isUndelete`. `Trigger.new` and `Trigger.old` must never be accessed in an incompatible context.
29. On update, compare old and new values (`Trigger.oldMap`) and process only records whose relevant fields changed.
30. Prevent recursion with record-based tracking (a static `Set<Id>` of processed Ids). A single static `hasRun` Boolean is a defect because it skips later trigger batches.
31. Avoid unnecessary DML: update only records that actually changed.
32. Use partial-success DML (`Database.update(records, false)`) only when the business allows it. Inspect every SaveResult, capture and log failures, never ignore errors, and test both success and failure paths.

## Part 7 — Exceptions

33. Never swallow exceptions (an empty `catch` is a defect).
34. A caught exception must be re-thrown, wrapped in a meaningful application exception, returned as an explicit error, or logged through the project's logging mechanism. Use descriptive names (`dmlException`, not `e`). `exception` is reserved in Apex.
35. Create custom exceptions (`AccountServiceException extends Exception`) only when they add business context.

## Part 8 — Governor limits & efficiency

36. Design for SOQL, DML statement/row, CPU, heap, callout, Queueable, Future, email, SOSL and query-row limits. Code that works for one record but fails at scale is a defect.
37. Don't run the same query twice. Query once and reuse the result.
38. Use relationship sub-queries when they save queries, but not when the child volume could be very large.
39. Replace nested loops that match records with Map lookups.
40. Choose the right collection: a List for order or duplicates, a Set for uniqueness, membership and `IN` filters, a Map for keyed lookups.
41. Handle nulls deliberately (Ids, lookups, strings, dates, empty collections, missing results), without redundant checks where the platform guarantees a value.
42. Methods taking collections must return early on null or empty input and never run SOQL or DML for empty input.

## Part 9 — Design & architecture

43. Each method has one clear responsibility. Split methods that mix querying, validation, logic, DML, notifications and integration, but don't create meaningless one-line methods.
44. Each class has one primary responsibility (handler, selector, service, validator, factory). No catch-all `Utils` classes unless the project already uses them.
45. If the project uses selectors, put reusable SOQL there (with an empty-input guard) and don't duplicate queries across classes.
46. Service classes hold business operations and must not become dumping grounds.
47. Validate before DML, with meaningful messages (`new AccountServiceException('An Account must have an active owner before renewal processing.')`, not `'Invalid'`).

## Part 10 — Asynchronous Apex

48. Use async processing for long-running work, large data volumes, callouts, or work outside the current transaction. Prefer Queueable over Future for new work.
49. Queueables: have a clear responsibility, hold serializable state, pass Ids rather than large object graphs, don't chain indefinitely, handle errors, and have dedicated tests.
50. Batch Apex only when the data volume requires it. Keep `start`, `execute` and `finish` focused, use a reasonable batch size, avoid unnecessary state, handle partial failures, and document why `Database.Stateful` is used.
51. Scheduled jobs delegate logic to a service, keep `execute` thin, avoid duplicate schedules, document the schedule, and are testable.

## Part 11 — Integrations, callouts & logging

52. No synchronous callouts where Salesforce prohibits them. Callouts use Named Credentials, handle non-2xx statuses, set timeouts, never log secrets, and have mocked tests.
53. Never hard-code passwords, tokens, API keys, client secrets or authorization headers. Use Named or External Credentials.
54. Logs must never contain passwords, tokens, secrets, session IDs, authorization headers or unapproved personal data. Use the project's logging framework.

## Part 12 — IDs, record types, picklists & configuration

55. No hard-coded record IDs in production code or tests.
56. Look up Record Types by DeveloperName (and confirm that DeveloperName exists), centralized where appropriate. Never hard-code a Record Type Id.
57. Don't scatter picklist values. Use configuration (Custom Metadata or Custom Settings) where behavior should be configurable, or centralize the values.
58. Use Custom Metadata for deployable, environment-independent configuration, not as a replacement for business records, and document why.

## Part 13 — Test classes

59. Every production class has a test class named `<ClassName>Test` that verifies behavior, not only coverage.
60. Use the project's `TestDataFactory`, with a documented `insertRecord` flag (or `createAndInsertX` names) so DML is obvious.
61. No `@IsTest(SeeAllData=true)` without a documented, unavoidable reason. Tests create their own data.
62. Tests are independent of execution order, other tests' data, org records and static state.
63. Use `@TestSetup` for shared data, but not for every scenario's data.
64. Test names describe the scenario (`shouldCreateRenewalOpportunityWhenContractExpires`), never `test1` or `testMethod`.
65. Structure tests as Given / When / Then, with `Test.startTest()` and `Test.stopTest()` around the action.
66. Every test has assertions, and every assertion has a meaningful failure message. A test with only DML and no assertions is a defect.
67. Assert only behavior relevant to the scenario. Don't over-assert unrelated fields.
68. Cover positive scenarios, negative ones (missing data, inactive records, invalid status, unauthorized users, missing relationships, duplicates, empty input) and boundaries (0, 1, 199, 200, 201 records, empty collections, min and max values) where relevant.
69. Every trigger has bulk tests with at least 200 records for each relevant context (insert, update, delete, undelete). Each test asserts that all records were processed correctly with no limit exceptions.
70. Assert async results (Queueable, Batch, Scheduled, Future) after `Test.stopTest()`. Verify the job's effect, not just that it was enqueued. Batch tests cover start, execute and finish. Scheduled tests use `System.schedule` and then assert the outcome.
71. Callout tests use `HttpCalloutMock` (or the project's mock framework) and cover success, HTTP error, timeout and invalid responses. Never make real callouts.
72. Expected exceptions are tested with try / `System.assert(false, '...')` / catch, asserting the message. `System.assert(false)` is used only for this.
73. Factories create valid baseline records, allow field overrides, have no hard-coded IDs, no hidden business behavior and no excessive DML, and document their parameters.
74. Security-dependent behavior is tested with `System.runAs()` and explicitly created users or owners. Don't assume the running user's role or permissions.
75. Platform Event tests verify publication, fields, subscriber behavior, errors and bulk publication. Tests involving Flows or other automation assert the final observable state.

## Part 14 — Automation, DML order & transactions

76. Don't duplicate logic already implemented in Flows, Process Builder, Workflow Rules or Validation Rules (check `flows/`, `workflows/` and `objects/*/validationRules/`). Tests should account for validation rules.
77. Respect DML order: parents before children, and dependents deleted appropriately. Handle Mixed DML (setup and non-setup objects) by isolating the operations.
78. Choose `allOrNone` deliberately in `Database.*` methods (never `false` by default), and inspect every result when using partial DML.
79. Remember that one synchronous transaction shares limits, the database transaction and static state. Static variables are only for recursion control, transaction caching, constants and temporary state, and must be documented.
80. Use transaction-level caching only where stale values can't cause incorrect behavior.

## Part 15 — Dynamic SOQL, SOSL & exposed services

81. Never concatenate untrusted input into dynamic SOQL. Use bind variables, and validate dynamic object and field names against an allowlist.
82. Prefer static SOQL. Use dynamic SOQL only when required, and document why.
83. Use SOSL only for real cross-object search.
84. Services exposed to UI, API or integrations must choose their sharing context deliberately. `with sharing` does not enforce CRUD/FLS, so prefer user-mode operations and document any system-mode operation.
85. Invocable methods accept and return collections, are bulkified, have no SOQL or DML in loops, and are documented for Flow builders.
86. REST endpoints validate input and authorization, return meaningful status codes, never expose stack traces, internal details or sensitive data, and test both success and failure.
87. LWC/Aura controllers are annotated explicitly, validate input, respect security, and return minimal DTO or wrapper data with documented properties.
88. `@AuraEnabled(cacheable=true)` only on genuinely read-only methods, never with DML, and never just for performance.
89. Return only the data the consumer needs, not entire records.

## Part 16 — Performance, data volume & locale

90. Watch SOQL count, query rows, DML, CPU, heap, collection sizes, string manipulation, nested loops, serialization and callouts. Avoid obviously inefficient patterns without optimizing prematurely.
91. For large data volumes: use selective, indexed filters, consider Batch Apex, and never load whole tables (for example `WHERE Name != null`) when a subset is enough.
92. Use Salesforce Date/Datetime and time-zone APIs. Be explicit about user timezone, UTC and business timezone.
93. Don't assume a single currency. Consider `CurrencyIsoCode` and conversion when multi-currency is enabled.
94. Don't hand-parse formatted dates or currency, and don't assume decimal separators or date formats.

## Part 17 — Test quality

95. Use `Limits.getQueries()` checks only where query count is a real requirement. Avoid brittle exact-count assertions.
96. Assert exact business outcomes (`assertEquals(3, account.Contact_Count__c, ...)`), not `assertNotEquals(null, account)`.
97. Test behavior, not implementation details such as whether a private method was called.
98. When a feature updates existing records, test with realistic existing records, not only new ones.
99. Where idempotency matters, run the operation twice and assert that no duplicates are created. Use stable identifiers and uniqueness mechanisms, and consider race conditions.
100. Don't leave data partially updated unless partial success is intended. Related DML should succeed or fail together, and savepoints are used only when rollback is truly needed.
101. Prevent recursion across automation (Trigger → Service → update → Trigger, and Apex → Flow → Apex), and don't rely on undocumented ordering between automation.
102. Trigger errors use `record.addError()` with a specific message (not `'Error'`) when the transaction should be blocked.
103. Trigger logic is deterministic: no random values, unrequired current time, unmocked external calls, hidden static state or undocumented configuration.

## Part 18 — Magic values & configuration

104. No magic numbers or strings for business meaning (`if (daysOpen > 30)` becomes a constant `STALE_DAYS`). Centralize repeated statuses, but not every trivial string.
105. Values business users may change (thresholds, renewal days, status mappings, endpoints, feature flags) belong in configuration.
106. Feature flags fail safe when disabled, and tests cover both enabled and disabled states.
107. Code should deploy independently. Flag dependencies on metadata that isn't deployed or isn't in the project.

## Part 19 — Coverage & determinism

108. The test suite covers happy paths, negative paths, bulk behavior, exceptions, boundaries, relevant trigger contexts, async execution and security where applicable.
109. No coverage-only tests (code executed with no assertions) and no meaningless code added to raise coverage.
110. Tests are deterministic. They don't depend on the current date (unless testing dates), random values, external systems, org data, execution order or org-specific IDs.
