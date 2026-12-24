import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp, shutdown } from "./http.ts";
import type { CheckoutConnection, CheckoutDatabase } from "./checkout.ts";
import { checkoutValidation, createCheckoutRoutes } from "./checkout.ts";

type SqlCall = { sql: string; values: readonly unknown[] };
class FakeCheckoutDatabase implements CheckoutDatabase {
  calls: SqlCall[] = [];
  readCalls: SqlCall[] = [];
  enabled = true;
  orderingStatusResult: "row" | "missing" | "invalid" | "throws" = "row";
  items: { id: number; name: string; price_pence: number; is_available: boolean }[] = [
    { id: 1, name: "Soup", price_pence: 325, is_available: true },
  ];
  order: { id: string; order_number: string; status: string; fulfilment_method: string; total_pence: number } | null = {
    id: "42", order_number: "MV-SAVED-ORDER", status: "Pending Acceptance", fulfilment_method: "collection", total_pence: 650,
  };
  orderLines: { item_name: string; quantity: number }[] = [{ item_name: "Soup", quantity: 2 }];
  transactions = 0;
  failOn?: string;
  failReadOn?: string;
  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    this.readCalls.push({ sql, values });
    if (this.failReadOn && sql.includes(this.failReadOn)) throw new Error("database failure");
    if (sql.startsWith("SELECT ordering_enabled FROM ordering_status")) {
      if (this.orderingStatusResult === "throws") throw new Error("status unavailable");
      if (this.orderingStatusResult === "missing") return [];
      return [{ ordering_enabled: this.orderingStatusResult === "invalid" ? "true" : this.enabled }];
    }
    if (sql.startsWith("SELECT id, order_number, status")) {
      return this.order?.order_number === values[0] ? [this.order] : [];
    }
    if (sql.startsWith("SELECT item_name, quantity FROM order_lines")) return this.orderLines;
    throw new Error("Unexpected query");
  }
  async transaction<T>(callback: (connection: CheckoutConnection) => Promise<T> | T): Promise<T> {
    this.transactions++;
    return callback({ query: async (sql, values = []) => {
      this.calls.push({ sql, values });
      if (this.failOn && sql.includes(this.failOn)) throw new Error("database failure");
      if (sql.startsWith("SELECT ordering_enabled")) {
        if (this.orderingStatusResult === "throws") throw new Error("status unavailable");
        if (this.orderingStatusResult === "missing") return [];
        return [{ ordering_enabled: this.orderingStatusResult === "invalid" ? "true" : this.enabled }];
      }
      if (sql.startsWith("SELECT id, name, price_pence")) {
        const ids = values[0] as string[];
        return this.items.filter((item) => ids.includes(String(item.id)));
      }
      if (sql.startsWith("INSERT INTO orders")) {
        if (this.order) this.order.order_number = values[0] as string;
        return [{ id: "42" }];
      }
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

test("successful checkout loads the persisted confirmation and refresh never creates another order", async () => {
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
    assert.match(body, /Your order number is <strong>MV-[A-F0-9]{24}<\/strong>/);
    assert.match(body, /Soup/);
    assert.match(body, /Quantity 2/);
    assert.match(body, /£6\.50/);
    assert.match(body, /Fulfilment method: Collection/);
    assert.match(body, /Mavis has received your order\. It is pending acceptance\./);
    assert.match(body, /Payment has not been taken/);
    assert.match(body, /href="\/menu"/);
    assert.match(body, /removeItem\('cart-items'\)/);
    assert.doesNotMatch(body, /customer_phone|delivery_address|customer@example\.test|A Customer/);
    const refreshed = await fetch(new URL(location as string, base));
    assert.equal(refreshed.status, 200);
    assert.equal(db.transactions, 1);
    assert.equal(db.calls.filter(call => call.sql.startsWith("INSERT INTO orders")).length, 1);
    assert.match(db.readCalls.find(call => call.sql.includes("FROM orders"))?.sql ?? "", /WHERE order_number = \$1/);
    assert.match(db.readCalls.find(call => call.sql.includes("FROM order_lines"))?.sql ?? "", /ORDER BY id/);
  } finally { await shutdown(server); }
});

test("confirmation escapes persisted order and item values and shows saved fulfilment and prices", async () => {
  const db = new FakeCheckoutDatabase();
  db.order = { id: "42", order_number: "<img src=x onerror=alert(1)>", status: "Pending Acceptance", fulfilment_method: "delivery", total_pence: 1234 };
  db.orderLines = [{ item_name: "Fish & <chips>", quantity: 1 }];
  const { server, base } = await start(db);
  try {
    const response = await fetch(`${base}/order-confirmation?orderNumber=${encodeURIComponent(db.order.order_number)}`);
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(body, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(body, /Fish &amp; &lt;chips&gt;/);
    assert.doesNotMatch(body, /<img src=x|Fish & <chips>/);
    assert.match(body, /£12\.34/);
    assert.match(body, /Fulfilment method: Delivery/);
    assert.match(body, /Mavis has received your order/);
    assert.doesNotMatch(body, /customer_phone|delivery_address|onerror=alert\(1\)\)>/);
  } finally { await shutdown(server); }
});

test("progressed confirmation status is shown instead of pending acceptance", async () => {
  const db = new FakeCheckoutDatabase(); db.order!.status = "Preparing";
  const { server, base } = await start(db);
  try {
    const body = await (await fetch(`${base}/order-confirmation?orderNumber=MV-SAVED-ORDER`)).text();
    assert.match(body, /Your order has been received\. Its current status is Preparing\./);
    assert.doesNotMatch(body, /pending acceptance/i);
    assert.match(body, /Payment has not been taken/);
  } finally { await shutdown(server); }
});

test("missing confirmation order gives not-found feedback without claiming receipt", async () => {
  const { server, base } = await start(new FakeCheckoutDatabase());
  try {
    for (const url of [`${base}/order-confirmation?orderNumber=UNKNOWN`, `${base}/order-confirmation`]) {
      const response = await fetch(url), body = await response.text();
      assert.equal(response.status, 404);
      assert.match(body, /Order not found/);
      assert.match(body, /could not find that order/i);
      assert.doesNotMatch(body, /pending acceptance|has been received/i);
    }
  } finally { await shutdown(server); }
});

test("confirmation database errors give generic service feedback without claiming receipt", async () => {
  for (const failure of ["FROM orders", "FROM order_lines"]) {
    const db = new FakeCheckoutDatabase(); db.failReadOn = failure;
    const { server, base } = await start(db);
    try {
      const response = await fetch(`${base}/order-confirmation?orderNumber=MV-SAVED-ORDER`), body = await response.text();
      assert.equal(response.status, 503);
      assert.match(body, /Order unavailable/);
      assert.match(body, /could not load this order right now/i);
      assert.doesNotMatch(body, /pending acceptance|has been received/i);
    } finally { await shutdown(server); }
  }
});

test("checkout summarizes server cart data and displays clear unavailable messages", async () => {
  const { server, base } = await start(new FakeCheckoutDatabase());
  try {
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

test("unreadable or invalid ordering status fails checkout closed", async () => {
  for (const result of ["throws", "missing", "invalid"] as const) {
    const db = new FakeCheckoutDatabase();
    db.orderingStatusResult = result;
    const { server, base } = await start(db);
    try {
      const page = await (await fetch(`${base}/checkout`)).text();
      assert.match(page, /We are not currently accepting orders\./);
      assert.doesNotMatch(page, /<form\b|name="name"/i);
      const response = await submit(base, values());
      const body = await response.text();
      if (result === "throws") {
        assert.doesNotMatch(body, /received and is pending acceptance/i);
        assert.equal(db.calls.some(call => call.sql.startsWith("INSERT INTO orders")), false);
        assert.equal(db.calls.some(call => call.sql.startsWith("INSERT INTO order_lines")), false);
      } else {
        assert.equal(response.status, 503);
        assert.match(body, /We are not currently accepting orders\./);
        assert.doesNotMatch(body, /<form\b/);
        assert.equal(db.calls.some(call => call.sql.startsWith("INSERT INTO orders")), false);
        assert.equal(db.calls.some(call => call.sql.startsWith("INSERT INTO order_lines")), false);
      }
    } finally { await shutdown(server); }
  }
});
