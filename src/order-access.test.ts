import test from "node:test";
import assert from "node:assert/strict";
import { Script, runInNewContext } from "node:vm";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import type { Client as PgClient } from "pg";
import { Database } from "./database.ts";
import type { DatabaseSettings, SecretFetcher } from "./database.ts";
import { createApp, shutdown } from "./http.ts";
import { DEFAULT_MIGRATIONS_DIR, migrate } from "./migration.ts";
import { createOrderAccessRoutes, RECORD_ATTEMPT_SQL, RECORD_GLOBAL_ATTEMPT_SQL, CLEANUP_ATTEMPTS_SQL } from "./order-access.ts";
import type { OrderAccessDatabase } from "./order-access.ts";

const ORDER = "TEST-ORDER-123";
const PHONE = "+44 7700 900123";
const GLOBAL_KEY = createHash("sha256").update("order-lookup-global-rate-limit-v1").digest("hex");
const orderKey = (order: string): string => createHash("sha256").update(order).digest("hex");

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

function get(port: number, path: string): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

function scriptedDatabase() {
  const calls: { text: string; values: readonly unknown[] }[] = [];
  const state = new Map<string, { count: number; locked: boolean }>();
  let globalCount = 0;
  const db: OrderAccessDatabase = {
    queryRows: async (text, values = []) => {
      calls.push({ text, values });
      if (text.includes("INSERT INTO order_lookup_attempts")) {
        const key = String(values[0]);
        if (text === RECORD_GLOBAL_ATTEMPT_SQL) {
          const allowed = globalCount < 300;
          if (allowed) globalCount += 1;
          return [{ allowed, new_window: globalCount === 1 }];
        }
        const entry = state.get(key) ?? { count: 0, locked: false };
        if (!entry.locked) entry.count += 1;
        if (entry.count >= 5) entry.locked = true;
        state.set(key, entry);
        return [{ locked: entry.locked }];
      }
      if (text.startsWith("SELECT status, fulfilment_method FROM orders")) {
        return values[0] === ORDER && values[1] === PHONE ? [{ status: "Ready", fulfilment_method: "collection" }] : [];
      }
      return [];
    },
  };
  return { db, calls, state, globalCount: () => globalCount };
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
    assert.deepEqual(JSON.parse(response.body), { status: "Ready", fulfilmentMethod: "collection" });
  });
  assert.deepEqual(calls[0]?.values, [GLOBAL_KEY]);
  assert.deepEqual(calls[1]?.values, [orderKey(ORDER)]);
  assert.equal(calls.some((call) => call.text.includes("customer_phone") && call.values.includes(PHONE)), true);
  assert.equal(calls.at(-1)?.text, "DELETE FROM order_lookup_attempts WHERE order_key = $1");
});

