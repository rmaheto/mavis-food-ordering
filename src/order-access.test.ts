import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp, defaultRoutes, shutdown } from "./http.ts";
import { createOrderAccess } from "./order-access.ts";
import type { OrderLookupDatabase } from "./order-access.ts";

class FakeOrderDatabase implements OrderLookupDatabase {
  readonly rows = [{ order_number: "ORDER-7", status: "Ready", customer_name: "Private Customer", customer_phone: "07123456789", delivery_address_line: "Private Address" }];
  readonly queries: { sql: string; values?: readonly unknown[] }[] = [];
  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    this.queries.push({ sql, values });
    const match = this.rows.find((row) => row.order_number === values[0] && row.customer_phone === values[1]);
    return match === undefined ? [] : [match];
  }
}

async function start(database: OrderLookupDatabase) {
  const routes = defaultRoutes();
  for (const [key, handler] of createOrderAccess(database)) routes.set(key, handler);
  const server = createApp(routes);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

function lookup(base: string, orderNumber: unknown, telephone: unknown, extra: Record<string, unknown> = {}) {
  return fetch(`${base}/api/orders/status`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderNumber, telephone, ...extra }),
  });
}

test("matching order number and telephone returns the current status only", async () => {
  const db = new FakeOrderDatabase();
  const { server, base } = await start(db);
  try {
    const response = await lookup(base, "ORDER-7", "07123456789");
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.deepEqual(JSON.parse(text), { orderNumber: "ORDER-7", status: "Ready" });
    for (const privateValue of ["Private Customer", "07123456789", "Private Address"]) assert.ok(!text.includes(privateValue));
    assert.equal(db.queries.length, 1);
    assert.match(db.queries[0]?.sql ?? "", /order_number\s*=\s*\$1\s+AND\s+customer_phone\s*=\s*\$2/);
    assert.deepEqual(db.queries[0]?.values, ["ORDER-7", "07123456789"]);
  } finally { await shutdown(server); }
});

test("either mismatched lookup value returns the same generic response and no order details", async () => {
  const { server, base } = await start(new FakeOrderDatabase());
  try {
    const responses = await Promise.all([
      lookup(base, "UNKNOWN-ORDER", "07123456789"),
      lookup(base, "ORDER-7", "07000000000"),
    ]);
    const bodies = await Promise.all(responses.map(async (response) => ({ status: response.status, body: await response.text() })));
    assert.deepEqual(bodies, [
      { status: 404, body: '{"error":"not_found"}' },
      { status: 404, body: '{"error":"not_found"}' },
    ]);
    assert.ok(bodies.every(({ body }) => !body.includes("ORDER-7") && !body.includes("Ready")));
  } finally { await shutdown(server); }
});

test("missing, malformed, unexpected and out-of-bounds input is rejected before querying", async () => {
  const db = new FakeOrderDatabase();
  const { server, base } = await start(db);
  try {
    const responses = await Promise.all([
      fetch(`${base}/api/orders/status`, { method: "POST", headers: { "content-type": "application/json" } }),
      fetch(`${base}/api/orders/status`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" }),
      lookup(base, "ORDER-7", "07123456789", { customer_name: "Private Customer" }),
      lookup(base, " ", "07123456789"),
      lookup(base, "x".repeat(129), "07123456789"),
      lookup(base, "ORDER-7", "x".repeat(65)),
      fetch(`${base}/api/orders/status`, { method: "POST", headers: { "content-type": "text/plain" }, body: '{"orderNumber":"ORDER-7","telephone":"07123456789"}' }),
    ]);
    for (const response of responses) {
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "invalid_request" });
    }
    assert.equal(db.queries.length, 0);
  } finally { await shutdown(server); }
});

test("oversized bodies are rejected and no database query is made", async () => {
  const db = new FakeOrderDatabase();
  const { server, base } = await start(db);
  try {
    const response = await fetch(`${base}/api/orders/status`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderNumber: "ORDER-7", telephone: "07123456789", filler: "x".repeat(4096) }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_request" });
    assert.equal(db.queries.length, 0);
  } finally { await shutdown(server); }
});
