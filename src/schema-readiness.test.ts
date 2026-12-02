import test from "node:test";
import assert from "node:assert/strict";

import { REQUIRED_SCHEMA_VERSION, schemaReady } from "./schema-readiness.ts";

function recorder(ready: unknown): { queries: string[]; db: { query(text: string): Promise<unknown> } } {
  const queries: string[] = [];
  return {
    queries,
    db: {
      async query(text: string): Promise<unknown> {
        queries.push(text);
        return { rows: [{ ready }] };
      },
    },
  };
}

test("readiness query requires the exact required version", async () => {
  const { queries, db } = recorder(true);
  assert.equal(await schemaReady(db), true);
  assert.equal(queries.length, 1);
  const sql = queries[0] ?? "";
  assert.ok(sql.includes(`number = ${REQUIRED_SCHEMA_VERSION}`));
  assert.ok(!sql.includes(">="));
  assert.ok(!sql.includes(">"));
  assert.ok(sql.includes("applied_at IS NULL"));
});

test("readiness is false when the query result is not true", async () => {
  assert.equal(await schemaReady(recorder(false).db), false);
});

test("readiness is false when the ledger is unreadable", async () => {
  const db = {
    async query(): Promise<unknown> {
      throw new Error("relation does not exist");
    },
  };
  assert.equal(await schemaReady(db), false);
});
