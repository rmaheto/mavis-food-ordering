import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { Database } from "./database.ts";
import type { DatabaseSettings, SecretFetcher } from "./database.ts";
import { createApp, shutdown } from "./http.ts";
import { createOrderAccessRoutes } from "./order-access.ts";
import type { OrderAccessDatabase } from "./order-access.ts";

const ORDER = "TEST-ORDER-123";
const PHONE = "+44 7700 900123";

function harness(database: OrderAccessDatabase) {
  const server = createApp(createOrderAccessRoutes(database));
  return new Promise<{ server: ReturnType<typeof createApp>; port: number }>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

function post(port: number, body: string, headers: Record<string, string> = { "content-type": "application/json" }): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/api/orders/status", method: "POST", headers: { ...headers, "content-length": Buffer.byteLength(body) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function scriptedDatabase() {
  const calls: { text: string; values: readonly unknown[] }[] = [];
  const state = new Map<string, { count: number; locked: boolean }>();
  const db: OrderAccessDatabase = {
    queryRows: async (text, values = []) => {
      calls.push({ text, values });
      if (text.includes("INSERT INTO order_lookup_attempts")) {
        const key = String(values[0]);
        const entry = state.get(key) ?? { count: 0, locked: false };
        if (!entry.locked) entry.count += 1;
        if (entry.count >= 5) entry.locked = true;
        state.set(key, entry);
        return [{ locked: entry.locked }];
      }
      if (text.startsWith("SELECT status FROM orders")) {
        return values[0] === ORDER && values[1] === PHONE ? [{ status: "Ready" }] : [];
      }
      return [];
    },
  };
  return { db, calls, state };
}

async function withHarness<T>(database: OrderAccessDatabase, action: (port: number) => Promise<T>): Promise<T> {
  const { server, port } = await harness(database);
  try { return await action(port); } finally { await shutdown(server); }
}

const validBody = JSON.stringify({ orderNumber: ORDER, telephoneNumber: PHONE });

test("status responses reveal only status and success deletes the hashed key", async () => {
  const { db, calls } = scriptedDatabase();
  await withHarness(db, async (port) => {
    const response = await post(port, validBody);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { status: "Ready" });
  });
  assert.match(String(calls[0]?.values[0]), /^[0-9a-f]{64}$/);
  assert.equal(calls.some((call) => call.text.includes("customer_phone") && call.values.includes(PHONE)), true);
  assert.equal(calls.at(-1)?.text, "DELETE FROM order_lookup_attempts WHERE order_key = $1");
});

test("invalid content types, malformed JSON, extra keys and invalid fields are rejected before querying", async () => {
  const cases: [string, Record<string, string>][] = [
    [validBody, { "content-type": "text/plain" }],
    ["{", { "content-type": "application/json" }],
    [JSON.stringify({ orderNumber: ORDER, telephoneNumber: PHONE, extra: true }), { "content-type": "application/json" }],
    [JSON.stringify({ orderNumber: " ", telephoneNumber: PHONE }), { "content-type": "application/json" }],
    [JSON.stringify({ orderNumber: ORDER, telephoneNumber: 123 }), { "content-type": "application/json" }],
    [JSON.stringify([ORDER, PHONE]), { "content-type": "application/json" }],
  ];
  const { db, calls } = scriptedDatabase();
  await withHarness(db, async (port) => {
    for (const [body, headers] of cases) assert.equal((await post(port, body, headers)).status, 400);
  });
  assert.equal(calls.length, 0);
});

test("unknown orders and wrong telephone numbers have the identical generic not-found response", async () => {
  const { db } = scriptedDatabase();
  await withHarness(db, async (port) => {
    const wrongPhone = await post(port, JSON.stringify({ orderNumber: ORDER, telephoneNumber: "wrong" }));
    const absent = await post(port, JSON.stringify({ orderNumber: "UNKNOWN", telephoneNumber: "wrong" }));
    assert.equal(wrongPhone.status, 404);
    assert.equal(absent.status, 404);
    assert.equal(wrongPhone.body, absent.body);
  });
});

test("the fifth failed attempt is locked and later requests never reach the order query", async () => {
  const { db, calls } = scriptedDatabase();
  await withHarness(db, async (port) => {
    for (let i = 0; i < 6; i += 1) assert.equal((await post(port, JSON.stringify({ orderNumber: ORDER, telephoneNumber: "wrong" }))).status, i < 4 ? 404 : 429);
  });
  assert.equal(calls.filter((call) => call.text.startsWith("SELECT status FROM orders")).length, 4);
  assert.equal(calls.filter((call) => call.text.includes("INSERT INTO order_lookup_attempts")).length, 6);
});

test("oversized bodies receive a generic 400 and the server closes without waiting for the sender", async () => {
  let queries = 0;
  const db: OrderAccessDatabase = { queryRows: async () => { queries += 1; return []; } };
  await withHarness(db, async (port) => {
    const result = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/api/orders/status", method: "POST", headers: { "content-type": "application/json", "content-length": "100000" } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", (error) => { if (!req.destroyed) reject(error); });
      req.write(Buffer.alloc(9000, "x"));
      setTimeout(() => { if (!req.destroyed) req.destroy(new Error("server did not terminate oversized request")); }, 1500).unref();
    });
    assert.equal(result.status, 400);
    assert.equal(result.text, JSON.stringify({ error: "invalid_request" }));
  });
  assert.equal(queries, 0);
});

