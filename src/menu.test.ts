import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createMenuRoutes, poundsToPence } from "./menu.ts";
import type { MenuDatabase } from "./menu.ts";
import { createApp, shutdown } from "./http.ts";
import type { Routes } from "./http.ts";

interface Category { id: number; name: string; sort_order: number }
interface Item { id: number; category_id: number; name: string; description: string | null; ingredients: string | null; price_pence: number; is_available: boolean }

class FakeMenuDatabase implements MenuDatabase {
  readonly categories: Category[] = [];
  readonly items: Item[] = [];
  readonly statements: { sql: string; values: readonly unknown[] }[] = [];
  #nextCategory = 1;
  #nextItem = 1;

  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    this.statements.push({ sql, values });
    if (sql.startsWith("SELECT id, name, sort_order FROM categories")) return [...this.categories].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    if (sql.startsWith("SELECT m.id, m.category_id")) return this.items.map((item) => ({ ...item, category_name: this.categories.find((category) => category.id === item.category_id)?.name }));
    if (sql.startsWith("SELECT id FROM categories WHERE id")) return this.categories.filter((category) => category.id === Number(values[0])).map(({ id }) => ({ id }));
    if (sql.startsWith("INSERT INTO categories")) {
      const name = String(values[0]);
      if (this.categories.some((category) => category.name.toLowerCase() === name.toLowerCase())) return [];
      const row = { id: this.#nextCategory++, name, sort_order: this.categories.length };
      this.categories.push(row);
      return [row];
    }
    if (sql.startsWith("UPDATE categories SET name")) {
      const name = String(values[0]), categoryId = Number(values[1]);
      if (this.categories.some((category) => category.name.toLowerCase() === name.toLowerCase() && category.id !== categoryId)) return [];
      const category = this.categories.find((candidate) => candidate.id === categoryId);
      if (!category) return [];
      category.name = name;
      return [{ id: categoryId }];
    }
    if (sql.startsWith("SELECT id FROM categories ORDER BY id")) return [...this.categories].sort((a, b) => a.id - b.id).map(({ id }) => ({ id }));
    if (sql.startsWith("UPDATE categories AS c")) {
      const ids = values[0] as string[];
      ids.forEach((id, position) => { const category = this.categories.find((candidate) => candidate.id === Number(id)); if (category) category.sort_order = position; });
      return ids.map((id) => ({ id: Number(id) }));
    }
    if (sql.startsWith("INSERT INTO menu_items")) {
      const [category_id, name, description, ingredients, price_pence, is_available] = values;
      const row: Item = { id: this.#nextItem++, category_id: Number(category_id), name: String(name), description: description as string | null, ingredients: ingredients as string | null, price_pence: Number(price_pence), is_available: Boolean(is_available) };
      this.items.push(row);
      return [{ id: row.id }];
    }
    if (sql.startsWith("UPDATE menu_items SET")) {
      const [category_id, name, description, ingredients, price_pence, is_available, itemId] = values;
      const item = this.items.find((candidate) => candidate.id === Number(itemId));
      if (!item) return [];
      Object.assign(item, { category_id: Number(category_id), name, description, ingredients, price_pence, is_available });
      return [{ id: item.id }];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }
}

async function start(database: FakeMenuDatabase) {
  const routes: Routes = createMenuRoutes(database);
  const server = createApp(routes);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

async function post(base: string, path: string, body: unknown) {
  return fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

test("GBP prices convert exactly to pence and reject ambiguous or out-of-range values", () => {
  assert.equal(poundsToPence("8.5"), 850);
  assert.equal(poundsToPence("0.09"), 9);
  assert.equal(poundsToPence("1000000"), 100000000);
  for (const input of ["", "-1", "1.999", "01.20", "1e2", "£2.00", "10000000", null]) assert.equal(poundsToPence(input), undefined);
});

test("admin page is an accessible sign-in shell and does not embed menu data", async () => {
  const db = new FakeMenuDatabase();
  db.categories.push({ id: 1, name: "<script>not markup</script>", sort_order: 0 });
  const { server, base } = await start(db);
  try {
    const response = await fetch(`${base}/admin`);
    const page = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.match(page, /Administrator sign in/);
    assert.match(page, /aria-live="polite"/);
    assert.doesNotMatch(page, /not markup/);
    assert.equal(db.statements.length, 0);
  } finally { await shutdown(server); }
});

test("categories can be created, renamed and reordered; duplicates and invalid orders are refused", async () => {
  const db = new FakeMenuDatabase(), { server, base } = await start(db);
  try {
    const mains = await post(base, "/admin/api/menu/categories", { name: "Mains" });
    const sides = await post(base, "/admin/api/menu/categories", { name: "Sides" });
    assert.equal(mains.status, 201);
    assert.equal(sides.status, 201);
    assert.equal((await post(base, "/admin/api/menu/categories", { name: " mains " })).status, 409);
    assert.equal((await post(base, "/admin/api/menu/categories/rename", { id: "2", name: "Sides & small plates" })).status, 200);
    assert.equal((await post(base, "/admin/api/menu/categories/rename", { id: "2", name: "Mains" })).status, 409);
    assert.equal((await post(base, "/admin/api/menu/categories/reorder", { categoryIds: ["2", "1"] })).status, 200);
    assert.deepEqual(db.categories.sort((a, b) => a.sort_order - b.sort_order).map((category) => category.name), ["Sides & small plates", "Mains"]);
    assert.equal((await post(base, "/admin/api/menu/categories/reorder", { categoryIds: ["1", "1"] })).status, 400);
    assert.equal((await post(base, "/admin/api/menu/categories/reorder", { categoryIds: ["1"] })).status, 400);
    assert.equal((await post(base, "/admin/api/menu/categories", { name: "  " })).status, 400);
  } finally { await shutdown(server); }
});

test("items are validated, categorized, editable and availability changes leave order snapshots alone", async () => {
  const db = new FakeMenuDatabase();
  db.categories.push({ id: 1, name: "Mains", sort_order: 0 });
  const { server, base } = await start(db);
  try {
    const invalid = await post(base, "/admin/api/menu/items", { name: "Soup", price: "2.999", categoryId: "1" });
    assert.equal(invalid.status, 400);
    assert.equal((await post(base, "/admin/api/menu/items", { name: "Soup", price: "2.50", categoryId: "9" })).status, 400);
    const created = await post(base, "/admin/api/menu/items", { name: "  Soup  ", description: "Fresh soup", ingredients: "Tomato", price: "3.25", categoryId: "1", available: true });
    assert.equal(created.status, 201);
    assert.equal(db.items[0]?.name, "Soup");
    assert.equal(db.items[0]?.price_pence, 325);
    const changed = await post(base, "/admin/api/menu/items", { id: "1", name: "Tomato soup", description: "Fresh soup", ingredients: "Tomato", price: "3.25", categoryId: "1", available: false });
    assert.equal(changed.status, 200);
    assert.equal(db.items[0]?.is_available, false);
    assert.ok(db.statements.every(({ sql, values }) => !/order_lines|DELETE FROM menu_items/i.test(sql) && (sql.startsWith("SELECT") || sql.includes("$")) && Array.isArray(values)));
    const response = await fetch(`${base}/admin/api/menu`);
    const data = await response.json() as { items: { name: string; available: boolean; pricePence: number }[] };
    assert.equal(data.items[0]?.name, "Tomato soup");
    assert.equal(data.items[0]?.available, false);
    assert.equal(data.items[0]?.pricePence, 325);
  } finally { await shutdown(server); }
});
