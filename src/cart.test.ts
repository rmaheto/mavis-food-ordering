import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp, shutdown } from "./http.ts";
import type { Routes } from "./http.ts";
import { createCartRoutes, MAX_CART_QUANTITY, type CartDatabase } from "./cart.ts";

class FakeCartDatabase implements CartDatabase {
  readonly statements: { sql: string; values: readonly unknown[] }[] = [];
  rows: { id: number; name: string; price_pence: number; is_available?: boolean }[] = [];
  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    this.statements.push({ sql, values });
    if (sql.startsWith("SELECT id, name, price_pence FROM menu_items")) {
      const ids = values[0] as string[];
      return this.rows.filter((row) => ids.includes(String(row.id)) && row.is_available !== false).map(({ id, name, price_pence }) => ({ id, name, price_pence }));
    }
    if (sql.startsWith("SELECT id, name, sort_order FROM categories")) return [];
    if (sql.startsWith("SELECT m.id, m.category_id")) return this.rows.map((row) => ({ ...row, category_id: null, thumbnail_ref: null, is_available: row.is_available !== false }));
    throw new Error("Unexpected SQL");
  }
}
async function start(database: CartDatabase) {
  const routes: Routes = createCartRoutes(database);
  const server = createApp(routes);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
async function post(base: string, value: unknown) {
  return fetch(`${base}/api/cart/data`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
}

test("cart data uses current server prices and computes quantity totals in integer pence", async () => {
  const db = new FakeCartDatabase();
  db.rows.push({ id: 1, name: "Soup", price_pence: 325 }, { id: 2, name: "Bread", price_pence: 175 });
  const { server, base } = await start(db);
  try {
    const response = await post(base, { items: [{ id: "1", quantity: 2, pricePence: 1 }, { id: "2", quantity: 3, pricePence: 999999 }] });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      items: [
        { id: "1", name: "Soup", pricePence: 325, quantity: 2, lineTotalPence: 650 },
        { id: "2", name: "Bread", pricePence: 175, quantity: 3, lineTotalPence: 525 },
      ],
      totalPence: 1175,
    });
    assert.deepEqual(db.statements[0]?.values, [["1", "2"]]);
    assert.match(db.statements[0]?.sql ?? "", /is_available = true/);
  } finally { await shutdown(server); }
});

test("cart rejects malformed IDs, duplicate lines, non-integer or out-of-range quantities", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    for (const items of [
      [{ id: "0", quantity: 1 }], [{ id: "not-an-id", quantity: 1 }],
      [{ id: "1", quantity: 0 }], [{ id: "1", quantity: 1.5 }],
      [{ id: "1", quantity: MAX_CART_QUANTITY + 1 }],
      [{ id: "1", quantity: 1 }, { id: "1", quantity: 2 }],
    ]) assert.equal((await post(base, { items })).status, 400);
    assert.equal((await post(base, { items: "not an array" })).status, 400);
  } finally { await shutdown(server); }
});

test("unknown and newly unavailable lines are excluded and empty cart has zero total", async () => {
  const db = new FakeCartDatabase();
  db.rows.push({ id: 1, name: "Available", price_pence: 100 }, { id: 2, name: "Sold out", price_pence: 200, is_available: false });
  const { server, base } = await start(db);
  try {
    const response = await post(base, { items: [{ id: "1", quantity: 2 }, { id: "2", quantity: 1 }, { id: "3", quantity: 1 }] });
    assert.deepEqual(await response.json(), { items: [{ id: "1", name: "Available", pricePence: 100, quantity: 2, lineTotalPence: 200 }], totalPence: 200 });
    assert.deepEqual(await (await post(base, { items: [] })).json(), { items: [], totalPence: 0 });
  } finally { await shutdown(server); }
});

test("cart review is public, responsive, and stores only session item IDs and quantities", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    const response = await fetch(`${base}/cart`), html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /Your cart is empty/);
    assert.match(html, /sessionStorage/);
    assert.match(html, /JSON\.stringify\(lines\.map\(x=>\(\{id:x\.id,quantity:x\.quantity\}\)\)\)/);
    assert.match(html, /Indicative total/);
    assert.match(html, /Remove/);
    assert.match(html, /name="viewport"/);
    assert.doesNotMatch(html, /localStorage|pricePence:\s*item/);
  } finally { await shutdown(server); }
});

test("menu offers controls only for available items and escapes all menu content", async () => {
  const db = new FakeCartDatabase();
  db.rows.push({ id: 1, name: "<script>Soup</script>", price_pence: 325 }, { id: 2, name: "Sold out", price_pence: 500, is_available: false });
  const { server, base } = await start(db);
  try {
    const html = await (await fetch(`${base}/menu`)).text();
    assert.match(html, /&lt;script&gt;Soup&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>Soup/);
    assert.equal((html.match(/class="add"/g) ?? []).length, 1);
    const soldOut = html.slice(html.indexOf("Sold out"), html.indexOf("Sold out") + 160);
    assert.doesNotMatch(soldOut, /<form|<button/);
    assert.match(html, /sessionStorage/);
    assert.match(html, /href="\/cart"/);
  } finally { await shutdown(server); }
});
