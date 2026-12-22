import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import type { AddressInfo } from "node:net";
import { createApp, shutdown } from "./http.ts";
import type { Routes } from "./http.ts";
import { createCartRoutes, MAX_CART_LINES, MAX_CART_QUANTITY, type CartDatabase } from "./cart.ts";

class FakeCartDatabase implements CartDatabase {
  readonly statements: { sql: string; values: readonly unknown[] }[] = [];
  rows: { id: number; name: string; price_pence: number; is_available?: boolean }[] = [];
  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    this.statements.push({ sql, values });
    if (sql.startsWith("SELECT id, name, price_pence FROM menu_items")) {
      const ids = values[0] as string[];
      return this.rows.filter((row) => ids.includes(String(row.id)) && row.is_available !== false).map(({ id, name, price_pence }) => ({ id, name, price_pence }));
    }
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
function clientPage(html: string): string {
  const source = html.split("<script>")[1]?.split("</script>")[0];
  assert.ok(source);
  return source;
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

test("database IDs above BIGINT maximum receive invalid cart before any query", async () => {
  const db = new FakeCartDatabase(), { server, base } = await start(db);
  try {
    const response = await post(base, { items: [{ id: "9223372036854775808", quantity: 1 }] });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_cart" });
    assert.equal(db.statements.length, 0);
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

test("cart review remains public and cart router does not register the public menu", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    const response = await fetch(`${base}/cart`), html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /Your cart is empty/);
    assert.match(html, /sessionStorage/);
    assert.ok(html.includes("Indicative total"));
    assert.match(html, /Remove/);
    assert.match(html, /name="viewport"/);
    assert.doesNotMatch(html, /localStorage|pricePence:/);
    assert.equal((await fetch(`${base}/menu`)).status, 404);
  } finally { await shutdown(server); }
});

test("review page trims stored data to 100 lines before requesting cart details", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    const source = clientPage(await (await fetch(`${base}/cart`)).text());
    const stored = Array.from({ length: MAX_CART_LINES + 1 }, (_, index) => ({ id: String(index + 1), quantity: 1 }));
    const writes: string[] = [], requests: string[] = [];
    const elements = new Map<string, any>();
    const element = (id: string) => {
      if (!elements.has(id)) elements.set(id, { textContent: "", children: [], replaceChildren(...children: unknown[]) { this.children = children; }, append(...children: unknown[]) { this.children.push(...children); }, setAttribute() {} });
      return elements.get(id);
    };
    runInNewContext(source, {
      document: { getElementById: element, createElement: () => element(`created-${Math.random()}`) },
      sessionStorage: { getItem: () => JSON.stringify(stored), setItem: (_key: string, value: string) => writes.push(value) },
      fetch: (_url: string, init: { body: string }) => { requests.push(init.body); return new Promise(() => {}); },
      Number, JSON, Set, String, Error,
    });
    assert.equal(JSON.parse(writes[0] ?? "[]").length, MAX_CART_LINES);
    assert.equal(JSON.parse(requests[0] ?? "{}").items.length, MAX_CART_LINES);
  } finally { await shutdown(server); }
});

test("only the newest overlapping review refresh updates items, message and total", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    const source = clientPage(await (await fetch(`${base}/cart`)).text());
    const stored = JSON.stringify([{ id: "1", quantity: 1 }]);
    const pending: { resolve: (response: unknown) => void; reject: (error: Error) => void }[] = [];
    const elements = new Map<string, any>(); let created = 0;
    const element = (id: string) => {
      if (!elements.has(id)) elements.set(id, { textContent: "", children: [], replaceChildren(...children: unknown[]) { this.children = children; }, append(...children: unknown[]) { this.children.push(...children); }, setAttribute() {} });
      return elements.get(id);
    };
    runInNewContext(source, {
      document: { getElementById: element, createElement: () => element(`node-${++created}`) },
      sessionStorage: { getItem: () => stored, setItem() {} },
      fetch: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
      Number, JSON, Set, String, Error,
    });
    const reply = (name: string, totalPence: number) => ({ ok: true, json: async () => ({ items: [{ id: "1", name, pricePence: totalPence, quantity: 1, lineTotalPence: totalPence }], totalPence }) });
    pending[0]?.resolve(reply("Initial", 100));
    await new Promise((resolve) => setImmediate(resolve));
    const inputs = () => [...elements.values()].filter((node) => node.type === "number");
    inputs().at(-1)?.onchange();
    inputs().at(-1)?.onchange();
    assert.equal(pending.length, 3);
    pending[2]?.resolve(reply("Newest", 300));
    await new Promise((resolve) => setImmediate(resolve));
    pending[1]?.resolve(reply("Stale", 200));
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok([...elements.values()].some((node) => node.textContent === "Newest"));
    assert.ok([...elements.values()].some((node) => node.textContent === "Indicative total: £3.00"));
    assert.ok(![...elements.values()].some((node) => node.textContent === "Stale"));
    const before = element("message").textContent;
    inputs().at(-1)?.onchange();
    inputs().at(-1)?.onchange();
    pending[4]?.resolve(reply("Newest again", 400));
    await new Promise((resolve) => setImmediate(resolve));
    pending[3]?.reject(new Error("old failure"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(element("message").textContent, before);
    assert.ok([...elements.values()].some((node) => node.textContent === "Indicative total: £4.00"));
  } finally { await shutdown(server); }
});

