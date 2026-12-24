import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp, shutdown } from "./http.ts";
import type { CheckoutConnection, CheckoutDatabase } from "./checkout.ts";
import { checkoutValidation, createCheckoutRoutes } from "./checkout.ts";

type SqlCall = { sql: string; values: readonly unknown[] };
class FakeCheckoutDatabase implements CheckoutDatabase {
  calls: SqlCall[] = [];
  enabled = true;
  items: { id: number; name: string; price_pence: number; is_available: boolean }[] = [
    { id: 1, name: "Soup", price_pence: 325, is_available: true },
  ];
  transactions = 0;
  failOn?: string;
  async queryRows(sql: string): Promise<unknown[]> {
    if (sql.startsWith("SELECT ordering_enabled FROM ordering_status")) return [{ ordering_enabled: this.enabled }];
    throw new Error("Unexpected query");
  }
  async transaction<T>(callback: (connection: CheckoutConnection) => Promise<T> | T): Promise<T> {
    this.transactions++;
    return callback({ query: async (sql, values = []) => {
      this.calls.push({ sql, values });
      if (this.failOn && sql.includes(this.failOn)) throw new Error("database failure");
      if (sql.startsWith("SELECT ordering_enabled")) return [{ ordering_enabled: this.enabled }];
      if (sql.startsWith("SELECT id, name, price_pence")) {
        const ids = values[0] as string[];
        return this.items.filter((item) => ids.includes(String(item.id)));
      }
      if (sql.startsWith("INSERT INTO orders")) return [{ id: "42" }];
      if (sql.startsWith("INSERT INTO order_lines")) return [];
      throw new Error("Unexpected SQL");
    } });
  }
}
async function start(database: CheckoutDatabase) {
  const server = createApp(createCheckoutRoutes(database));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
function values(overrides: Record<string, string> = {}) {
  return { name: "A Customer", telephone: "+44 1234", email: "", fulfilment: "collection", addressLine: "", townCity: "", postcode: "", instructions: "", cart: JSON.stringify([{ id: "1", quantity: 2 }]), ...overrides };
}
async function submit(base: string, fields: Record<string, string>) {
  return fetch(`${base}/checkout`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields), redirect: "manual" });
}

test("checkout renders an accessible public form without requesting payment details", async () => {
  const { server, base } = await start(new FakeCheckoutDatabase());
  try {
    const response = await fetch(`${base}/checkout`), body = await response.text();
    assert.equal(response.status, 200);
    assert.match(body, /name="name"/);
    assert.match(body, /name="telephone"/);
    assert.match(body, /name="email"/);
    assert.match(body, /name="fulfilment"/);
    assert.match(body, /name="instructions"/);
    assert.match(body, /sessionStorage/);
    assert.match(body, /pending acceptance/i);
    assert.doesNotMatch(body, /card number|bank details|credit card|payment details/i);
  } finally { await shutdown(server); }
});

test("field validator enforces customer details, email, fulfilment, delivery address and cart quantities", () => {
  const valid = values();
  assert.deepEqual(checkoutValidation(valid).errors, {});
  assert.deepEqual(checkoutValidation(values({ fulfilment: "delivery", addressLine: "1 High St", townCity: "Bath", postcode: "BA1" })).errors, {});
  for (const field of ["name", "telephone", "fulfilment", "cart"] as const) {
    const bad = { ...valid, [field]: field === "cart" ? "[]" : "" };
    assert.ok(checkoutValidation(bad).errors[field]);
  }
  assert.ok(checkoutValidation(values({ email: "not-an-email" })).errors.email);
  assert.ok(checkoutValidation(values({ fulfilment: "delivery" })).errors.addressLine);
  assert.ok(checkoutValidation(values({ fulfilment: "delivery", addressLine: "Somewhere" })).errors.townCity);
  assert.ok(checkoutValidation(values({ fulfilment: "delivery", addressLine: "Somewhere", townCity: "Bath" })).errors.postcode);
  assert.deepEqual(checkoutValidation(values({ fulfilment: "collection" })).errors, {});
  for (const cart of ["not-json", "[]", JSON.stringify([{ id: "1", quantity: 0 }]), JSON.stringify([{ id: "1", quantity: 1.5 }]), JSON.stringify([{ id: "1", quantity: 100 }]), JSON.stringify([{ id: "1", quantity: 1 }, { id: "1", quantity: 2 }]), JSON.stringify([{ id: "9223372036854775808", quantity: 1 }])]) {
    assert.ok(checkoutValidation(values({ cart })).errors.cart);
  }
});

