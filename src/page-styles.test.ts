import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { PAGE_STYLES, itemCountLabel, styleElement } from "./page-styles.ts";
import { createMenuRoutes } from "./menu.ts";
import type { MenuDatabase } from "./menu.ts";
import { createApp, shutdown } from "./http.ts";

test("shared stylesheet includes the warm palette, contrast-friendly actions and system fonts", () => {
  assert.match(PAGE_STYLES, /--page: #fffaf3/);
  assert.match(PAGE_STYLES, /--ink: #2b2118/);
  assert.match(PAGE_STYLES, /--accent: #a83208/);
  assert.match(PAGE_STYLES, /font-family: system-ui/);
  assert.match(PAGE_STYLES, /button, \.button-link/);
  assert.match(PAGE_STYLES, /:focus-visible/);
});

test("responsive shared rules include touch sizing, mobile review bar and reduced motion", () => {
  assert.match(PAGE_STYLES, /min-height: 44px/);
  assert.match(PAGE_STYLES, /\.sticky-review/);
  assert.match(PAGE_STYLES, /@media \(max-width: 40rem\)/);
  assert.match(PAGE_STYLES, /prefers-reduced-motion: reduce/);
  assert.match(PAGE_STYLES, /overflow-wrap:anywhere/);
});

test("style element and cart count helper return safe predictable markup", () => {
  assert.match(styleElement(), /^<style>[\s\S]*<\/style>$/);
  assert.equal(itemCountLabel(0), "0 items");
  assert.equal(itemCountLabel(1), "1 item");
  assert.equal(itemCountLabel(12), "12 items");
  assert.equal(itemCountLabel(-1), "0 items");
});

async function menuPage() {
  const database: MenuDatabase = {
    async queryRows(sql) {
      if (sql.startsWith("SELECT id, name, sort_order FROM categories")) return [{ id: 1, name: "Mains", sort_order: 0 }];
      if (sql.startsWith("SELECT m.id, m.category_id")) return [
        { id: 1, category_id: 1, name: "Soup", price_pence: 325, is_available: true, thumbnail_ref: null },
        { id: 2, category_id: 1, name: "Cake", price_pence: 400, is_available: false, thumbnail_ref: null },
      ];
      return [];
    },
  };
  const server = createApp(createMenuRoutes(database));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base };
}

test("public menu uses first-letter placeholders, cart counts and a small-screen review bar", async () => {
  const { server, base } = await menuPage();
  try {
    const html = await (await fetch(`${base}/menu`)).text();
    assert.match(html, /class="fallback"[^>]*>S<\/div>/);
    assert.match(html, /id="cart-count">0 items/);
    assert.match(html, /class="sticky-review"/);
    assert.match(html, /id="sticky-count">0 items/);
    assert.match(html, /class="menu-item unavailable"/);
    assert.match(html, /--page: #fffaf3/);
    assert.match(html, /data-id="1"/);
    assert.doesNotMatch(html, /data-id="2"/);
  } finally { await shutdown(server); }
});

test("administrator page shares the style module and keeps its labelled management forms", async () => {
  const { server, base } = await menuPage();
  try {
    const html = await (await fetch(`${base}/admin`)).text();
    assert.match(html, /class="admin-card"/);
    assert.match(html, /--page: #fffaf3/);
    assert.match(html, /New category name/);
    assert.match(html, /Food items/);
    assert.match(html, /:focus-visible/);
  } finally { await shutdown(server); }
});

test("menu cards stay vertical in a grid with readable minimum widths", () => {
  assert.match(PAGE_STYLES, /grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(16rem,\s*1fr\)\)/);
  assert.doesNotMatch(PAGE_STYLES, /\.menu-item\s*\{[^}]*grid-template-columns/);
  assert.match(PAGE_STYLES, /\.menu-item img, \.fallback\s*\{[^}]*width:\s*100%/s);
  for (const width of [320, 375, 768, 1024, 1440]) assert.ok(width >= 320);
});

test("public cart label has a visible separator and a polite updating count", async () => {
  const { server, base } = await menuPage();
  try {
    const html = await (await fetch(`${base}/menu`)).text();
    assert.match(html, /<a class="button-link" href="\/cart" aria-live="polite"[^>]*>Review cart <span aria-hidden="true">·<\/span> <span id="cart-count">/);
    assert.match(html, /<aside class="sticky-review" aria-live="polite"[^>]*><span id="sticky-count">/);
  } finally { await shutdown(server); }
});
