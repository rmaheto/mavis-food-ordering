// Read-only schema readiness: the migration ledger must show the highest
// shipped migration applied and no unfinished row. This module never migrates.

import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LEDGER_TABLE = "schema_migrations";

function findRequiredVersion(): number | undefined {
  try {
    const directory = resolve(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
    const versions = readdirSync(directory)
      .map((name) => /^(\d+)_.*\.sql$/.exec(name))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]))
      .filter((version) => Number.isSafeInteger(version));
    if (versions.length === 0) return undefined;
    return Math.max(...versions);
  } catch {
    return undefined;
  }
}

export const REQUIRED_SCHEMA_VERSION = findRequiredVersion();

export interface Queryable {
  query(text: string, values?: readonly unknown[]): Promise<unknown>;
}

const READY_QUERY =
  `SELECT (EXISTS (SELECT 1 FROM ${LEDGER_TABLE} WHERE number = $1 ` +
  `AND applied_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM ${LEDGER_TABLE} ` +
  `WHERE applied_at IS NULL)) AS ready`;

// True only when the ledger is readable and shows the required version applied
// with no unfinished row; a missing or unreadable ledger is false. Never throws.
export async function schemaReady(db: Queryable): Promise<boolean> {
  if (REQUIRED_SCHEMA_VERSION === undefined) return false;
  try {
    const result = await db.query(READY_QUERY, [REQUIRED_SCHEMA_VERSION]);
    if (typeof result !== "object" || result === null) return false;
    const rows: unknown = (result as { rows?: unknown }).rows;
    if (!Array.isArray(rows)) return false;
    const first: unknown = rows[0];
    if (typeof first !== "object" || first === null) return false;
    return (first as { ready?: unknown }).ready === true;
  } catch {
    return false;
  }
}
