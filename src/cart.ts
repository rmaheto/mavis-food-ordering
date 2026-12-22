import type { IncomingMessage, ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";
import { customerHeader, pageStyleTag } from "./page-styles.ts";

export interface CartDatabase { queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]> }
export const MAX_CART_QUANTITY = 99;
export const MAX_CART_LINES = 100;
const MAX_DATABASE_ID = "9223372036854775807";
type CartLine = { id: string; quantity: number };

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function itemId(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return;
  const id = String(value);
  if (!/^[1-9][0-9]{0,18}$/.test(id) || id.length === MAX_DATABASE_ID.length && id > MAX_DATABASE_ID) return;
  return id;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += part.length;
    if (size > 16384) return undefined;
    chunks.push(part);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return undefined; }
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(value));
}

async function cartData(database: CartDatabase, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const input = record(await readBody(req));
  if (!Array.isArray(input.items) || input.items.length > MAX_CART_LINES) return json(res, 400, { error: "invalid_cart" });
  const lines: CartLine[] = [];
  const seen = new Set<string>();
  for (const value of input.items) {
    const row = record(value), id = itemId(row.id), quantity = row.quantity;
    if (!id || typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_CART_QUANTITY || seen.has(id)) {
      return json(res, 400, { error: "invalid_cart" });
    }
    seen.add(id);
    lines.push({ id, quantity });
  }
  if (lines.length === 0) return json(res, 200, { items: [], totalPence: 0 });
  const rows = await database.queryRows(
    "SELECT id, name, price_pence FROM menu_items WHERE id = ANY($1::bigint[]) AND is_available = true",
    [lines.map((line) => line.id)],
  );
  const quantities = new Map(lines.map((line) => [line.id, line.quantity]));
  const items: { id: string; name: string; pricePence: number; quantity: number; lineTotalPence: number }[] = [];
  for (const value of rows) {
    const row = record(value), id = itemId(row.id), quantity = id === undefined ? undefined : quantities.get(id);
    const pricePence = row.price_pence;
    if (id === undefined || quantity === undefined || typeof row.name !== "string" || typeof pricePence !== "number" || !Number.isSafeInteger(pricePence) || pricePence < 0) continue;
    const lineTotalPence = pricePence * quantity;
    if (!Number.isSafeInteger(lineTotalPence)) continue;
    items.push({ id, name: row.name, pricePence, quantity, lineTotalPence });
  }
  const totalPence = items.reduce((total, item) => total + item.lineTotalPence, 0);
  if (!Number.isSafeInteger(totalPence)) return json(res, 400, { error: "invalid_cart" });
  json(res, 200, { items, totalPence });
}

const CART_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Your cart</title>
  ${pageStyleTag()}
</head>
<body>
  <main>
    <header class="page-header">${customerHeader("cart")}</header>
    <h1>Your cart</h1>
    <p id="message" role="status" aria-live="polite"></p>
    <ul id="items" class="cart-list"></ul>
    <p id="total"></p>
    <p id="checkoutAction" hidden><a href="/checkout">Checkout</a></p>
    <p><a href="/menu">Back to menu</a></p>
  </main>
  <script>
    (() => {
      const key = 'cart-items';
      const list = document.getElementById('items');
      const message = document.getElementById('message');
      const total = document.getElementById('total');
      const link = document.getElementById('cartLink');
      const badge = document.getElementById('cartBadge');
      const checkoutAction = document.getElementById('checkoutAction');
      let newest = 0;
      const money = p => '£' + (p / 100).toFixed(2);

      function read() {
        try {
          const data = JSON.parse(sessionStorage.getItem(key) || '[]');
          if (!Array.isArray(data)) return [];
          return data.filter(x => x && typeof x.id === 'string' && /^[1-9][0-9]{0,18}$/.test(x.id) && Number.isSafeInteger(x.quantity) && x.quantity > 0 && x.quantity <= 99).slice(0, 100);
        } catch {
          return [];
        }
      }

      function updateBadge(lines) {
        const count = lines.reduce((sum, line) => sum + line.quantity, 0);
        const quantity = count + (count === 1 ? ' item' : ' items');
        if (badge) {
          badge.textContent = count > 99 ? '99+' : String(count);
          badge.hidden = count === 0;
        }
        if (link) link.setAttribute('aria-label', 'View cart, ' + quantity);
      }

      function save(lines) {
        try {
          sessionStorage.setItem(key, JSON.stringify(lines.map(x => ({ id: x.id, quantity: x.quantity }))));
        } catch {
          message.textContent = 'Session storage is unavailable; cart changes may not be saved.';
        }
      }

      function change(id, quantity) {
        const lines = read();
        const line = lines.find(x => x.id === id);
        if (!line) return;
        if (quantity < 1) save(lines.filter(x => x.id !== id));
        else {
          line.quantity = quantity;
          save(lines);
        }
        draw();
      }

      function draw() {
        const request = ++newest;
        const lines = read();
        updateBadge(lines);
        checkoutAction.hidden = true;
        save(lines);
        list.replaceChildren();
        total.textContent = '';
        message.className = lines.length ? '' : 'empty';
        if (!lines.length) {
          message.textContent = 'Your cart is empty.';
          return;
        }
        message.textContent = 'Prices shown are indicative and use current menu data.';
        fetch('/api/cart/data', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ items: lines }),
        }).then(async r => {
          if (!r.ok) throw Error();
          return r.json();
        }).then(data => {
          if (request !== newest) return;
          list.replaceChildren();
          for (const item of data.items) {
            const li = document.createElement('li');
            const details = document.createElement('div');
            const controls = document.createElement('div');
            const name = document.createElement('strong');
            const price = document.createElement('p');
            const label = document.createElement('label');
            const input = document.createElement('input');
            const remove = document.createElement('button');
            name.textContent = item.name;
            price.textContent = money(item.pricePence) + ' each · ' + money(item.lineTotalPence);
            details.append(name, price);
            label.textContent = 'Quantity ';
            input.type = 'number';
            input.min = '1';
            input.max = '99';
            input.value = String(item.quantity);
            input.setAttribute('aria-label', 'Quantity for ' + item.name);
            input.onchange = () => {
              const n = Number(input.value);
              if (!Number.isSafeInteger(n) || n < 1 || n > 99) {
                message.textContent = 'Enter a quantity from 1 to 99.';
                draw();
                return;
              }
              change(item.id, n);
            };
            remove.type = 'button';
            remove.textContent = 'Remove';
            remove.onclick = () => change(item.id, 0);
            controls.append(label, remove);
            label.append(input);
            li.append(details, controls);
            list.append(li);
          }
          const valid = new Set(data.items.map(x => x.id));
          const remaining = lines.filter(x => valid.has(x.id));
          if (remaining.length !== lines.length) {
            save(remaining);
            updateBadge(remaining);
            message.textContent = 'Unavailable items were removed from your cart.';
          }
          if (!data.items.length) {
            message.className = 'empty';
            message.textContent = 'Your cart is empty. Menu availability may have changed.';
          } else {
            total.textContent = 'Indicative total: ' + money(data.totalPence);
            checkoutAction.hidden = false;
          }
        }).catch(() => {
          if (request === newest) message.textContent = 'Cart details could not be loaded. Please try again.';
        });
      }
      draw();
    })();
  </script>
</body>
</html>`;

export function createCartRoutes(database: CartDatabase, _imageBaseUrl?: string): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/cart"), (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(CART_PAGE);
  });
  routes.set(routeKey("POST", "/api/cart/data"), (req, res) => cartData(database, req, res));
  return routes;
}
