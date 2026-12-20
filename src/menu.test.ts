import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createMenuRoutes, poundsToPence } from "./menu.ts";
import type { MenuDatabase } from "./menu.ts";
import { createApp, shutdown } from "./http.ts";

class MenuFixture implements MenuDatabase {
  readonly categories: unknown[];
  readonly items: unknown[];

  constructor(categories: unknown[] = [], items: unknown[] = []) {
    this.categories = categories;
    this.items = items;
  }

  async queryRows(sql: string): Promise<unknown[]> {
    if (sql.startsWith("SELECT id, name, sort_order FROM categories")) return this.categories;
    if (sql.startsWith("SELECT m.id, m.category_id")) return this.items;
    throw new Error("Unexpected query");
  }
}

async function serve(database: MenuDatabase, imageBaseUrl?: string) {
  const server = createApp(createMenuRoutes(database, imageBaseUrl));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

test("GBP prices convert exactly to pence and reject ambiguous values", () => {
  assert.equal(poundsToPence("8.5"), 850);
  assert.equal(poundsToPence("0.09"), 9);
  assert.equal(poundsToPence("1000000"), 100000000);
  for (const input of ["", "-1", "1.999", "01.20", "1e2", "£2.00", "10000000", null]) assert.equal(poundsToPence(input), undefined);
});

test("GET /menu is public HTML grouped by category with escaped menu fields and safe thumbnails", async () => {
  const db = new MenuFixture(
    [{ id: 1, name: "Mains", sort_order: 0 }, { id: 2, name: "Sides", sort_order: 1 }],
    [
      { id: 1, category_id: 1, name: "Soup & <bread>", price_pence: 325, is_available: true, thumbnail_ref: "food/soup image.jpg" },
      { id: 2, category_id: 2, name: "Chips", price_pence: 450, is_available: false, thumbnail_ref: null },
      { id: 3, category_id: null, name: "Cake", price_pence: 500, is_available: true, thumbnail_ref: "cakes/choc.jpg" },
    ],
  );
  const { server, base } = await serve(db, "https://images.example.test");
  try {
    const response = await fetch(`${base}/menu`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.match(html, /Soup &amp; &lt;bread&gt;/);
    assert.match(html, /£3\.25/);
    assert.match(html, /Available/);
    assert.match(html, /Unavailable/);
    assert.match(html, /Uncategorised/);
    assert.match(html, /https:\/\/images\.example\.test\/food\/soup%20image\.jpg/);
    assert.match(html, /Image unavailable/);
    assert.equal((html.match(/<li class="item"/g) ?? []).length, 3);
    assert.ok(html.indexOf("<h2>Mains</h2>") < html.indexOf("<h2>Sides</h2>"));
    assert.match(html, /viewport/);
    assert.match(html, /overflow-wrap:anywhere/);
    assert.match(html, /grid-template-columns:repeat\(auto-fit/);
    assert.doesNotMatch(html, /Add to cart|type="submit"/);
  } finally { await shutdown(server); }
});

test("unavailable menu items remain visible without ordering controls; missing image configuration falls back", async () => {
  const db = new MenuFixture([{ id: 1, name: "Mains", sort_order: 0 }], [
    { id: 8, category_id: 1, name: "Unavailable stew", price_pence: 899, is_available: false, thumbnail_ref: "stew.jpg" },
  ]);
  const { server, base } = await serve(db);
  try {
    const response = await fetch(`${base}/menu`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /Unavailable stew/);
    assert.match(html, /Unavailable/);
    assert.match(html, /£8\.99/);
    assert.match(html, /Image unavailable/);
    assert.doesNotMatch(html, /Add to cart|Order now/);
    assert.match(html, /min\(100% - 2rem,64rem\)/);
  } finally { await shutdown(server); }
});

test("empty menu still renders a usable public page", async () => {
  const { server, base } = await serve(new MenuFixture());
  try {
    const response = await fetch(`${base}/menu`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /The menu is currently empty/);
  } finally { await shutdown(server); }
});
