import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp, shutdown } from "./http.ts";
import type { CheckoutConnection, CheckoutDatabase } from "./checkout.ts";
import { createCheckoutRoutes } from "./checkout.ts";

type Call = { sql: string; values: readonly unknown[] };
class FakeCheckoutDatabase implements CheckoutDatabase {
  enabled: boolean | undefined = true;
  failStatus = false;
  calls: Call[] = [];
  async transaction<T>(callback: (connection: CheckoutConnection) => Promise<T> | T): Promise<T> {
    return callback({ query: async (sql, values = []) => {
      this.calls.push({ sql, values });
      if (sql.includes("ordering_status")) {
        if (this.failStatus) throw new Error("status unavailable");
        return this.enabled === undefined ? [] : [{ ordering_enabled: this.enabled }];
      }
      if (sql.startsWith("SELECT ordering_enabled FROM settings")) return [{ ordering_enabled: this.enabled === true }];
      if (sql.startsWith("SELECT id, name, price_pence")) return [{ id: 1, name: "Soup", price_pence: 325, is_available: true }];
      if (sql.startsWith("INSERT INTO orders")) return [{ id: 12 }];
      return [];
    } });
  }
}
async function start(database: CheckoutDatabase) {
  const server = createApp(createCheckoutRoutes(database));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const fields = { name: "Customer", telephone: "0123456789", email: "", fulfilment: "collection", addressLine: "", townCity: "", postcode: "", instructions: "", cart: JSON.stringify([{ id: "1", quantity: 1 }]) };
async function submit(base: string) { return fetch(`${base}/checkout`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields), redirect: "manual" }); }

test("checkout form is available when ordering is on and unavailable while ordering is off", async () => {
  const db = new FakeCheckoutDatabase(), { server, base } = await start(db);
  try {
    let response = await fetch(`${base}/checkout`), page = await response.text();
    assert.equal(response.status, 200);
    assert.match(page, /name="name"/);
    assert.match(page, /Submit order/);
    db.enabled = false;
    response = await fetch(`${base}/checkout`); page = await response.text();
    assert.equal(response.status, 200);
    assert.match(page, /Checkout unavailable/);
    assert.match(page, /New orders are currently unavailable/);
    assert.doesNotMatch(page, /<form|Submit order/);
  } finally { await shutdown(server); }
});

test("checkout fails closed when ordering status is missing or unreadable", async () => {
  const db = new FakeCheckoutDatabase(), { server, base } = await start(db);
  try {
    db.enabled = undefined;
    let page = await (await fetch(`${base}/checkout`)).text();
    assert.match(page, /Checkout unavailable/);
    db.enabled = true; db.failStatus = true;
    page = await (await fetch(`${base}/checkout`)).text();
    assert.match(page, /Checkout unavailable/);
    assert.doesNotMatch(page, /Submit order/);
  } finally { await shutdown(server); }
});

test("valid checkout creates a server-priced order when enabled", async () => {
  const db = new FakeCheckoutDatabase(), { server, base } = await start(db);
  try {
    const response = await submit(base);
    assert.equal(response.status, 303);
    assert.ok(db.calls.some(call => call.sql.startsWith("INSERT INTO orders")));
    assert.ok(db.calls.some(call => call.sql.startsWith("INSERT INTO order_lines")));
  } finally { await shutdown(server); }
});

test("submission is rejected after ordering is switched off and creates no order or lines", async () => {
  const db = new FakeCheckoutDatabase(), { server, base } = await start(db);
  try {
    db.enabled = false;
    const response = await submit(base), page = await response.text();
    assert.equal(response.status, 503);
    assert.match(page, /Checkout unavailable/);
    assert.ok(db.calls.some(call => /settings WHERE id = true FOR UPDATE/.test(call.sql)));
    assert.equal(db.calls.some(call => call.sql.startsWith("INSERT INTO orders")), false);
    assert.equal(db.calls.some(call => call.sql.startsWith("INSERT INTO order_lines")), false);
  } finally { await shutdown(server); }
});
