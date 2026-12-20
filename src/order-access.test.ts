import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import pg from "pg";
import type { Client as PgClient, Pool as PgPool } from "pg";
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
      const lock = count >= 5 ? this.clock + minutes * 60_000 : null;
      this.attempts.set(digest, { count, last: this.clock, lock, updated: this.clock });
      return [{ locked: lock !== null && lock > this.clock }];
    }
    if (sql.startsWith("DELETE FROM order_lookup_attempts WHERE order_key_hash")) {
      this.attempts.delete(String(values[0]));
      return [];
    }
    throw new Error("Unexpected query");
  }
}

async function start(database: OrderAccessDatabase) {
  const routes = new Map([["POST /api/orders/status", createOrderAccess(database).route]]);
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

test("oversized chunked bodies stop reading at the chunk that crosses the limit", async () => {
  const database = new FakeDatabase();
  const chunks = [Buffer.alloc(4000), Buffer.alloc(4200), Buffer.alloc(1000)];
  const requested: number[] = [];
  let index = 0;
  let paused = false;
  const request = {
    headers: { "content-type": "application/json" },
    pause: () => { paused = true; },
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          requested.push(index);
          const value = chunks[index++];
          return value === undefined ? { done: true, value: undefined } : { done: false, value };
        },
        return: async () => ({ done: true, value: undefined }),
      };
    },
  } as unknown as IncomingMessage;
  let status = 0;
  let body = "";
  let connection = "";
  const response = {
    writeHead: (code: number, headers: { connection?: string }) => { status = code; connection = headers.connection ?? ""; },
    end: (text: string) => { body = text; },
  } as unknown as ServerResponse;
  await createOrderAccess(database).route(request, response);
  assert.equal(status, 400);
  assert.equal(connection, "close");
  assert.equal(body, JSON.stringify({ error: "invalid_request" }));
  assert.deepEqual(requested, [0, 1]);
  assert.equal(paused, true);
  assert.equal(database.statements.length, 0);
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
    assert.ok(database.statements.every(({ sql, values }) => !sql.includes("SELECT locked_until") && values.length > 0));
    assert.ok(attemptWrites.every(({ sql }) => sql.includes("RETURNING COALESCE") && sql.includes("ON CONFLICT")));
  } finally {
    await shutdown(server);
  }
});

