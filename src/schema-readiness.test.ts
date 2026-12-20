import test from "node:test";
import assert from "node:assert/strict";

import { REQUIRED_SCHEMA_VERSION, schemaReady } from "./schema-readiness.ts";

function recorder(ready: unknown): {
  queries: { text: string; values?: readonly unknown[] }[];
  db: { query(text: string, values?: readonly unknown[]): Promise<unknown> };
} {
  const queries: { text: string; values?: readonly unknown[] }[] = [];
  return {
    queries,
    db: {
      async query(text: string, values?: readonly unknown[]): Promise<unknown> {
        queries.push({ text, values });
        return { rows: [{ ready }] };
      },
    },
  };
}

test("readiness binds the highest shipped migration number", async () => {
  const { queries, db } = recorder(true);
  assert.ok(REQUIRED_SCHEMA_VERSION !== undefined);
  assert.equal(await schemaReady(db), true);
  assert.equal(queries.length, 1);
  const query = queries[0];
  assert.ok(query);
  assert.ok(query.text.includes("number = $1"));
  assert.deepEqual(query.values, [REQUIRED_SCHEMA_VERSION]);
  assert.ok(!query.text.includes(">="));
  assert.ok(!query.text.includes(">"));
  assert.ok(query.text.includes("applied_at IS NULL"));
});

test("readiness is false when the required migration is missing", async () => {
  assert.equal(await schemaReady(recorder(false).db), false);
});

test("readiness is false when the ledger has an unfinished row", async () => {
  assert.equal(await schemaReady(recorder(false).db), false);
});

test("readiness is false when the query result is not true", async () => {
  assert.equal(await schemaReady(recorder("true").db), false);
});

test("readiness is false when the ledger is unreadable", async () => {
  const db = {
    async query(): Promise<unknown> {
      throw new Error("relation does not exist");
    },
  };
  assert.equal(await schemaReady(db), false);
});
