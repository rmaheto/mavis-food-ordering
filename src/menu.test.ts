import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { runInNewContext } from "node:vm";
import { readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Client as PgClient } from "pg";
import { createMenuRoutes, poundsToPence } from "./menu.ts";
import type { MenuDatabase } from "./menu.ts";
import { createApp, shutdown } from "./http.ts";
import type { Routes } from "./http.ts";
import { createAdminAuth } from "./admin-auth.ts";

interface Category { id: number; name: string; sort_order: number }
interface Item { id: number; category_id: number | null; name: string; description: string | null; ingredients: string | null; price_pence: number; is_available: boolean; thumbnail_ref?: string | null }

class FakeMenuDatabase implements MenuDatabase {
  readonly categories: Category[] = [];
  readonly items: Item[] = [];
  readonly statements: { sql: string; values: readonly unknown[] }[] = [];
  orderingEnabled = true;
  statusReadable = true;
  #nextCategory = 1;
  #nextItem = 1;

  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    this.statements.push({ sql, values });
    if (sql.startsWith("SELECT ordering_enabled FROM ordering_status")) {
      if (!this.statusReadable) throw new Error("Status unavailable");
      return [{ ordering_enabled: this.orderingEnabled }];
    }
    if (sql.startsWith("UPDATE settings SET ordering_enabled")) {
      this.orderingEnabled = Boolean(values[0]);
      return [{ ordering_enabled: this.orderingEnabled }];
    }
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

async function start(database: MenuDatabase, imageBaseUrl?: string) {
  const routes: Routes = createMenuRoutes(database, imageBaseUrl);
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

const env = process.env;
const live = ["HOST", "DATABASE", "USER", "PASSWORD", "CA"].every((suffix) => {
  const value = env[`ACP_TEST_PG${suffix}`];
  return value !== undefined && value !== "";
});
const pgEnv = (suffix: string): string => env[`ACP_TEST_PG${suffix}`] as string;
const migrationsDir = fileURLToPath(new URL("../db/migrations/", import.meta.url));

async function connect(database: string): Promise<PgClient> {
  const client = new pg.Client({
    host: pgEnv("HOST"),
    port: Number(env["ACP_TEST_PGPORT"] ?? "5432"),
    database,
    user: pgEnv("USER"),
    password: pgEnv("PASSWORD"),
    ssl: { ca: readFileSync(pgEnv("CA"), "utf8"), rejectUnauthorized: true },
  });
  client.on("error", () => {});
  await client.connect();
  return client;
}

test("integration: uncategorised items are listed and managed without changing other fields or order snapshots", { skip: !live }, async () => {
  const databaseName = `acp_menu_${randomBytes(6).toString("hex")}`;
  const admin = await connect(pgEnv("DATABASE"));
  let scratch: PgClient | undefined;
  let server: ReturnType<typeof createApp> | undefined;
  let created = false;
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
    created = true;
    scratch = await connect(databaseName);
    const migrationFiles = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();
    assert.ok(migrationFiles.length > 0);
    for (const name of migrationFiles) await scratch.query(readFileSync(join(migrationsDir, name), "utf8"));

    const category = await scratch.query("INSERT INTO categories (name, sort_order) VALUES ('Mains', 0) RETURNING id");
    const categoryId = String(category.rows[0]?.id);
    const categorized = await scratch.query("INSERT INTO menu_items (category_id, name, description, ingredients, price_pence, is_available) VALUES ($1, 'Soup', 'Hot soup', 'Tomato', 325, true) RETURNING id", [categoryId]);
    const uncategorised = await scratch.query("INSERT INTO menu_items (category_id, name, description, ingredients, price_pence, is_available) VALUES (NULL, 'Zebra cake', 'Original description', 'Cocoa', 450, false) RETURNING id", []);
    const uncategorisedSecond = await scratch.query("INSERT INTO menu_items (category_id, name, description, ingredients, price_pence, is_available) VALUES (NULL, 'Apple tart', 'Tart description', 'Apple', 500, true) RETURNING id");
    const uncategorisedId = String(uncategorised.rows[0]?.id), secondId = String(uncategorisedSecond.rows[0]?.id);
    const order = await scratch.query("INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method, total_pence) VALUES ('MENU-SNAPSHOT', 'Test Customer', '01234567890', 'collection', 450) RETURNING id");
    await scratch.query("INSERT INTO order_lines (order_id, menu_item_id, item_name, unit_price_pence, quantity) VALUES ($1, $2, 'Zebra cake at order time', 400, 1)", [order.rows[0]?.id, uncategorisedId]);

    const statements: string[] = [];
    const database: MenuDatabase = {
      queryRows: async (text, values = []) => {
        statements.push(text);
        const result = await scratch!.query(text, [...values]);
        return result.rows;
      },
    };
    const routes: Routes = createMenuRoutes(database);
    server = createApp(routes);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const page = await (await fetch(`${base}/admin`)).text();
    assert.match(page, /Uncategorised/);
    assert.match(page, /button\('Edit'/);
    assert.match(page, /Mark unavailable/);

    const response = await fetch(`${base}/admin/api/menu`);
    assert.equal(response.status, 200);
    const data = await response.json() as { items: { id: string; categoryId: string | null; categoryName: string; name: string }[] };
    assert.deepEqual(data.items.map((item) => item.name), ["Soup", "Apple tart", "Zebra cake"]);
    assert.equal(data.items[0]?.categoryId, categoryId);
    assert.equal(data.items[1]?.categoryId, null);
    assert.equal(data.items[1]?.categoryName, "Uncategorised");

    const before = await scratch.query("SELECT category_id, name, description, ingredients, price_pence, is_available, updated_at FROM menu_items WHERE id = $1", [uncategorisedId]);
    const availability = await post(base, "/admin/api/menu/items", { id: uncategorisedId, available: true });
    assert.equal(availability.status, 200);
    const after = await scratch.query("SELECT category_id, name, description, ingredients, price_pence, is_available, updated_at FROM menu_items WHERE id = $1", [uncategorisedId]);
    assert.deepEqual({ ...after.rows[0], is_available: before.rows[0]?.is_available, updated_at: before.rows[0]?.updated_at }, before.rows[0]);
    assert.equal(after.rows[0]?.is_available, true);

    const refused = await post(base, "/admin/api/menu/items", { id: uncategorisedId, name: "Changed cake", description: "Changed", ingredients: "Changed", price: "9.00", available: false });
    assert.equal(refused.status, 400);
    const unchanged = await scratch.query("SELECT category_id, name, description, ingredients, price_pence, is_available FROM menu_items WHERE id = $1", [uncategorisedId]);
    assert.equal(unchanged.rows[0]?.name, "Zebra cake");
    assert.equal(unchanged.rows[0]?.price_pence, 450);
    assert.equal(unchanged.rows[0]?.is_available, true);

    const categorizedUpdate = await post(base, "/admin/api/menu/items", { id: String(categorized.rows[0]?.id), name: "Tomato soup", description: "Updated soup", ingredients: "Tomato", price: "3.50", categoryId, available: false });
    assert.equal(categorizedUpdate.status, 200);
    const categorizedAfter = await scratch.query("SELECT category_id, name, description, ingredients, price_pence, is_available FROM menu_items WHERE id = $1", [categorized.rows[0]?.id]);
    assert.equal(String(categorizedAfter.rows[0]?.category_id), categoryId);
    assert.equal(categorizedAfter.rows[0]?.name, "Tomato soup");
    assert.equal(categorizedAfter.rows[0]?.price_pence, 350);
    assert.equal(categorizedAfter.rows[0]?.is_available, false);

    const line = await scratch.query("SELECT item_name, unit_price_pence, quantity FROM order_lines WHERE order_id = $1", [order.rows[0]?.id]);
    assert.deepEqual(line.rows, [{ item_name: "Zebra cake at order time", unit_price_pence: 400, quantity: 1 }]);
    assert.ok(statements.every((statement) => !/\borders\b|\border_lines\b/i.test(statement)));
    assert.ok(statements.some((statement) => /SET is_available = \$1 WHERE id = \$2/.test(statement)));
    assert.equal(secondId.length > 0, true);
  } finally {
    if (server) await shutdown(server);
    await scratch?.end().catch(() => {});
    if (created) await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  }
});

test("public GET /menu is unauthenticated HTML, escapes text, and omits private item fields", async () => {
  const db = new FakeMenuDatabase();
  db.categories.push({ id: 1, name: "<b>Soup & sides</b>", sort_order: 0 });
  db.items.push({ id: 1, category_id: 1, name: "<script>Tea & toast</script>", description: "SECRET_DESCRIPTION", ingredients: "SECRET_INGREDIENTS", price_pence: 325, is_available: true });
  const { server, base } = await start(db);
  try {
    const response = await fetch(`${base}/menu`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.match(html, /&lt;b&gt;Soup &amp; sides&lt;\/b&gt;/);
    assert.match(html, /&lt;script&gt;Tea &amp; toast&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>Tea/);
    assert.doesNotMatch(html, /SECRET_DESCRIPTION|SECRET_INGREDIENTS/);
    assert.match(html, /£3\.25 · Available/);
    assert.equal(db.statements.length, 3);
  } finally { await shutdown(server); }
});

test("public categories stay in stored order, uncategorised items are last, and long headings wrap", async () => {
  const db = new FakeMenuDatabase();
  db.categories.push({ id: 1, name: "Z".repeat(100), sort_order: 0 }, { id: 2, name: "Sides", sort_order: 1 });
  db.items.push({ id: 1, category_id: 2, name: "Side", description: null, ingredients: null, price_pence: 100, is_available: true }, { id: 2, category_id: 1, name: "Main", description: null, ingredients: null, price_pence: 200, is_available: true }, { id: 3, category_id: null, name: "Cake", description: null, ingredients: null, price_pence: 300, is_available: true });
  const { server, base } = await start(db);
  try {
    const html = await (await fetch(`${base}/menu`)).text();
    assert.ok(html.indexOf("Z".repeat(100)) < html.indexOf("Sides"));
    assert.ok(html.indexOf("Sides") < html.indexOf("Uncategorised"));
    assert.match(html, /h2\{[^}]*overflow-wrap:anywhere/);
    assert.match(html, /word-break:break-word/);
  } finally { await shutdown(server); }
});

test("unavailable menu items remain visible without order controls, and an empty menu has a message", async () => {
  const db = new FakeMenuDatabase();
  db.categories.push({ id: 1, name: "Mains", sort_order: 0 });
  db.items.push({ id: 1, category_id: 1, name: "Sold out stew", description: null, ingredients: null, price_pence: 400, is_available: false });
  const { server, base } = await start(db);
  try {
    const html = await (await fetch(`${base}/menu`)).text();
    assert.match(html, /Sold out stew/);
    assert.match(html, /Unavailable/);
    assert.doesNotMatch(html, /<button|<form|<a\b/i);
  } finally { await shutdown(server); }
  const empty = new FakeMenuDatabase(), started = await start(empty);
  try {
    const html = await (await fetch(`${started.base}/menu`)).text();
    assert.match(html, /There are no menu items available right now\./);
  } finally { await shutdown(started.server); }
});

test("public thumbnails use only safe references under the configured image base", async () => {
  const db = new FakeMenuDatabase();
  db.items.push(
    { id: 1, category_id: null, name: "safe", description: null, ingredients: null, price_pence: 100, is_available: true, thumbnail_ref: "food/item-1.jpg" },
    { id: 2, category_id: null, name: "absolute", description: null, ingredients: null, price_pence: 100, is_available: true, thumbnail_ref: "https://evil.test/x.jpg" },
    { id: 3, category_id: null, name: "parent", description: null, ingredients: null, price_pence: 100, is_available: true, thumbnail_ref: "../x.jpg" },
    { id: 4, category_id: null, name: "backslash", description: null, ingredients: null, price_pence: 100, is_available: true, thumbnail_ref: "..\\x.jpg" },
    { id: 5, category_id: null, name: "encoded", description: null, ingredients: null, price_pence: 100, is_available: true, thumbnail_ref: "%2e%2e/x.jpg" },
    { id: 6, category_id: null, name: "unsafe", description: null, ingredients: null, price_pence: 100, is_available: true, thumbnail_ref: "bad name.jpg" },
  );
  const { server, base } = await start(db, "https://images.example.test/assets/");
  try {
    const html = await (await fetch(`${base}/menu`)).text();
    assert.match(html, /src="https:\/\/images\.example\.test\/assets\/food\/item-1\.jpg"/);
    assert.equal((html.match(/class="fallback"/g) ?? []).length, 5);
    assert.doesNotMatch(html, /evil\.test|%2e|\.\.\\x/);
    assert.equal((await fetch(`${base}/menu`, { method: "POST" })).status, 404);
  } finally { await shutdown(server); }
});

test("integration: public menu route renders migrated PostgreSQL menu in a unique scratch database", { skip: !live }, async () => {
  const databaseName = `acp_public_menu_${randomBytes(6).toString("hex")}`;
  const admin = await connect(pgEnv("DATABASE"));
  let scratch: PgClient | undefined;
  let server: ReturnType<typeof createApp> | undefined;
  let created = false;
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
    created = true;
    scratch = await connect(databaseName);
    const migrationFiles = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();
    assert.ok(migrationFiles.length > 0);
    for (const name of migrationFiles) await scratch.query(readFileSync(join(migrationsDir, name), "utf8"));
    const category = await scratch.query("INSERT INTO categories (name, sort_order) VALUES ($1, 0) RETURNING id", ["Integration mains"]);
    // Migration 005 requires image_ref and thumbnail_ref to be supplied together.
    await scratch.query("INSERT INTO menu_items (category_id, name, description, ingredients, price_pence, is_available, image_ref, thumbnail_ref) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [category.rows[0]?.id, "Integration dish", "must not leak", "private ingredients", 875, false, "dish/original.jpg", "dish/thumb.jpg"]);
    const database: MenuDatabase = { queryRows: async (text, values = []) => (await scratch!.query(text, [...values])).rows };
    server = createApp(createMenuRoutes(database, "https://images.example.test"));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/menu`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /Integration mains/);
    assert.match(html, /Integration dish/);
    assert.match(html, /£8\.75 · Unavailable/);
    assert.match(html, /https:\/\/images\.example\.test\/dish\/thumb\.jpg/);
    assert.doesNotMatch(html, /must not leak|private ingredients/);
  } finally {
    if (server) await shutdown(server);
    await scratch?.end().catch(() => {});
    if (created) await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  }
});

test("administrator form supports new images and replacement while preserving menu item references", async () => {
  const statements: string[] = [];
  const database: MenuDatabase = {
    async queryRows(sql) {
      statements.push(sql);
      if (sql.startsWith("SELECT id, name, sort_order FROM categories")) return [];
      if (sql.startsWith("SELECT m.id, m.category_id")) return [{
        id: 12, category_id: null, name: "Dish", description: null, ingredients: null,
        price_pence: 450, is_available: true, image_ref: "menu/11111111-1111-1111-1111-111111111111.jpg",
        thumbnail_ref: "menu/11111111-1111-1111-1111-111111111111-thumbnail.jpg", category_name: null,
      }];
      throw new Error("Unexpected query");
    },
  };
  const server = createApp(createMenuRoutes(database));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const page = await (await fetch(`${base}/admin`)).text();
    assert.match(page, /name="image" type="file" accept="image\/jpeg,image\/png,image\/webp"/);
    assert.match(page, /Choose another file to replace it/);
    assert.match(page, /FormData\(\)/);
    assert.match(page, /\/admin\/api\/menu\/items\/image/);
    const response = await fetch(`${base}/admin/api/menu`);
    const data = await response.json() as { items: { id: string; imageRef: string; thumbnailRef: string }[] };
    assert.equal(data.items[0]?.id, "12");
    assert.equal(data.items[0]?.imageRef, "menu/11111111-1111-1111-1111-111111111111.jpg");
    assert.equal(data.items[0]?.thumbnailRef, "menu/11111111-1111-1111-1111-111111111111-thumbnail.jpg");
    assert.match(statements[1] ?? "", /m\.image_ref, m\.thumbnail_ref/);
  } finally { await shutdown(server); }
});

test("administrator page retains category controls and keeps the saved item id before image upload", async () => {
  const { server, base } = await start(new FakeMenuDatabase());
  try {
    const page = await (await fetch(`${base}/admin`)).text();
    assert.match(page, /button\('Rename'/);
    assert.match(page, /button\('Move up'/);
    assert.match(page, /button\('Move down'/);
    assert.match(page, /categories\/rename/);
    assert.match(page, /categories\/reorder/);
    const savedId = page.indexOf('f.elements.id.value=saved.id');
    const upload = page.indexOf("if(file){const data=new FormData()");
    assert.ok(savedId >= 0 && upload > savedId);
  } finally { await shutdown(server); }
});

test("the real public menu offers cart controls and refuses a 101st distinct item", async () => {
  const db = new FakeMenuDatabase();
  db.items.push({ id: 101, category_id: null, name: "Fresh soup", description: null, ingredients: null, price_pence: 325, is_available: true });
  const { server, base } = await start(db);
  try {
    const html = await (await fetch(`${base}/menu`)).text();
    assert.match(html, /class="add" data-id="101"/);
    assert.match(html, /href="\/cart"/);
    const source = html.split("<script>")[1]?.split("</script>")[0];
    assert.ok(source);
    class Form { elements = { quantity: { value: "1" } }; dataset = { id: "101" }; matches(selector: string) { return selector === ".add"; } }
    const form = new Form(), message = { textContent: "" }, lines = Array.from({ length: 100 }, (_, index) => ({ id: String(index + 1), quantity: 1 }));
    let stored = JSON.stringify(lines), submit: ((event: any) => void) | undefined;
    runInNewContext(source, {
      document: { getElementById: () => message, addEventListener: (_type: string, listener: (event: any) => void) => { submit = listener; } },
      HTMLFormElement: Form,
      sessionStorage: { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } },
      Number, JSON, Array,
    });
    let prevented = false;
    submit?.({ target: form, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(JSON.parse(stored).length, 100);
    assert.match(message.textContent, /no more than 100/);
  } finally { await shutdown(server); }
});

test("administrator page styles category and item names to wrap anywhere", async () => {
  const { server, base } = await start(new FakeMenuDatabase());
  try {
    const response = await fetch(`${base}/admin`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /#items>li,#categories>li\{[^}]*overflow-wrap:anywhere/);
  } finally { await shutdown(server); }
});

test("Orders link is inside the signed-in management area", async () => {
  const { server, base } = await start(new FakeMenuDatabase());
  try {
    const html = await (await fetch(`${base}/admin`)).text();
    assert.match(html, /<div id="management" hidden>\s*<a href="\/admin\/orders">Orders<\/a>\s*<button id="signout"/);
  } finally { await shutdown(server); }
});

test("ordering admin routes refuse requests without an administrator session", async () => {
  const db = new FakeMenuDatabase();
  const auth = createAdminAuth(db);
  const server = createApp(createMenuRoutes(db), auth.authorize);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/admin/api/ordering`)).status, 401);
    assert.equal((await post(base, "/admin/api/ordering", { enabled: true })).status, 401);
  } finally { await shutdown(server); }
});