test("throttle SQL binds a SHA-256 key and does not log request identifiers", async () => {
  const { db, calls } = scriptedDatabase();
  const originalError = console.error;
  const logs: unknown[][] = [];
  console.error = (...args: unknown[]) => { logs.push(args); };
  try {
    await withHarness(db, async (port) => { await post(port, validBody); });
  } finally { console.error = originalError; }
  const key = createHash("sha256").update(ORDER).digest("hex");
  assert.equal(calls[0]?.text.includes(key), false);
  assert.deepEqual(calls[0]?.values, [key]);
  assert.equal(JSON.stringify(logs).includes(ORDER), false);
  assert.equal(JSON.stringify(logs).includes(PHONE), false);
});

const env = process.env;
const live = ["HOST", "DATABASE", "USER", "PASSWORD", "CA"].every((suffix) => Boolean(env[`ACP_TEST_PG${suffix}`]));
const baseSettings: DatabaseSettings = {
  host: "localhost", port: 5432, name: "unused", ca: "", secretArn: "unused", region: "eu-west-2",
};
function pgSettings(ca: string): DatabaseSettings {
  return { ...baseSettings, host: env["ACP_TEST_PGHOST"] as string, port: Number(env["ACP_TEST_PGPORT"] ?? "5432"), name: env["ACP_TEST_PGDATABASE"] as string, ca };
}
const pgSecret: SecretFetcher = async () => JSON.stringify({ username: env["ACP_TEST_PGUSER"], password: env["ACP_TEST_PGPASSWORD"] });
function scratchOrder(): string { return `LIMIT-${Date.now()}-${Math.random().toString(16).slice(2)}`; }

async function insertOrder(database: Database, orderNumber: string): Promise<void> {
  await database.queryRows(
    "INSERT INTO orders (order_number, status, customer_name, customer_phone, fulfilment_method, total_pence) VALUES ($1, 'Ready', 'Lookup test', $2, 'collection', 100)",
    [orderNumber, PHONE],
  );
}
async function removeOrder(database: Database, orderNumber: string): Promise<void> {
  const key = createHash("sha256").update(orderNumber).digest("hex");
  // Release any test lock after all lock assertions have completed so cleanup
  // removes only an expired state row and does not alter production lock behavior.
  await database.queryRows("UPDATE order_lookup_attempts SET locked_until = now() WHERE order_key = $1", [key]);
  await database.queryRows("DELETE FROM order_lookup_attempts WHERE order_key = $1", [key]);
}

test("integration: 60 parallel incorrect guesses allow at most five order lookups and a locked request preserves lock expiry", { skip: !live }, async () => {
  const ca = readFileSync(env["ACP_TEST_PGCA"] as string, "utf8");
  const database = new Database(pgSettings(ca), { fetchSecret: pgSecret });
  const orderNumber = scratchOrder();
  let lookups = 0;
  const wrapped: OrderAccessDatabase = {
    queryRows: async (text, values) => {
      if (text.startsWith("SELECT status FROM orders")) lookups += 1;
      return database.queryRows(text, values);
    },
  };
  try {
    await insertOrder(database, orderNumber);
    await withHarness(wrapped, async (port) => {
      const body = JSON.stringify({ orderNumber, telephoneNumber: "wrong telephone" });
      const responses = await Promise.all(Array.from({ length: 60 }, () => post(port, body)));
      assert.equal(responses.every((response) => response.status === 404 || response.status === 429), true);
      assert.ok(lookups <= 5);
      assert.ok(responses.filter((response) => response.status === 429).length >= 55);
      const key = createHash("sha256").update(orderNumber).digest("hex");
      const [first] = await database.queryRows("SELECT locked_until FROM order_lookup_attempts WHERE order_key = $1", [key]);
      assert.ok(first && typeof first === "object" && (first as Record<string, unknown>)["locked_until"] instanceof Date);
      const lockedUntil = (first as Record<string, unknown>)["locked_until"] as Date;
      const lookupsBeforeLockHit = lookups;
      const locked = await post(port, body);
      assert.equal(locked.status, 429);
      assert.equal(lookups, lookupsBeforeLockHit);
      const [after] = await database.queryRows("SELECT locked_until FROM order_lookup_attempts WHERE order_key = $1", [key]);
      assert.equal(((after as Record<string, unknown>)["locked_until"] as Date).getTime(), lockedUntil.getTime());
    });
  } finally {
    await removeOrder(database, orderNumber);
    await database.close();
  }
});

test("integration: a matching customer pair returns status only and clears the attempt row", { skip: !live }, async () => {
  const ca = readFileSync(env["ACP_TEST_PGCA"] as string, "utf8");
  const database = new Database(pgSettings(ca), { fetchSecret: pgSecret });
  const orderNumber = scratchOrder();
  try {
    await insertOrder(database, orderNumber);
    const key = createHash("sha256").update(orderNumber).digest("hex");
    await database.queryRows("INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at) VALUES ($1, 1, now(), now())", [key]);
    await withHarness(database, async (port) => {
      const result = await post(port, JSON.stringify({ orderNumber, telephoneNumber: PHONE }));
      assert.equal(result.status, 200);
      assert.deepEqual(JSON.parse(result.body), { status: "Ready" });
    });
    assert.deepEqual(await database.queryRows("SELECT order_key FROM order_lookup_attempts WHERE order_key = $1", [key]), []);
  } finally {
    await removeOrder(database, orderNumber);
    await database.close();
  }
});
