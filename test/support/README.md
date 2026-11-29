# Test support

Code shared by the test suites.

## Files

- `database.ts`: `openTestDatabase()`. PGlite in this process, or real Postgres when `MINAB_TEST_DATABASE_URL` is set.
  Same API for both: `exec`, `query`, `queryResult` (rows and the row count of a write), `executor`, `isolated`, `close`. It loads `citext` and pins the time zone to UTC.
  `numeric` comes back as a `Decimal`, `bigint` as a number, dates as text.
- `json-schema.ts`: `jsonSchemaErrors(schema, value)`, a small JSON Schema (2020-12) checker. It throws on a keyword it does not know, so a schema that grows one fails loudly.
- `keywords.ts`: `ALL_KEYWORDS`, every alphabetic keyword of the grammar (read from the generated grammar).
- `minab.ts`: builds the language services for a schema, parses, checks and runs a program, and compares answers.
- `stored-functions.ts`: `invoiceSchema()` and the stored function `vatOf`, shared by the stored function tests (flows WFC.1).

## Rules

- Open one database for each test file (in `beforeAll`), and close it in `afterAll`.
- Run each case with `db.isolated(...)`: it makes a new schema and drops it after.
