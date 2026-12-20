import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { createApp, shutdown } from "./http.ts";
import { createOrderAccess, orderNumberDigest } from "./order-access.ts";
import type { OrderAccessDatabase } from "./order-access.ts";

interface Failure { count: number; last: number; lock: number | null; updated: number }
interface Order { phone: string; status: string; customerName: string; address: string }

class FakeDatabase implements OrderAccessDatabase {
  readonly attempts = new Map<string, Failure>();
  readonly orders = new Map<string, Order>();
  readonly statements: { sql: string; values: readonly unknown[] }[] = [];
  clock = Date.now();

  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    this.statements.push({ sql, values });
    if (sql.startsWith("SELECT locked_until")) {
      const attempt = this.attempts.get(String(values[0]));
      return attempt === undefined ? [] : [{ locked_until: attempt.lock === null ? null : new Date(attempt.lock) }];
    }
    if (sql.startsWith("SELECT status FROM orders")) {
      const order = this.orders.get(String(values[0]));
      return order !== undefined && order.phone === values[1] ? [{ status: order.status }] : [];
    }
    if (sql.startsWith("DELETE FROM order_lookup_attempts WHERE updated_at")) {
      for (const [digest, attempt] of this.attempts) {
        if (attempt.updated < this.clock - Number(values[0]) * 60 * 60 * 1000
          && (attempt.lock === null || attempt.lock <= this.clock)) this.attempts.delete(digest);
      }
      return [];
    }
    if (sql.startsWith("INSERT INTO order_lookup_attempts")) {
      const digest = String(values[0]);
      const minutes = Number(values[1]);
      const old = this.attempts.get(digest);
      const reset = old === undefined || old.last < this.clock - minutes * 60_000;
      const count = reset ? 1 : old.count + 1;
      this.attempts.set(digest, {
        count,
        last: this.clock,
        lock: count >= 5 ? this.clock + minutes * 60_000 : null,
        updated: this.clock,
      });
      return [];
    }
    if (sql.startsWith("DELETE FROM order_lookup_attempts WHERE order_key_hash")) {
      this.attempts.delete(String(values[0]));
      return [];
    }
    throw new Error("Unexpected query");
  }
}

