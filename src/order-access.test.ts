import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Script } from "node:vm";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, shutdown } from "./http.ts";
import { createOrderAccessRoutes, RECORD_ATTEMPT_SQL, RECORD_GLOBAL_ATTEMPT_SQL, CLEANUP_ATTEMPTS_SQL } from "./order-access.ts";
import type { OrderAccessDatabase } from "./order-access.ts";

const ORDER = "TEST-ORDER-123";
const PHONE = "+44 7700 900123";
const GLOBAL_KEY = createHash("sha256").update("order-lookup-global-rate-limit-v1").digest("hex");
const orderKey = (order: string): string => createHash("sha256").update(order).digest("hex");
const GENERIC_FAILURE = JSON.stringify({ error: "not_found" });

function harness(database: OrderAccessDatabase) {
  const server = createApp(createOrderAccessRoutes(database));
  return new Promise<{ server: ReturnType<typeof createApp>; port: number }>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

function request(port: number, path: string, method = "GET", body = ""): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers: body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {} }, (res) => {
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
  let globalCount = 0;
  const counts = new Map<string, number>();
  const db: OrderAccessDatabase = {
    queryRows: async (text, values = []) => {
      calls.push({ text, values });
      if (text === RECORD_GLOBAL_ATTEMPT_SQL) {
        globalCount++;
        return [{ allowed: globalCount <= 300, new_window: globalCount === 1 }];
      }
      if (text === RECORD_ATTEMPT_SQL) {
        const key = String(values[0]);
        const attempts = (counts.get(key) ?? 0) + 1;
        counts.set(key, attempts);
        return [{ locked: attempts >= 5 }];
      }
      if (text.startsWith("SELECT status, fulfilment_method FROM orders")) {
        return values[0] === ORDER && values[1] === PHONE
          ? [{ status: "Ready", fulfilment_method: "collection" }]
          : [];
      }
      return [];
    },
  };
  return { db, calls, globalCount: () => globalCount };
}

async function withHarness<T>(database: OrderAccessDatabase, action: (port: number) => Promise<T>): Promise<T> {
  const { server, port } = await harness(database);
  try { return await action(port); } finally { await shutdown(server); }
}

const bodyFor = (orderNumber: string, telephoneNumber: string): string => JSON.stringify({ orderNumber, telephoneNumber });

test("public order status page renders both fields, shared navigation, safe headers and valid script", async () => {
  const { db } = scriptedDatabase();
  await withHarness(db, async (port) => {
    const page = await request(port, "/order-status");
    assert.equal(page.status, 200);
    assert.equal(page.headers["cache-control"], "no-store");
    assert.equal(page.headers["x-content-type-options"], "nosniff");
    assert.equal(page.headers["referrer-policy"], "no-referrer");
    assert.match(page.body, /name="orderNumber"/);
    assert.match(page.body, /name="telephoneNumber"/);
    assert.match(page.body, /href="\/order-status" aria-current="page">Order status/);
    assert.match(page.body, /fetch\('\/api\/orders\/status'/);
    assert.match(page.body, /message\.textContent = "We couldn't find an order matching those details/);
    const script = page.body.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    new Script(script);
  });
});

test("matching status responses are minimal and Ready includes only its fulfilment method", async () => {
  const statuses = ["Pending Acceptance", "Confirmed", "Preparing", "Ready", "Completed", "Declined"];
  for (const status of statuses) {
    const db: OrderAccessDatabase = {
      queryRows: async (text) => text === RECORD_GLOBAL_ATTEMPT_SQL
        ? [{ allowed: true, new_window: false }]
        : text === RECORD_ATTEMPT_SQL ? [{ locked: false }]
          : text.startsWith("SELECT status, fulfilment_method FROM orders")
            ? [{ status, fulfilment_method: "collection", customer_name: "Must not leak" }]
            : [],
    };
    await withHarness(db, async (port) => {
      const response = await request(port, "/api/orders/status", "POST", bodyFor(ORDER, PHONE));
      assert.equal(response.status, 200);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.deepEqual(JSON.parse(response.body), status === "Ready"
        ? { status, fulfilmentMethod: "collection" }
        : { status });
      assert.equal(response.body.includes("Must not leak"), false);
    });
  }
});

test("Ready detail distinguishes collection and delivery", async () => {
  for (const method of ["collection", "delivery"]) {
    const db: OrderAccessDatabase = { queryRows: async text => text === RECORD_GLOBAL_ATTEMPT_SQL
      ? [{ allowed: true, new_window: false }]
      : text === RECORD_ATTEMPT_SQL ? [{ locked: false }]
        : text.startsWith("SELECT status, fulfilment_method FROM orders") ? [{ status: "Ready", fulfilment_method: method }] : [] };
    await withHarness(db, async port => {
      const result = await request(port, "/api/orders/status", "POST", bodyFor(ORDER, PHONE));
      assert.deepEqual(JSON.parse(result.body), { status: "Ready", fulfilmentMethod: method });
    });
  }
});

test("unknown orders and telephone mismatches return identical generic failures", async () => {
  const { db } = scriptedDatabase();
  await withHarness(db, async port => {
    const mismatch = await request(port, "/api/orders/status", "POST", bodyFor(ORDER, "wrong"));
    const absent = await request(port, "/api/orders/status", "POST", bodyFor("UNKNOWN", "wrong"));
    assert.equal(mismatch.status, 404);
    assert.equal(absent.status, 404);
    assert.equal(mismatch.body, GENERIC_FAILURE);
    assert.equal(absent.body, mismatch.body);
    assert.equal(mismatch.body.includes(ORDER), false);
    assert.equal(mismatch.body.includes("wrong"), false);
  });
});

test("malformed input is rejected before database access", async () => {
  const { db, calls } = scriptedDatabase();
  await withHarness(db, async port => {
    for (const body of ["{", JSON.stringify({ orderNumber: " ", telephoneNumber: PHONE }), JSON.stringify({ orderNumber: ORDER, telephoneNumber: 9 }), JSON.stringify({ orderNumber: ORDER, telephoneNumber: PHONE, extra: true }), "[]"]) {
      assert.equal((await request(port, "/api/orders/status", "POST", body)).status, 400);
    }
  });
  assert.equal(calls.length, 0);
});

test("lookup remains rate limited and uses hashed keys only", async () => {
  const { db, calls, globalCount } = scriptedDatabase();
  await withHarness(db, async port => {
    const response = await request(port, "/api/orders/status", "POST", bodyFor(ORDER, "wrong"));
    assert.equal(response.status, 404);
    assert.deepEqual(calls[0]?.values, [GLOBAL_KEY]);
    assert.deepEqual(calls[1]?.values, [orderKey(ORDER)]);
    assert.equal(calls.some(call => call.values.includes(PHONE)), false);
  });
  assert.equal(globalCount(), 1);
  assert.match(RECORD_ATTEMPT_SQL, /window_started_at <= now\(\) - interval '15 minutes'/);
  assert.match(RECORD_GLOBAL_ATTEMPT_SQL, /attempt_count < 300/);
  assert.match(CLEANUP_ATTEMPTS_SQL, /order_key <> \$1/);
});

test("rate limited attempts do not perform order lookups", async () => {
  const db: OrderAccessDatabase = { queryRows: async text => text === RECORD_GLOBAL_ATTEMPT_SQL
    ? [{ allowed: false, new_window: false }] : [] };
  await withHarness(db, async port => {
    const response = await request(port, "/api/orders/status", "POST", bodyFor(ORDER, PHONE));
    assert.equal(response.status, 429);
    assert.deepEqual(JSON.parse(response.body), { error: "rate_limited" });
  });
});
