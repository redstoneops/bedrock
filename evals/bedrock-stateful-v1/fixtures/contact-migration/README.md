# Contact database upgrade

Export the synchronous function `migrate(db)` directly. The connection is an
open `node:sqlite` DatabaseSync. The caller has no transaction in progress.

* Read `PRAGMA user_version`. Version 1 follows `schema.sql`. Upgrade to
  version 2. Version 2 is a no-op, including after further edits. For any
  other version throw an error with `code: "UNSUPPORTED_VERSION"`.
* Replace `imports` with `contacts`. Keep all five column names, declared types and
  constraints, and enforce a unique pair `(team, email)` in the database.
  Keep unrelated tables unchanged. Advance the version only on success.
* Emails contain printable ASCII. Trim surrounding spaces and lowercase.
  Group rows by exact team and normalized email. In each group copy the row
  with greatest `updated_at`. Ties use greatest `id`. Keep that row's ID,
  team, timestamp and enabled flag.
* A normalized empty email rejects the upgrade with `code: "INVALID_EMAIL"`.
  On any failure leave the original schema, data and version intact. After
  success or failure the connection must remain usable with no transaction open.
