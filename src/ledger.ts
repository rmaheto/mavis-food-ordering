import { LEDGER_TABLE } from "./schema-readiness.ts";

// The single definition of the ledger table.
export const LEDGER_DDL =
  `CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (` +
  "number integer PRIMARY KEY, name text NOT NULL, sha256 text NOT NULL, " +
  "started_at timestamptz NOT NULL DEFAULT now(), applied_at timestamptz)";
