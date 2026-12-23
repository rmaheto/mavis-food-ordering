import test from "node:test";
import assert from "node:assert/strict";
import { Script } from "node:vm";
import type { AddressInfo } from "node:net";
import { createApp, shutdown } from "./http.ts";
import type { Routes } from "./http.ts";
import { createCartRoutes } from "./cart.ts";
import type { CartDatabase } from "./cart.ts";
import { createMenuRoutes } from "./menu.ts";
import type { MenuDatabase } from "./menu.ts";
import { cartBadge, customerHeader, PAGE_STYLES } from "./page-styles.ts";

const database: MenuDatabase & CartDatabase = {
  queryRows: async text => text.startsWith("SELECT m.id, m.category_id") ? [{
    id: 1, category_id: null, name: "Sample dish", price_pence: 325, is_available: true, thumbnail_ref: null,
  }] : [],
};

async function start(routes: Routes) {
  const server = createApp(routes);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function scripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map(match => match[1] ?? "");
}

test("shared page styles provide responsive accessible controls and reduced motion", () => {
  for (const pattern of [/--page:\s*#fffaf3/, /--ink:\s*#2b2118/, /--accent:\s*#a83208/, /system-ui/, /minmax\(min\(100%, 16rem\), 1fr\)/, /object-fit:\s*cover/, /min-height:\s*44px/, /:focus-visible/, /prefers-reduced-motion/, /overflow-wrap:\s*anywhere/, /@media \(max-width: 40rem\)/]) assert.match(PAGE_STYLES, pattern);
});

test("shared customer navigation includes an order-status link on menu and cart pages", async () => {
  assert.match(customerHeader("menu"), /href="\/order-status">Order status/);
  assert.match(customerHeader("order-status"), /href="\/order-status" aria-current="page">Order status/);
  const menu = await start(createMenuRoutes(database));
  const cart = await start(createCartRoutes(database));
  try {
    const pages = await Promise.all([
      fetch(`${menu.base}/menu`).then(response => response.text()),
      fetch(`${cart.base}/cart`).then(response => response.text()),
    ]);
    for (const page of pages) {
      assert.match(page, /aria-label="Customer navigation"/);
      assert.match(page, /href="\/order-status">Order status/);
      assert.match(page, /class="cart-link" id="cartLink" href="\/cart"/);
    }
  } finally {
    await shutdown(menu.server);
    await shutdown(cart.server);
  }
});

test("rendered menu, cart and administrator scripts parse as JavaScript", async () => {
  const menu = await start(createMenuRoutes(database));
  const cart = await start(createCartRoutes(database));
  try {
    const pages = await Promise.all([
      fetch(`${menu.base}/menu`).then(response => response.text()),
      fetch(`${menu.base}/admin`).then(response => response.text()),
      fetch(`${cart.base}/cart`).then(response => response.text()),
    ]);
    assert.deepEqual(pages.map(page => scripts(page).length), [1, 1, 1]);
    for (const page of pages) for (const source of scripts(page)) new Script(source);
    assert.match(pages[0] ?? "", /class="menu-grid"/);
    assert.match(pages[1] ?? "", /id="loginForm"/);
  } finally {
    await shutdown(menu.server);
    await shutdown(cart.server);
  }
});

test("cart badge calculation formats empty, singular, plural and 99 plus states", () => {
  assert.deepEqual(cartBadge([{ quantity: 2 }, { quantity: 3 }]), { total: 5, count: "5", accessibleName: "View cart, 5 items", hidden: false });
  assert.deepEqual(cartBadge([]), { total: 0, count: "0", accessibleName: "View cart, 0 items", hidden: true });
  assert.deepEqual(cartBadge([{ quantity: 1 }]), { total: 1, count: "1", accessibleName: "View cart, 1 item", hidden: false });
  assert.deepEqual(cartBadge([{ quantity: 100 }]), { total: 100, count: "99+", accessibleName: "View cart, 100 items", hidden: false });
});