test("invalid content types, malformed JSON, extra keys and invalid fields are rejected before querying", async () => {
  const cases: [string, Record<string, string>][] = [
    [validBody, { "content-type": "text/plain" }], ["{", { "content-type": "application/json" }],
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

test("unknown orders and wrong telephone numbers have identical generic not-found responses", async () => {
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
  assert.equal(calls.filter((call) => call.text.startsWith("SELECT status, fulfilment_method FROM orders")).length, 4);
  assert.equal(calls.filter((call) => call.text.includes("INSERT INTO order_lookup_attempts")).length, 12);
});

test("300 distinct lookups are admitted and request 301 is refused without an order row", async () => {
  const { db, calls, globalCount } = scriptedDatabase();
  await withHarness(db, async (port) => {
    for (let i = 0; i < 301; i += 1) {
      const response = await post(port, JSON.stringify({ orderNumber: `UNIQUE-${i}`, telephoneNumber: "wrong" }));
      assert.equal(response.status, i < 300 ? 404 : 429);
      if (i === 300) assert.equal(response.body, JSON.stringify({ error: "rate_limited" }));
    }
  });
  assert.equal(globalCount(), 300);
  assert.equal(calls.filter((call) => call.text === RECORD_GLOBAL_ATTEMPT_SQL).length, 301);
  assert.equal(calls.filter((call) => call.text === RECORD_ATTEMPT_SQL).length, 300);
  assert.equal(calls.filter((call) => call.text === CLEANUP_ATTEMPTS_SQL).length, 1);
});

test("attempt SQL measures fixed windows from their start and protects the global window", () => {
  assert.match(RECORD_ATTEMPT_SQL, /window_started_at <= now\(\) - interval '15 minutes'/);
  assert.doesNotMatch(RECORD_ATTEMPT_SQL, /last_attempt_at <= now\(\) - interval '15 minutes'/);
  assert.match(RECORD_GLOBAL_ATTEMPT_SQL, /attempt_count < 300/);
  assert.match(RECORD_GLOBAL_ATTEMPT_SQL, /locked_until IS NULL AS allowed/);
  assert.match(CLEANUP_ATTEMPTS_SQL, /order_key <> \$1/);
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

test("throttle SQL uses privacy-safe digest parameters and emits no identifiers to logs", async () => {
  const { db, calls } = scriptedDatabase();
  const originalError = console.error;
  const logs: unknown[][] = [];
  console.error = (...args: unknown[]) => { logs.push(args); };
  try { await withHarness(db, async (port) => { await post(port, validBody); }); }
  finally { console.error = originalError; }
  assert.equal(calls[0]?.text.includes(orderKey(ORDER)), false);
  assert.deepEqual(calls[0]?.values, [GLOBAL_KEY]);
  assert.deepEqual(calls[1]?.values, [orderKey(ORDER)]);
  assert.equal(JSON.stringify(logs).includes(ORDER), false);
  assert.equal(JSON.stringify(logs).includes(PHONE), false);
});

const env = process.env;
const live = ["HOST", "DATABASE", "USER", "PASSWORD", "CA"].every((suffix) => Boolean(env[`ACP_TEST_PG${suffix}`]));
const baseSettings: DatabaseSettings = { host: "localhost", port: 5432, name: "unused", ca: "", secretArn: "unused", region: "eu-west-2" };
function pgSettings(ca: string, name: string): DatabaseSettings {
  return { ...baseSettings, host: env["ACP_TEST_PGHOST"] as string, port: Number(env["ACP_TEST_PGPORT"] ?? "5432"), name, ca };
}
const pgSecret: SecretFetcher = async () => JSON.stringify({ username: env["ACP_TEST_PGUSER"], password: env["ACP_TEST_PGPASSWORD"] });
function scratchOrder(): string { return `LIMIT-${Date.now()}-${Math.random().toString(16).slice(2)}`; }

async function connect(database: string): Promise<PgClient> {
  const client = new pg.Client({
    host: env["ACP_TEST_PGHOST"], port: Number(env["ACP_TEST_PGPORT"] ?? "5432"), database,
    user: env["ACP_TEST_PGUSER"], password: env["ACP_TEST_PGPASSWORD"],
    ssl: { ca: readFileSync(env["ACP_TEST_PGCA"] as string, "utf8"), rejectUnauthorized: true },
  });
  client.on("error", () => {});
  await client.connect();
  return client;
}

async function withScratch(run: (database: Database) => Promise<void>): Promise<void> {
  const name = `acp_order_${randomBytes(6).toString("hex")}`;
  const admin = await connect(env["ACP_TEST_PGDATABASE"] as string);
  const opened: Database[] = [];
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const migrationEnv: NodeJS.ProcessEnv = {
      DB_HOST: env["ACP_TEST_PGHOST"], DB_PORT: env["ACP_TEST_PGPORT"] ?? "5432", DB_NAME: name,
      MIGRATION_DB_SECRET_ARN: "arn:aws:secretsmanager:eu-west-2:123456789012:secret:order-test-AbCdEf",
      DB_CA_FILE: env["ACP_TEST_PGCA"], APP_REGION: "eu-west-2",
    };
    await migrate({ env: migrationEnv, fetchSecret: pgSecret, migrationsDir: DEFAULT_MIGRATIONS_DIR });
    const database = new Database(pgSettings(readFileSync(env["ACP_TEST_PGCA"] as string, "utf8"), name), { fetchSecret: pgSecret });
    opened.push(database);
    await run(database);
  } finally {
    for (const database of opened) await database.close().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  }
}

async function insertOrder(database: Database, orderNumber: string): Promise<void> {
  await database.queryRows("INSERT INTO orders (order_number, status, customer_name, customer_phone, fulfilment_method, total_pence) VALUES ($1, 'Ready', 'Lookup test', $2, 'collection', 100)", [orderNumber, PHONE]);
}

test("integration: 60 parallel incorrect guesses allow at most five per-order lookups and preserve lock expiry", { skip: !live }, async () => {
  await withScratch(async (database) => {
    const orderNumber = scratchOrder();
    await insertOrder(database, orderNumber);
    let lookups = 0;
    const wrapped: OrderAccessDatabase = { queryRows: async (text, values) => {
      if (text.startsWith("SELECT status, fulfilment_method FROM orders")) lookups += 1;
      return database.queryRows(text, values);
    } };
    await withHarness(wrapped, async (port) => {
      const body = JSON.stringify({ orderNumber, telephoneNumber: "wrong telephone" });
      const responses = await Promise.all(Array.from({ length: 60 }, () => post(port, body)));
      assert.equal(responses.every((response) => response.status === 404 || response.status === 429), true);
      assert.ok(lookups <= 5);
      assert.ok(responses.filter((response) => response.status === 429).length >= 55);
      const key = orderKey(orderNumber);
      const [first] = await database.queryRows("SELECT locked_until FROM order_lookup_attempts WHERE order_key = $1", [key]);
      assert.ok(first && typeof first === "object" && (first as Record<string, unknown>)["locked_until"] instanceof Date);
      const lockedUntil = (first as Record<string, unknown>)["locked_until"] as Date;
      const before = lookups;
      assert.equal((await post(port, body)).status, 429);
      assert.equal(lookups, before);
      const [after] = await database.queryRows("SELECT locked_until FROM order_lookup_attempts WHERE order_key = $1", [key]);
      assert.equal(((after as Record<string, unknown>)["locked_until"] as Date).getTime(), lockedUntil.getTime());
    });
  });
});

test("integration: distinct order numbers hit the global ceiling without exceeding 301 rows", { skip: !live }, async () => {
  await withScratch(async (database) => {
    await withHarness(database, async (port) => {
      for (let index = 0; index < 301; index += 1) {
        const response = await post(port, JSON.stringify({ orderNumber: `GLOBAL-${index}-${scratchOrder()}`, telephoneNumber: "wrong" }));
        assert.equal(response.status, index < 300 ? 404 : 429);
        if (index === 300) assert.equal(response.body, JSON.stringify({ error: "rate_limited" }));
      }
    });
    const [counts] = await database.queryRows(
      "SELECT count(*)::int AS total, count(*) FILTER (WHERE order_key <> $1)::int AS per_order FROM order_lookup_attempts",
      [GLOBAL_KEY],
    );
    assert.ok(counts && typeof counts === "object");
    assert.equal((counts as Record<string, unknown>)["total"], 301);
    assert.equal((counts as Record<string, unknown>)["per_order"], 300);
    const [global] = await database.queryRows("SELECT attempt_count FROM order_lookup_attempts WHERE order_key = $1", [GLOBAL_KEY]);
    assert.ok(global && typeof global === "object");
    assert.equal((global as Record<string, unknown>)["attempt_count"], 300);
  });
});

test("integration: a matching customer pair returns status only and clears the attempt row", { skip: !live }, async () => {
  await withScratch(async (database) => {
    const orderNumber = scratchOrder();
    await insertOrder(database, orderNumber);
    const key = orderKey(orderNumber);
    await database.queryRows("INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at) VALUES ($1, 1, now(), now())", [key]);
    await withHarness(database, async (port) => {
      const result = await post(port, JSON.stringify({ orderNumber, telephoneNumber: PHONE }));
      assert.equal(result.status, 200);
      assert.deepEqual(JSON.parse(result.body), { status: "Ready", fulfilmentMethod: "collection" });
    });
    assert.deepEqual(await database.queryRows("SELECT order_key FROM order_lookup_attempts WHERE order_key = $1", [key]), []);
  });
});

test("order status page returns the shared styled form without querying or exposing stored order data", async () => {
  let queries = 0;
  const db: OrderAccessDatabase = { queryRows: async () => { queries += 1; return [{ order_number: "PRIVATE", status: "Completed" }]; } };
  await withHarness(db, async (port) => {
    const response = await get(port, "/order-status?orderNumber=PRIVATE");
    assert.equal(response.status, 200);
    assert.match(response.body, /name="orderNumber"/);
    assert.match(response.body, /name="telephoneNumber"/);
    assert.match(response.body, /href="\/order-status" aria-current="page">Order status/);
    assert.match(response.body, /href="\/api\/orders\/status|fetch\('\/api\/orders\/status'/);
    assert.doesNotMatch(response.body, /PRIVATE/);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["referrer-policy"], "no-referrer");
    assert.equal(queries, 0);
    const source = [...response.body.matchAll(/<script>([\s\S]*?)<\/script>/g)][0]?.[1];
    assert.ok(source);
    new Script(source);
  });
});

test("order status client shows Ready fulfilment and gives every failure the same generic message", async () => {
  const started = await harness({ queryRows: async () => [] });
  try {
    const page = await get(started.port, "/order-status");
    const source = [...page.body.matchAll(/<script>([\s\S]*?)<\/script>/g)][0]?.[1];
    assert.ok(source);
    async function execute(fetchMock: (url: string, init: any) => Promise<any>): Promise<{ message: string; sent: any }> {
      let submit: ((event: any) => Promise<void>) | undefined;
      const message = { textContent: "" };
      const form: any = {
        elements: { orderNumber: { value: "entered-order" }, telephoneNumber: { value: "entered-phone" } },
        addEventListener(_type: string, handler: (event: any) => Promise<void>) { submit = handler; },
      };
      runInNewContext(source as string, { document: { getElementById(id: string) { return id === "statusForm" ? form : message; } }, fetch: fetchMock, JSON, Error });
      assert.ok(submit);
      let prevented = false;
      await submit({ preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      return { message: message.textContent, sent: undefined };
    }
    for (const [method, expected] of [["collection", "Ready for collection"], ["delivery", "Ready for delivery"]]) {
      let sent: any;
      const result = await execute(async (url, init) => {
        sent = { url, init };
        return { ok: true, json: async () => ({ status: "Ready", fulfilmentMethod: method }) };
      });
      assert.equal(result.message, expected);
      assert.equal(sent.url, "/api/orders/status");
      assert.deepEqual(JSON.parse(sent.init.body), { orderNumber: "entered-order", telephoneNumber: "entered-phone" });
    }
    const failures: ((url: string, init: any) => Promise<any>)[] = [
      async () => ({ ok: false, json: async () => ({ error: "not_found" }) }),
      async () => ({ ok: false, json: async () => ({ error: "invalid_request" }) }),
      async () => ({ ok: false, json: async () => ({ error: "rate_limited" }) }),
      async () => { throw new Error("network"); },
    ];
    const messages: string[] = [];
    for (const failure of failures) messages.push((await execute(failure)).message);
    assert.deepEqual(messages, Array(messages.length).fill("We could not find an order with those details."));
    assert.equal(messages.length, 4);
  } finally {
    await shutdown(started.server);
  }
});

test("matching lookup selects only status and fulfilment method", async () => {
  const { db, calls } = scriptedDatabase();
  await withHarness(db, async (port) => { assert.equal((await post(port, validBody)).status, 200); });
  const lookup = calls.find((call) => call.text.includes("FROM orders"));
  assert.equal(lookup?.text, "SELECT status, fulfilment_method FROM orders WHERE order_number = $1 AND btrim(customer_phone) = $2");
});

test("empty order status fields show the generic message without calling the endpoint", async () => {
  const started = await harness({ queryRows: async () => [] });
  try {
    const page = await get(started.port, "/order-status");
    const source = [...page.body.matchAll(/<script>([\s\S]*?)<\/script>/g)][0]?.[1];
    assert.ok(source);
    assert.match(page.body, /<form id="statusForm" novalidate>/);
    async function submitEmpty(orderNumber: string, telephoneNumber: string): Promise<{ message: string; calls: number }> {
      let handler: ((event: any) => Promise<void>) | undefined;
      let calls = 0;
      const message = { textContent: "" };
      const form: any = {
        elements: { orderNumber: { value: orderNumber }, telephoneNumber: { value: telephoneNumber } },
        addEventListener(_type: string, callback: (event: any) => Promise<void>) { handler = callback; },
      };
      runInNewContext(source as string, {
        document: { getElementById(id: string) { return id === "statusForm" ? form : message; } },
        fetch: async () => { calls += 1; return { ok: true, json: async () => ({ status: "Completed" }) }; },
        JSON, Error,
      });
      assert.ok(handler);
      await handler({ preventDefault() {} });
      return { message: message.textContent, calls };
    }
    for (const [orderNumber, telephoneNumber] of [["", "phone"], ["order", ""], [" ", "phone"], ["order", " \t"]]) {
      assert.deepEqual(await submitEmpty(orderNumber, telephoneNumber), {
        message: "We could not find an order with those details.", calls: 0,
      });
    }
  } finally {
    await shutdown(started.server);
  }
});
