import test from "node:test";
import assert from "node:assert/strict";
import { Script, runInNewContext } from "node:vm";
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
    id: 1,
    category_id: null,
    name: "Sample dish",
    price_pence: 325,
    is_available: true,
    thumbnail_ref: null,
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

test("shared page styles provide warm responsive cards, focus, touch targets and reduced motion", () => {
  assert.match(PAGE_STYLES, /--page:\s*#fffaf3/);
  assert.match(PAGE_STYLES, /--ink:\s*#2b2118/);
  assert.match(PAGE_STYLES, /--accent:\s*#a83208/);
  assert.match(PAGE_STYLES, /system-ui/);
  assert.match(PAGE_STYLES, /minmax\(min\(100%, 16rem\), 1fr\)/);
  assert.match(PAGE_STYLES, /object-fit:\s*cover/);
  assert.match(PAGE_STYLES, /min-height:\s*44px/);
  assert.match(PAGE_STYLES, /:focus-visible/);
  assert.match(PAGE_STYLES, /prefers-reduced-motion/);
  assert.match(PAGE_STYLES, /overflow-wrap:\s*anywhere/);
  assert.match(PAGE_STYLES, /@media \(max-width: 40rem\)/);
});

test("all scripts rendered on the menu, cart and administrator pages parse as JavaScript", async () => {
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
    assert.match(pages[0] ?? "", /aria-atomic="true"/);
    assert.match(pages[0] ?? "", /class="cart-badge"/);
    assert.match(pages[0] ?? "", /class="menu-grid"/);
  } finally {
    await shutdown(menu.server);
    await shutdown(cart.server);
  }
});

for (const withImage of [false, true]) {
  test(`administrator item form saves, ${withImage ? "uploads a chosen image" : "skips image upload"}, resets and refreshes`, async () => {
    const started = await start(createMenuRoutes(database));
    try {
      const page = await (await fetch(`${started.base}/admin`)).text();
      const source = scripts(page)[0];
      assert.ok(source);
      assert.match(source, /const f = event\.currentTarget/);
      assert.match(source, /f\.elements\.id\.value=saved\.id/);
      const message = { textContent: "" };
      let refreshes = 0, resets = 0;
      const makeNode = (id: string): any => ({
        id, textContent: "", hidden: false, children: [] as any[], elements: {},
        replaceChildren(...children: any[]) { this.children = children; },
        append(...children: any[]) { this.children.push(...children); },
        appendChild(child: any) { this.children.push(child); },
        setAttribute() {}, querySelectorAll() { return []; },
        reset() { resets++; },
      });
      const field = (value = ""): any => ({ value, checked: true, files: [], replaceChildren() {}, append() {} });
      const itemForm = makeNode("itemForm");
      itemForm.elements = {
        id: field(), name: field("Dish"), description: field("Fresh"), ingredients: field("Tomato"),
        price: field("3.25"), categoryId: field("1"), available: field(),
        image: { value: "", files: withImage ? [{ name: "dish.png" }] : [] },
      };
      const categoryForm = makeNode("categoryForm");
      categoryForm.elements = { name: field("Mains") };
      const loginForm = makeNode("loginForm");
      const fixed = new Map<string, any>();
      for (const id of ["message", "itemForm", "categoryForm", "loginForm", "signout", "cancelEdit", "itemHeading", "currentImage", "login", "management", "categories", "items"]) {
        fixed.set(id, id === "message" ? message : id === "itemForm" ? itemForm : id === "categoryForm" ? categoryForm : id === "loginForm" ? loginForm : makeNode(id));
      }
      const document = {
        getElementById(id: string) { return fixed.get(id) ?? makeNode(id); },
        createElement(tag: string) { return makeNode(tag); },
        createTextNode(text: string) { return { textContent: text }; },
      };
      const calls: { url: string; init: any }[] = [];
      const fetchMock = async (url: string, init: any = {}) => {
        calls.push({ url, init });
        if (url === "/admin/api/menu") {
          refreshes++;
          return { ok: true, status: 200, json: async () => ({ categories: [], items: [] }) };
        }
        if (url === "/admin/api/menu/items/image") return { ok: true, status: 201, json: async () => ({}) };
        return { ok: true, status: 201, json: async () => ({ id: "42" }) };
      };
      class FakeFormData {
        entries: [string, any][] = [];
        append(key: string, value: any) { this.entries.push([key, value]); }
      }
      runInNewContext(source, { document, fetch: fetchMock, JSON, FormData: FakeFormData, Error, prompt: () => null });
      let prevented = false;
      await itemForm.onsubmit({ preventDefault() { prevented = true; }, currentTarget: itemForm });
      assert.equal(prevented, true);
      const save = calls.find(call => call.url === "/admin/api/menu/items");
      assert.ok(save);
      assert.equal(JSON.parse(save.init.body).name, "Dish");
      assert.equal(calls.filter(call => call.url === "/admin/api/menu/items/image").length, withImage ? 1 : 0);
      assert.equal(itemForm.elements.id.value, "");
      assert.equal(resets, 1);
      assert.ok(refreshes >= 1);
      assert.match(message.textContent, withImage ? /Food item and image saved/ : /Food item saved/);
      assert.doesNotMatch(message.textContent, /error|could not/i);
    } finally {
      await shutdown(started.server);
    }
  });
}

test("shared design tokens and rendered administrator and customer pages use accessible shared patterns", async () => {
  for (const token of ["--color-page", "--font-size-body", "--space-4", "--border-width", "--radius-card", "--shadow-panel", "--breakpoint-compact"]) {
    assert.match(PAGE_STYLES, new RegExp(`${token}:`));
  }
  assert.match(PAGE_STYLES, /aspect-ratio:\s*4\s*\/\s*3/);
  assert.match(PAGE_STYLES, /grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.match(PAGE_STYLES, /--color-disabled-bg:[^;]+;[\s\S]*--color-disabled-ink:[^;]+;/);
  assert.match(PAGE_STYLES, /button:disabled[^}]*background:\s*var\(--color-disabled-bg\)[^}]*color:\s*var\(--color-disabled-ink\)/);
  assert.doesNotMatch(PAGE_STYLES, /button:disabled\s*\{[^}]*opacity/);
  const menu = await start(createMenuRoutes(database));
  const cart = await start(createCartRoutes(database));
  try {
    const pages = await Promise.all([
      fetch(`${menu.base}/menu`).then(response => response.text()),
      fetch(`${menu.base}/admin`).then(response => response.text()),
      fetch(`${cart.base}/cart`).then(response => response.text()),
    ]);
    for (const page of pages) assert.match(page, /--color-page:\s*#fffaf3/);
    assert.match(pages[0] ?? "", /aria-label="Customer navigation"/);
    assert.match(pages[0] ?? "", /href="\/menu"[^>]*>Menu/);
    assert.match(pages[0] ?? "", /class="cart-link" id="cartLink" href="\/cart"/);
    assert.match(pages[2] ?? "", /aria-label="Customer navigation"/);
    assert.match(pages[2] ?? "", /href="\/menu"[^>]*>Menu/);
    assert.match(pages[2] ?? "", /class="cart-link" id="cartLink" href="\/cart"/);
    assert.match(pages[1] ?? "", /id="loginForm"/);
  } finally {
    await shutdown(menu.server);
    await shutdown(cart.server);
  }
});

test("cart badge calculation totals lines and formats empty, singular, plural and 99 plus states", () => {
  assert.deepEqual(cartBadge([{ quantity: 2 }, { quantity: 3 }]), {
    total: 5, count: "5", accessibleName: "View cart, 5 items", hidden: false,
  });
  assert.deepEqual(cartBadge([]), {
    total: 0, count: "0", accessibleName: "View cart, 0 items", hidden: true,
  });
  assert.deepEqual(cartBadge([{ quantity: 1 }]), {
    total: 1, count: "1", accessibleName: "View cart, 1 item", hidden: false,
  });
  assert.deepEqual(cartBadge([{ quantity: 100 }]), {
    total: 100, count: "99+", accessibleName: "View cart, 100 items", hidden: false,
  });
});

test("shared customer header renders a compact cart icon link and brand-only unavailable menu", async () => {
  assert.match(customerHeader("menu"), /<span class="brand">Mavis<\/span>/);
  const menu = await start(createMenuRoutes(database));
  const unavailableDatabase: MenuDatabase = { queryRows: async () => [] };
  const unavailable = await start(createMenuRoutes(unavailableDatabase));
  const cart = await start(createCartRoutes(database));
  try {
    const [menuPage, unavailablePage, cartPage] = await Promise.all([
      fetch(`${menu.base}/menu`).then(response => response.text()),
      fetch(`${unavailable.base}/menu`).then(response => response.text()),
      fetch(`${cart.base}/cart`).then(response => response.text()),
    ]);
    for (const page of [menuPage, cartPage]) {
      assert.equal((page.match(/class="cart-link"/g) ?? []).length, 1);
      assert.doesNotMatch(page, /Review cart|sticky-review/);
      assert.match(page, /aria-label="View cart, 0 items"/);
      assert.match(page, /<svg aria-hidden="true"/);
    }
    assert.match(unavailablePage, /<span class="brand">Mavis<\/span>/);
    assert.doesNotMatch(unavailablePage, /<nav|<a\b|<button\b|<form\b/);
  } finally {
    await shutdown(menu.server);
    await shutdown(unavailable.server);
    await shutdown(cart.server);
  }
});

test("radio and checkbox controls are inline with a touch target while text inputs stay full width", () => {
  assert.match(PAGE_STYLES, /form label:has\(input\[type="radio"\]\),form label:has\(input\[type="checkbox"\]\)\{display:flex;min-height:44px;align-items:center/);
  assert.match(PAGE_STYLES, /input\[type="radio"\]\{width:1\.2rem;height:1\.2rem/);
  assert.match(PAGE_STYLES, /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\[type="file"\]\),textarea,select\{width:100%;min-height:44px/);
  assert.match(PAGE_STYLES, /\.visually-hidden\{position:absolute/);
});

test("customer header places Order status after Menu and marks its active value", () => {
  const header = customerHeader("order-status");
  assert.match(header, /<a href="\/menu">Menu<\/a>\s*<a href="\/order-status" aria-current="page">Order status<\/a>/);
  assert.match(customerHeader("menu"), /href="\/menu" aria-current="page">Menu/);
  assert.match(customerHeader("cart"), /href="\/cart" aria-label="View cart, 0 items" aria-current="page"/);
});
