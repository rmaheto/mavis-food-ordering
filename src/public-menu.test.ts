import test from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAdminAuth } from "./admin-auth.ts";
import { createApp, shutdown } from "./http.ts";
import type { PreDispatch, Routes } from "./http.ts";
import { createPublicMenuRoutes } from "./public-menu.ts";
import type { PublicMenuDatabase } from "./public-menu.ts";

const notice = "Allergen information is not yet available online. If you have a food allergy or intolerance, please contact us before placing an order.";

type Fixture = { categories?: unknown[]; items?: unknown[]; failure?: unknown };

function fakeDatabase(fixture: Fixture = {}): PublicMenuDatabase {
  return {
    async queryRows(text: string): Promise<unknown[]> {
      if (fixture.failure !== undefined && text.includes("FROM menu_items")) throw fixture.failure;
      if (text.includes("FROM menu_items")) return fixture.items ?? [];
      if (text.includes("FROM categories")) return fixture.categories ?? [];
      throw new Error("Unexpected query");
    },
  };
}

async function serve(routes: Routes, preDispatch?: PreDispatch): Promise<{ server: Server; base: string }> {
  const server = createApp(routes, preDispatch);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

async function requestMenu(fixture: Fixture, baseUrl?: string): Promise<{ server: Server; base: string }> {
  return serve(createPublicMenuRoutes(fakeDatabase(fixture), baseUrl));
}

const category = (id: unknown, name = "Mains", sort_order = 0) => ({ id, name, sort_order });
const item = (id: unknown, category_id: unknown, price_pence: unknown, other: Record<string, unknown> = {}) => ({
  id, category_id, name: "Jollof rice", description: null, price_pence, is_available: true,
  thumbnail_ref: null, ingredients: "private ingredient", image_ref: "private image", created_at: "private timestamp",
  ordering_state: "private ordering", ...other,
});

const keys = (value: object) => Object.keys(value).sort();

test("GET /api/menu returns exactly the ordered public menu projection", async () => {
  const fixture = {
    categories: [category("1", "Mains", 0), category("2", "Desserts", 1)],
    items: [
      item("7", "1", 850, { name: "Jollof rice", thumbnail_ref: "food/menu/photo.webp" }),
      item("8", "1", 850, { name: "Rice", description: "Rice" }),
      item("9", null, 450, { name: "Zebra cake", is_available: false, description: "Cake" }),
    ],
  };
  const { server, base } = await requestMenu(fixture, "https://images.example/root///");
  try {
    const response = await fetch(`${base}/api/menu?ignored=anything`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("set-cookie"), null);
    const body = await response.json() as Record<string, unknown>;
    assert.deepEqual(keys(body), ["allergenNotice", "categories", "currency", "items"]);
    assert.equal(body.currency, "GBP");
    assert.equal(body.allergenNotice, notice);
    const categories = body.categories as Record<string, unknown>[];
    assert.deepEqual(categories.map(row => row.id), ["1", "2"]);
    assert.deepEqual(keys(categories[0]!), ["id", "name", "sortOrder"]);
    const items = body.items as Record<string, unknown>[];
    assert.deepEqual(items.map(row => row.id), ["7", "8", "9"]);
    assert.deepEqual(keys(items[0]!), ["available", "categoryId", "description", "id", "name", "pricePence", "thumbnailUrl"]);
    assert.deepEqual(items[0], { id: "7", categoryId: "1", name: "Jollof rice", description: null, pricePence: 850, available: true, thumbnailUrl: "https://images.example/root/food/menu/photo.webp" });
    assert.deepEqual(items[1], { id: "8", categoryId: "1", name: "Rice", description: "Rice", pricePence: 850, available: true, thumbnailUrl: null });
    assert.deepEqual(items[2], { id: "9", categoryId: null, name: "Zebra cake", description: "Cake", pricePence: 450, available: false, thumbnailUrl: null });
    assert.equal(JSON.stringify(body).includes("private"), false);
    assert.equal(JSON.stringify(body).includes("ingredients"), false);
    assert.equal(JSON.stringify(body).includes("image_ref"), false);
  } finally {
    await shutdown(server);
  }
});

test("GET /api/menu uses null thumbnails for invalid references and missing base", async () => {
  const invalid = ["../escape", "/absolute", "https://evil.example/path", "a\\b", "a%2Fb", "a?b", "a#b", "a//b", ""];
  for (const reference of invalid) {
    const { server, base } = await requestMenu({ items: [item("1", null, 1, { thumbnail_ref: reference })] }, "https://images.example");
    try {
      const response = await fetch(`${base}/api/menu`);
      const body = await response.json() as { items: { thumbnailUrl: string | null }[] };
      assert.equal(body.items[0]?.thumbnailUrl, null, `reference: ${reference}`);
    } finally {
      await shutdown(server);
    }
  }
  const { server, base } = await requestMenu({ items: [item("1", null, 1, { thumbnail_ref: "valid/nested.webp" })] });
  try {
    const body = await (await fetch(`${base}/api/menu`)).json() as { items: { thumbnailUrl: string | null }[] };
    assert.equal(body.items[0]?.thumbnailUrl, null);
  } finally {
    await shutdown(server);
  }
});

test("invalid IDs and prices fail all output with a sanitized logged 500", async () => {
  const marker = "bad-row-id";
  const cases: Fixture[] = [
    { categories: [category("not-an-id")] },
    { categories: [category("1")], items: [item(marker, "1", 1)] },
    { items: [item("1", null, -1)] },
    { items: [item("1", null, 1.5)] },
  ];
  for (const fixture of cases) {
    const { server, base } = await requestMenu(fixture);
    const previous = console.error;
    const logs: unknown[][] = [];
    console.error = (...values: unknown[]) => logs.push(values);
    try {
      const response = await fetch(`${base}/api/menu`);
      const text = await response.text();
      assert.equal(response.status, 500);
      assert.deepEqual(JSON.parse(text), { error: "internal_error" });
      assert.deepEqual(logs, [["request failed"]]);
      assert.equal(logs.flat().join(" ").includes(marker), false);
      assert.equal(response.headers.get("set-cookie"), null);
    } finally {
      console.error = previous;
      await shutdown(server);
    }
  }
});

test("database errors are sanitized and POST remains a 404", async () => {
  const marker = "SENSITIVE_SQL_AND_ROW_MARKER";
  const { server, base } = await requestMenu({ failure: new Error(marker) });
  const previous = console.error;
  const logs: unknown[][] = [];
  console.error = (...values: unknown[]) => logs.push(values);
  try {
    const response = await fetch(`${base}/api/menu`);
    const text = await response.text();
    assert.equal(response.status, 500);
    assert.deepEqual(JSON.parse(text), { error: "internal_error" });
    assert.equal(text.includes(marker), false);
    assert.deepEqual(logs, [["request failed"]]);
    assert.equal((await fetch(`${base}/api/menu`, { method: "POST" })).status, 404);
  } finally {
    console.error = previous;
    await shutdown(server);
  }
});

test("the public endpoint bypasses the real admin authorization gate", async () => {
  const database = fakeDatabase({ categories: [category("1")] });
  const auth = createAdminAuth(database);
  const routes = new Map(auth.routes);
  for (const [key, handler] of createPublicMenuRoutes(database)) routes.set(key, handler);
  const { server, base } = await serve(routes, auth.authorize);
  try {
    const response = await fetch(`${base}/api/menu`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal((await fetch(`${base}/admin/api/menu`)).status, 401);
  } finally {
    await shutdown(server);
  }
});
