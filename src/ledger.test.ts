import assert from "node:assert/strict";
import { test } from "node:test";
import { LEDGER_DDL } from "./ledger.ts";

test("LEDGER_DDL is the exact ledger table statement", () => {
  assert.equal(
    LEDGER_DDL,
    "CREATE TABLE IF NOT EXISTS schema_migrations (number integer PRIMARY KEY, " +
      "name text NOT NULL, sha256 text NOT NULL, " +
      "started_at timestamptz NOT NULL DEFAULT now(), applied_at timestamptz)",
  );
});