test("valid submission creates Pending Acceptance and server-priced item snapshots atomically", async () => {
  const db = new FakeCheckoutDatabase(), { server, base } = await start(db);
  try {
    const response = await submit(base, values({ cart: JSON.stringify([{ id: "1", quantity: 2, pricePence: 1 }]), email: "customer@example.test", instructions: "No onions" }));
    const html = await response.text();
    assert.equal(response.status, 303);
    assert.match(response.headers.get("location") ?? "", /^\/order-confirmation\?orderNumber=MV-[A-F0-9]{24}$/);
    assert.equal(db.transactions, 1);
    assert.match(db.calls[0]?.sql ?? "", /settings WHERE id = true FOR UPDATE/);
    assert.match(db.calls[1]?.sql ?? "", /FOR UPDATE/);
    assert.match(db.calls[2]?.sql ?? "", /Pending Acceptance/);
    assert.equal(db.calls[2]?.values[9], 650);
    assert.deepEqual(db.calls[3]?.values, ["42", "1", "Soup", 325, 2]);
    assert.match(db.calls[2]?.values[0] as string, /^MV-[A-F0-9]{24}$/);
    assert.equal(db.calls[2]?.values[3], "customer@example.test");
    assert.equal(db.calls[2]?.values[8], "No onions");
  } finally { await shutdown(server); }
});

test("collection snapshots contain no delivery address while delivery persists address fields", async () => {
  const db = new FakeCheckoutDatabase(), { server, base } = await start(db);
  try {
    await submit(base, values());
    assert.deepEqual(db.calls[2]?.values.slice(5, 8), [null, null, null]);
    const second = new FakeCheckoutDatabase(), secondServer = await start(second);
    try {
      const response = await submit(secondServer.base, values({ fulfilment: "delivery", addressLine: "1 Main St", townCity: "York", postcode: "YO1" }));
      assert.equal(response.status, 303);
      assert.deepEqual(second.calls[2]?.values.slice(5, 8), ["1 Main St", "York", "YO1"]);
    } finally { await shutdown(secondServer.server); }
  } finally { await shutdown(server); }
});

test("invalid form keeps entered values, escapes them, and returns errors beside fields", async () => {
  const db = new FakeCheckoutDatabase(), { server, base } = await start(db);
  try {
    const response = await submit(base, values({ name: "<script>alert(1)</script>", telephone: "", email: "bad", fulfilment: "delivery", addressLine: "", townCity: "", postcode: "" }));
    const html = await response.text();
    assert.equal(response.status, 400);
    assert.match(html, /Enter your telephone number/);
    assert.match(html, /Enter a valid email address/);
    assert.match(html, /Enter your address line/);
    assert.match(html, /value="&lt;script&gt;alert\(1\)&lt;\/script&gt;"/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /aria-describedby="error-telephone"/);
    assert.equal(db.transactions, 0);
  } finally { await shutdown(server); }
});

test("ordering disabled, missing items and unavailable items do not insert orders", async () => {
  for (const configure of [
    (db: FakeCheckoutDatabase) => { db.enabled = false; },
    (db: FakeCheckoutDatabase) => { db.items = []; },
    (db: FakeCheckoutDatabase) => { db.items[0]!.is_available = false; },
  ]) {
    const db = new FakeCheckoutDatabase(); configure(db);
    const { server, base } = await start(db);
    try {
      const response = await submit(base, values());
      assert.equal(response.status, db.enabled ? 409 : 503);
      assert.equal(db.calls.some((call) => call.sql.startsWith("INSERT INTO orders")), false);
      assert.equal(db.calls.some((call) => call.sql.startsWith("INSERT INTO order_lines")), false);
    } finally { await shutdown(server); }
  }
});

test("order-line failure is surfaced as an unsuccessful submission, never confirmation", async () => {
  const db = new FakeCheckoutDatabase(); db.failOn = "INSERT INTO order_lines";
  const { server, base } = await start(db);
  try {
    const response = await submit(base, values());
    const html = await response.text();
    assert.equal(response.status, 503);
    assert.doesNotMatch(html, /received and is pending acceptance/i);
    assert.match(html, /could not submit this order/i);
  } finally { await shutdown(server); }
});