test("ordering admin API reads the status view and accepts only one boolean enabled field", async () => {
  const db = new FakeMenuDatabase();
  const { server, base } = await start(db);
  try {
    const status = await fetch(`${base}/admin/api/ordering`);
    assert.deepEqual(await status.json(), { enabled: true });
    for (const value of [{}, { enabled: "true" }, { enabled: true, extra: false }]) {
      assert.equal((await post(base, "/admin/api/ordering", value)).status, 400);
    }
    const changed = await post(base, "/admin/api/ordering", { enabled: false });
    assert.equal(changed.status, 200);
    assert.deepEqual(await changed.json(), { enabled: false });
    assert.equal(db.orderingEnabled, false);
    assert.ok(db.statements.some(({ sql }) => sql === "SELECT ordering_enabled FROM ordering_status"));
    assert.ok(db.statements.some(({ sql, values }) => sql.startsWith("UPDATE settings SET ordering_enabled = $1 WHERE id = true") && values[0] === false));
  } finally { await shutdown(server); }
});

test("public menu remains viewable with an unavailable banner and no add controls when ordering is off", async () => {
  for (const unreadable of [false, true]) {
    const db = new FakeMenuDatabase();
    db.orderingEnabled = false;
    db.statusReadable = !unreadable;
    db.items.push({ id: 1, category_id: null, name: "Visible soup", description: null, ingredients: null, price_pence: 325, is_available: true });
    const { server, base } = await start(db);
    try {
      const html = await (await fetch(`${base}/menu`)).text();
      assert.match(html, /Visible soup/);
      assert.match(html, /We are not currently accepting orders\./);
      assert.doesNotMatch(html, /<form class="add"|Add to cart|href="\/cart"/);
    } finally { await shutdown(server); }
  }
});