test("five counted attempts activate a lock before lookup; expiry restarts the count", async () => {
  const database = new FakeDatabase();
  database.orders.set("ORD-42", { phone: "020 1234 5678", status: "Ready", customerName: "Private Name", address: "Private Address" });
  const digest = orderNumberDigest("ORD-42");
  const { server, url } = await start(database);
  try {
    for (let index = 0; index < 4; index += 1) {
      const response = await lookup(url, " ORD-42 ", "incorrect");
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: "order_not_found" });
    }
    assert.equal(database.attempts.get(digest)?.count, 4);
    const statementsBeforeLock = database.statements.length;
    const fifth = await lookup(url, " ORD-42 ", "incorrect");
    assert.equal(fifth.status, 429);
    assert.deepEqual(await fifth.json(), { error: "lookup_unavailable" });
    assert.equal(database.attempts.get(digest)?.count, 5);
    assert.equal(database.attempts.get(digest)?.lock, database.clock + 15 * 60_000);
    assert.equal(database.statements.length, statementsBeforeLock + 2, "locked request may clean and count but must not query order data");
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

const env = process.env;
const live = ["HOST", "DATABASE", "USER", "PASSWORD", "CA"].every((suffix) => {
  const value = env[`ACP_TEST_PG${suffix}`];
  return value !== undefined && value !== "";
});
const pgEnv = (suffix: string): string => env[`ACP_TEST_PG${suffix}`] as string;

function connect(database: string): PgClient {
  return new pg.Client({
    host: pgEnv("HOST"),
    port: Number(env["ACP_TEST_PGPORT"] ?? "5432"),
    database,
    user: pgEnv("USER"),
    password: pgEnv("PASSWORD"),
    ssl: { ca: readFileSync(pgEnv("CA"), "utf8"), rejectUnauthorized: true },
  });
}

test("PostgreSQL 16 integration: locked attempts never reach the lookup under concurrency", { skip: !live }, async () => {
  const Pool = pg.Pool;
  const admin = connect(pgEnv("DATABASE"));
  const scratchName = `acp_order_${randomBytes(6).toString("hex")}`;
  let pool: PgPool | undefined;
  let server: Awaited<ReturnType<typeof start>>["server"] | undefined;
  try {
    await admin.connect();
    const version = await admin.query("SHOW server_version_num");
    const versionNumber = Number(version.rows[0]?.["server_version_num"]);
    assert.ok(versionNumber >= 160000 && versionNumber < 170000, "integration database must be PostgreSQL 16");
    await admin.query(`CREATE DATABASE ${scratchName}`);
    const scratch = connect(scratchName);
    await scratch.connect();
    try {
      await scratch.query("CREATE TABLE order_lookup_attempts (order_key_hash text PRIMARY KEY, failure_count integer NOT NULL, last_failed_at timestamptz NOT NULL, locked_until timestamptz, updated_at timestamptz NOT NULL)");
      await scratch.query("CREATE TABLE orders (order_number text PRIMARY KEY, customer_phone text NOT NULL, status text NOT NULL)");
      await scratch.query("INSERT INTO orders VALUES ('PG-ORDER-1', '555-0100', 'Ready')");
    } finally {
      await scratch.end();
    }
    pool = new Pool({
      host: pgEnv("HOST"), port: Number(env["ACP_TEST_PGPORT"] ?? "5432"), database: scratchName,
      user: pgEnv("USER"), password: pgEnv("PASSWORD"),
      ssl: { ca: readFileSync(pgEnv("CA"), "utf8"), rejectUnauthorized: true }, max: 60,
    });
    let orderLookups = 0;
    const database: OrderAccessDatabase = {
      queryRows: async (sql, values = []) => {
        if (sql.startsWith("SELECT status FROM orders")) orderLookups += 1;
        return (await pool?.query(sql, [...values]))?.rows as unknown[];
      },
    };
    const started = await start(database);
    server = started.server;
    const digest = orderNumberDigest("PG-ORDER-1");
    for (let i = 0; i < 4; i += 1) assert.equal((await lookup(started.url, "PG-ORDER-1", "wrong")).status, 404);
    const fifth = await lookup(started.url, "PG-ORDER-1", "wrong");
    assert.equal(fifth.status, 429);
    const attempt = await pool.query("SELECT failure_count, locked_until FROM order_lookup_attempts WHERE order_key_hash = $1", [digest]);
    assert.equal(Number(attempt.rows[0]?.["failure_count"]), 5);
    assert.ok(new Date(attempt.rows[0]?.["locked_until"] as string).getTime() > Date.now());
    assert.equal(orderLookups, 4, "the fifth attempt must not run the order lookup");

    await pool.query("UPDATE order_lookup_attempts SET last_failed_at = now() - interval '16 minutes', locked_until = now() - interval '1 minute', updated_at = now() WHERE order_key_hash = $1", [digest]);
    assert.equal((await lookup(started.url, "PG-ORDER-1", "wrong")).status, 404);
    const restarted = await pool.query("SELECT failure_count, locked_until FROM order_lookup_attempts WHERE order_key_hash = $1", [digest]);
    assert.equal(Number(restarted.rows[0]?.["failure_count"]), 1);
    assert.equal(restarted.rows[0]?.["locked_until"], null);

    await pool.query("DELETE FROM order_lookup_attempts WHERE order_key_hash = $1", [digest]);
    orderLookups = 0;
    const concurrentResponses = await Promise.all(Array.from({ length: 60 }, () => lookup(started.url, "PG-ORDER-1", "wrong")));
    assert.ok(concurrentResponses.every((response) => response.status === 404 || response.status === 429));
    assert.ok(orderLookups <= 5, `only five or fewer attempts may reach lookup (got ${orderLookups})`);
    const concurrent = await pool.query("SELECT failure_count, locked_until FROM order_lookup_attempts WHERE order_key_hash = $1", [digest]);
    assert.equal(Number(concurrent.rows[0]?.["failure_count"]), 60);
    assert.ok(concurrent.rows[0]?.["locked_until"] instanceof Date);
  } finally {
    if (server !== undefined) await shutdown(server);
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${scratchName} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  }
});
