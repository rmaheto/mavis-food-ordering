// Read-only schema readiness: the migration ledger must show version 2
// applied and no unfinished row. This module only reads; it never migrates.

export const LEDGER_TABLE = "schema_migrations";
export const REQUIRED_SCHEMA_VERSION = 2;

export interface Queryable {
  query(text: string): Promise<unknown>;
}

const READY_QUERY =
  `SELECT (EXISTS (SELECT 1 FROM ${LEDGER_TABLE} WHERE number >= ${REQUIRED_SCHEMA_VERSION} ` +
  `AND applied_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM ${LEDGER_TABLE} ` +
  `WHERE applied_at IS NULL)) AS ready`;

// True only when the ledger is readable and shows the required version applied
// with no unfinished row; a missing or unreadable ledger is false. Never throws.
export async function schemaReady(db: Queryable): Promise<boolean> {
  try {
    const result = await db.query(READY_QUERY);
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