test("paused menu preserves item availability and customer navigation", async () => {
  const db = new FakeMenuDatabase();
  db.orderingEnabled = false;
  db.items.push(
    { id: 1, category_id: null, name: "Available soup", description: null, ingredients: null, price_pence: 325, is_available: true },
    { id: 2, category_id: null, name: "Sold out stew", description: null, ingredients: null, price_pence: 400, is_available: false },
  );
  const { server, base } = await start(db);
  try {
    const html = await (await fetch(`${base}/menu`)).text();
    assert.match(html, /We are not currently accepting orders\./);
    assert.match(html, /<li class="">[\s\S]*Available soup[\s\S]*£3\.25 · Available/);
    assert.match(html, /<li class="unavailable">[\s\S]*Sold out stew[\s\S]*£4\.00 · Unavailable/);
    assert.match(html, /href="\/order-status"/);
    assert.doesNotMatch(html, /<form class="add"|Add to cart/);
  } finally { await shutdown(server); }
});

test("active menu retains ordering controls and hides customer navigation when nothing is orderable", async () => {
  const db = new FakeMenuDatabase();
  db.items.push(
    { id: 1, category_id: null, name: "Available soup", description: null, ingredients: null, price_pence: 325, is_available: true },
    { id: 2, category_id: null, name: "Sold out stew", description: null, ingredients: null, price_pence: 400, is_available: false },
  );
  const { server, base } = await start(db);
  try {
    const html = await (await fetch(`${base}/menu`)).text();
    assert.match(html, /class="add" data-id="1"/);
    assert.match(html, /href="\/order-status"/);
    assert.doesNotMatch(html, /We are not currently accepting orders\./);
    db.items[0]!.is_available = false;
    const unavailable = await (await fetch(`${base}/menu`)).text();
    assert.doesNotMatch(unavailable, /href="\/order-status"/);
  } finally { await shutdown(server); }
});