test("successful checkout redirects to display-only confirmation and refresh never creates another order", async () => {
  const db = new FakeCheckoutDatabase(), { server, base } = await start(db);
  try {
    const response = await submit(base, values());
    const location = response.headers.get("location");
    assert.equal(response.status, 303);
    assert.ok(location);
    const confirmation = await fetch(new URL(location as string, base));
    const body = await confirmation.text();
    assert.equal(confirmation.status, 200);
    assert.match(body, /Order confirmation/);
    assert.match(body, /pending acceptance/i);
    assert.match(body, /not been paid/i);
    assert.match(body, /href="\/menu"/);
    assert.match(body, /removeItem\('cart-items'\)/);
    assert.doesNotMatch(body, /customer_phone|delivery_address|order_lines/);
    const refreshed = await fetch(new URL(location as string, base));
    assert.equal(refreshed.status, 200);
    assert.equal(db.transactions, 1);
    assert.equal(db.calls.filter(call => call.sql.startsWith("INSERT INTO orders")).length, 1);
  } finally { await shutdown(server); }
});

test("confirmation safely escapes the redirect order number and checkout summarizes server cart data", async () => {
  const { server, base } = await start(new FakeCheckoutDatabase());
  try {
    const confirmation = await (await fetch(`${base}/order-confirmation?orderNumber=%3Cscript%3E`)).text();
    assert.match(confirmation, /&lt;script&gt;/);
    assert.doesNotMatch(confirmation, /<script>$/);
    const checkout = await (await fetch(`${base}/checkout`)).text();
    assert.match(checkout, /id="checkout-summary"/);
    assert.match(checkout, /summary-items/);
    assert.match(checkout, /summary-total/);
    assert.match(checkout, /api\/cart\/data/);
    assert.match(checkout, /item\.name/);
    assert.match(checkout, /item\.quantity/);
    assert.match(checkout, /item\.pricePence/);
    assert.match(checkout, /item\.lineTotalPence/);
    assert.match(checkout, /cartBadge/);
    assert.match(checkout, /sessionStorage/);
    assert.match(checkout, /empty, invalid, or has unavailable items/);
  } finally { await shutdown(server); }
});

test("item conflicts name unavailable or missing items and keep entered checkout values", async () => {
  const db = new FakeCheckoutDatabase(); db.items[0]!.is_available = false;
  const { server, base } = await start(db);
  try {
    const unavailable = await submit(base, values({ name: "Keep This Name" }));
    const unavailableBody = await unavailable.text();
    assert.equal(unavailable.status, 409);
    assert.match(unavailableBody, /Soup/);
    assert.match(unavailableBody, /value="Keep This Name"/);
    const missing = await submit(base, values({ cart: JSON.stringify([{ id: "7", quantity: 1 }]), name: "Keep This Name" }));
    const missingBody = await missing.text();
    assert.equal(missing.status, 409);
    assert.match(missingBody, /7/);
    assert.match(missingBody, /value="Keep This Name"/);
    assert.equal(db.calls.some(call => call.sql.startsWith("INSERT INTO orders")), false);
  } finally { await shutdown(server); }
});

test("checkout shows the unavailable message without a form while ordering is off", async () => {
  const db = new FakeCheckoutDatabase();
  db.enabled = false;
  const { server, base } = await start(db);
  try {
    const response = await fetch(`${base}/checkout`);
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(body, /We are not currently accepting orders\./);
    assert.doesNotMatch(body, /<form\b|name="name"/i);
  } finally { await shutdown(server); }
});

test("submission while ordering is off shows the unavailable message and inserts no order", async () => {
  const db = new FakeCheckoutDatabase();
  db.enabled = false;
  const { server, base } = await start(db);
  try {
    const response = await submit(base, values());
    const body = await response.text();
    assert.equal(response.status, 503);
    assert.match(body, /We are not currently accepting orders\./);
    assert.doesNotMatch(body, /<form\b/);
    assert.equal(db.calls.some(call => call.sql.startsWith("INSERT INTO orders")), false);
    assert.equal(db.calls.some(call => call.sql.startsWith("INSERT INTO order_lines")), false);
  } finally { await shutdown(server); }
});