test("cart renders customer navigation and stackable narrow cart rows with unbroken readable prices", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    const html = await (await fetch(`${base}/cart`)).text();
    assert.match(html, /<nav class="customer-nav" aria-label="Customer navigation">/);
    assert.match(html, /href="\/menu"[^>]*>Menu/);
    assert.match(html, /class="cart-link" id="cartLink" href="\/cart"/);
    assert.match(html, /#items\.cart-list>li\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)[^}]*align-items:\s*stretch/);
    assert.match(html, /#items\.cart-list>li>div:first-child strong,#items\.cart-list>li>div:first-child p\{[^}]*word-break:normal/);
    assert.match(html, /#items\.cart-list>li>div:last-child\{[^}]*display:flex/);
  } finally { await shutdown(server); }
});

test("cart message toggles the distinct empty treatment as its lines are removed", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    const source = clientPage(await (await fetch(`${base}/cart`)).text());
    const emptyElements = new Map<string, any>();
    const emptyElement = (id: string) => {
      if (!emptyElements.has(id)) emptyElements.set(id, { className: "", textContent: "", children: [], replaceChildren(...children: unknown[]) { this.children = children; }, append(...children: unknown[]) { this.children.push(...children); }, setAttribute() {} });
      return emptyElements.get(id);
    };
    runInNewContext(source, {
      document: { getElementById: emptyElement, createElement: () => emptyElement("created") },
      sessionStorage: { getItem: () => "[]", setItem() {} },
      fetch: () => { throw new Error("empty cart must not fetch"); },
      Number, JSON, Set, String, Error,
    });
    assert.equal(emptyElement("message").className, "empty");

    let stored = JSON.stringify([{ id: "1", quantity: 1 }]);
    const elements = new Map<string, any>();
    const element = (id: string) => {
      if (!elements.has(id)) elements.set(id, { className: "", textContent: "", children: [], replaceChildren(...children: unknown[]) { this.children = children; }, append(...children: unknown[]) { this.children.push(...children); }, setAttribute() {} });
      return elements.get(id);
    };
    runInNewContext(source, {
      document: { getElementById: element, createElement: () => element(`created-${elements.size}`) },
      sessionStorage: { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } },
      fetch: async () => ({ ok: true, json: async () => ({ items: [{ id: "1", name: "Soup", pricePence: 250, quantity: 1, lineTotalPence: 250 }], totalPence: 250 }) }),
      Number, JSON, Set, String, Error,
    });
    assert.equal(element("message").className, "");
    await new Promise((resolve) => setImmediate(resolve));
    const remove = [...elements.values()].find((node) => node.textContent === "Remove");
    assert.ok(remove);
    remove.onclick();
    assert.equal(JSON.parse(stored).length, 0);
    assert.equal(element("message").className, "empty");
  } finally { await shutdown(server); }
});

test("cart header initializes a single icon link and badge from stored quantity", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    const html = await (await fetch(`${base}/cart`)).text();
    assert.equal((html.match(/class="cart-link"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /Review cart|sticky-review/);
    const source = clientPage(html);
    const nodes = new Map<string, any>();
    const node = (id: string) => {
      if (!nodes.has(id)) nodes.set(id, { textContent: "", hidden: false, attributes: {}, setAttribute(name: string, value: string) { this.attributes[name] = value; }, replaceChildren() {}, append() {} });
      return nodes.get(id);
    };
    runInNewContext(source, {
      document: { getElementById: node, createElement: () => ({ setAttribute() {}, append() {} }) },
      sessionStorage: { getItem: () => JSON.stringify([{ id: "1", quantity: 2 }, { id: "2", quantity: 3 }]), setItem() {} },
      fetch: () => new Promise(() => {}),
      Number, JSON, Set, String, Error,
    });
    assert.equal(node("cartBadge").textContent, "5");
    assert.equal(node("cartBadge").hidden, false);
    assert.equal(node("cartLink").attributes["aria-label"], "View cart, 5 items");
  } finally { await shutdown(server); }
});

test("cart checkout link is present in the page and hidden until available lines are loaded", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    const html = await (await fetch(`${base}/cart`)).text();
    assert.match(html, /id="checkoutAction" hidden><a href="\/checkout">Checkout<\/a>/);
    assert.match(clientPage(html), /checkoutAction\.hidden = false/);
  } finally { await shutdown(server); }
});