async function start(database: OrderAccessDatabase, now: () => number = Date.now) {
  const routes = new Map([["POST /api/orders/status", createOrderAccess(database, now).route]]);
  const server = createApp(routes);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${port}/api/orders/status` };
}

async function lookup(url: string, orderNumber: string, telephoneNumber: string, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ orderNumber, telephoneNumber }),
  });
}

test("valid matching pair returns status only; trims input and clears previous failures", async () => {
  const database = new FakeDatabase();
  database.orders.set("ORD-42", { phone: "020 1234 5678", status: "Ready", customerName: "Private Name", address: "Private Address" });
  const digest = orderNumberDigest("ORD-42");
  database.attempts.set(digest, { count: 2, last: database.clock, lock: null, updated: database.clock });
  const { server, url } = await start(database);
  try {
    const response = await lookup(url, " ORD-42 ", " 020 1234 5678 ");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "Ready" });
    assert.equal(database.attempts.has(digest), false);
    assert.equal(response.headers.get("content-type"), "application/json");
  } finally {
    await shutdown(server);
  }
});

test("malformed JSON, non-JSON content, wrong shape, and excessive body are rejected", async () => {
  const database = new FakeDatabase();
  const { server, url } = await start(database);
  try {
    const malformed = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    assert.equal(malformed.status, 400);
    const contentType = await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    assert.equal(contentType.status, 400);
    for (const body of [
      { orderNumber: "X", telephoneNumber: "1", extra: "no" },
      { orderNumber: "X" },
      { orderNumber: " ", telephoneNumber: "1" },
      { orderNumber: 42, telephoneNumber: "1" },
    ]) {
      const invalid = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(invalid.status, 400);
    }
    const oversized = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orderNumber: "X", telephoneNumber: "1", padding: "x".repeat(9000) }) });
    assert.equal(oversized.status, 400);
    assert.equal(database.statements.length, 0);
  } finally {
    await shutdown(server);
  }
});

test("unknown order and wrong telephone return the identical generic 404 and count failures by digest only", async () => {
  const database = new FakeDatabase();
  database.orders.set("ORD-42", { phone: "020 1234 5678", status: "Ready", customerName: "Private Name", address: "Private Address" });
  const { server, url } = await start(database);
  try {
    const wrongTelephone = await lookup(url, "ORD-42", "wrong phone");
    const unknown = await lookup(url, "MISSING", "wrong phone");
    assert.equal(wrongTelephone.status, 404);
    assert.equal(unknown.status, 404);
    assert.deepEqual(await wrongTelephone.json(), { error: "order_not_found" });
    assert.deepEqual(await unknown.json(), { error: "order_not_found" });
    assert.ok(database.attempts.has(orderNumberDigest("ORD-42")));
    assert.ok(database.attempts.has(orderNumberDigest("MISSING")));
    for (const digest of database.attempts.keys()) assert.match(digest, /^[0-9a-f]{64}$/);
    assert.ok(database.statements.every(({ sql }) => !sql.includes("ORD-42") && !sql.includes("MISSING") && !sql.includes("wrong phone")));
    const attemptWrites = database.statements.filter(({ sql }) => sql.startsWith("INSERT INTO order_lookup_attempts"));
    assert.ok(attemptWrites.every(({ values }) => /^[0-9a-f]{64}$/.test(String(values[0])) && values.length === 2));
    assert.ok(database.statements.every(({ sql, values }) => values.length > 0));
  } finally {
    await shutdown(server);
  }
});

test("five failed lookups lock the normalized key; correct telephone gets generic 429 and expiry restarts count", async () => {
  const database = new FakeDatabase();
  database.orders.set("ORD-42", { phone: "020 1234 5678", status: "Ready", customerName: "Private Name", address: "Private Address" });
  const digest = orderNumberDigest("ORD-42");
  const { server, url } = await start(database, () => database.clock);
  try {
    for (let index = 0; index < 5; index += 1) {
      const response = await lookup(url, " ORD-42 ", "incorrect");
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: "order_not_found" });
    }
    assert.equal(database.attempts.get(digest)?.count, 5);
    assert.equal(database.attempts.get(digest)?.lock, database.clock + 15 * 60_000);
    const statementsBeforeCorrect = database.statements.length;
    const locked = await lookup(url, "ORD-42", "020 1234 5678");
    assert.equal(locked.status, 429);
    assert.deepEqual(await locked.json(), { error: "lookup_unavailable" });
    assert.equal(database.statements.length, statementsBeforeCorrect + 1, "locked request must not query order data");
    database.clock += 16 * 60_000;
    const next = await lookup(url, "ORD-42", "incorrect");
    assert.equal(next.status, 404);
    assert.equal(database.attempts.get(digest)?.count, 1);
    assert.equal(database.attempts.get(digest)?.lock, null);
  } finally {
    await shutdown(server);
  }
});

test("failed lookup cleanup removes stale unlocked rows but preserves active locks", async () => {
  const database = new FakeDatabase();
  database.attempts.set("a".repeat(64), { count: 2, last: database.clock - 26 * 60 * 60_000, lock: null, updated: database.clock - 25 * 60 * 60_000 });
  database.attempts.set("b".repeat(64), { count: 5, last: database.clock - 26 * 60 * 60_000, lock: database.clock + 60_000, updated: database.clock - 25 * 60 * 60_000 });
  const { server, url } = await start(database);
  try {
    assert.equal((await lookup(url, "trigger", "bad")).status, 404);
    assert.equal(database.attempts.has("a".repeat(64)), false);
    assert.equal(database.attempts.has("b".repeat(64)), true);
    assert.ok(database.statements.some(({ sql, values }) => sql.includes("updated_at < now()") && values[0] === 24));
  } finally {
    await shutdown(server);
  }
});

test("no request logs include submitted identifiers or personal data", async () => {
  const database = new FakeDatabase();
  const { server, url } = await start(database);
  const previous = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    await lookup(url, "PRIVATE-ORDER-991", "PRIVATE-PHONE-992");
    assert.ok(logged.every((line) => !line.includes("PRIVATE-ORDER-991") && !line.includes("PRIVATE-PHONE-992")));
  } finally {
    console.error = previous;
    await shutdown(server);
  }
});

const integrationUrl = process.env["ORDER_LOOKUP_TEST_DATABASE_URL"];
test("PostgreSQL 16 integration: lock activation, concurrent counts, and count restart", {
  skip: integrationUrl === undefined ? "Set ORDER_LOOKUP_TEST_DATABASE_URL to a disposable PostgreSQL 16 database" : false,
}, async () => {
  if (integrationUrl === undefined) return;
  const { Client } = pg;
  const client = new Client({ connectionString: integrationUrl });
  await client.connect();
  const version = await client.query("SHOW server_version_num");
  const versionNumber = Number(version.rows[0]?.["server_version_num"]);
  assert.ok(versionNumber >= 160000 && versionNumber < 170000, "integration database must be PostgreSQL 16");
  await client.query("CREATE TEMP TABLE order_lookup_attempts (order_key_hash text PRIMARY KEY, failure_count integer NOT NULL, last_failed_at timestamptz NOT NULL, locked_until timestamptz, updated_at timestamptz NOT NULL)");
  await client.query("CREATE TEMP TABLE orders (order_number text PRIMARY KEY, customer_phone text NOT NULL, status text NOT NULL)");
  await client.query("INSERT INTO orders VALUES ('PG-ORDER-1', '555-0100', 'Ready')");
  const database: OrderAccessDatabase = {
    queryRows: async (sql, values = []) => (await client.query(sql, [...values])).rows as unknown[],
  };
  const { server, url } = await start(database);
  try {
    for (let i = 0; i < 5; i += 1) assert.equal((await lookup(url, "PG-ORDER-1", "wrong")).status, 404);
    const digest = orderNumberDigest("PG-ORDER-1");
    const attempt = await client.query("SELECT failure_count, locked_until FROM order_lookup_attempts WHERE order_key_hash = $1", [digest]);
    assert.equal(Number(attempt.rows[0]?.["failure_count"]), 5);
    assert.ok(new Date(attempt.rows[0]?.["locked_until"] as string).getTime() > Date.now());
    const lockedCorrect = await lookup(url, "PG-ORDER-1", "555-0100");
    assert.equal(lockedCorrect.status, 429);

    await client.query("UPDATE order_lookup_attempts SET last_failed_at = now() - interval '16 minutes', locked_until = now() - interval '1 minute', updated_at = now() WHERE order_key_hash = $1", [digest]);
    assert.equal((await lookup(url, "PG-ORDER-1", "wrong")).status, 404);
    const restarted = await client.query("SELECT failure_count, locked_until FROM order_lookup_attempts WHERE order_key_hash = $1", [digest]);
    assert.equal(Number(restarted.rows[0]?.["failure_count"]), 1);
    assert.equal(restarted.rows[0]?.["locked_until"], null);

    await client.query("DELETE FROM order_lookup_attempts WHERE order_key_hash = $1", [digest]);
    const concurrentResponses = await Promise.all(Array.from({ length: 6 }, () => lookup(url, "PG-ORDER-1", "wrong")));
    assert.ok(concurrentResponses.every((response) => response.status === 404 || response.status === 429));
    const concurrent = await client.query("SELECT failure_count, locked_until FROM order_lookup_attempts WHERE order_key_hash = $1", [digest]);
    assert.ok(Number(concurrent.rows[0]?.["failure_count"]) >= 5);
    assert.ok(concurrent.rows[0]?.["locked_until"] instanceof Date);
  } finally {
    await shutdown(server);
    await client.end();
  }
});
