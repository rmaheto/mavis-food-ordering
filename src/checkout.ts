import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";
import { customerHeader, pageStyleTag } from "./page-styles.ts";
import { MAX_CART_LINES, MAX_CART_QUANTITY } from "./cart.ts";

export interface CheckoutConnection {
  query(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}
export interface CheckoutDatabase {
  queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>;
  transaction<T>(callback: (connection: CheckoutConnection) => Promise<T> | T): Promise<T>;
}

type Fields = {
  name: string; telephone: string; email: string; fulfilment: string;
  addressLine: string; townCity: string; postcode: string; instructions: string; cart: string;
};
type Errors = Partial<Record<keyof Fields | "cart", string>>;
type CartLine = { id: string; quantity: number };
const BODY_LIMIT = 16384;
const MAX_ID = "9223372036854775807";
const ORDERING_MESSAGE = "We are not currently accepting orders.";
const EMPTY_FIELDS: Fields = { name: "", telephone: "", email: "", fulfilment: "", addressLine: "", townCity: "", postcode: "", instructions: "", cart: "[]" };

class ItemConflict extends Error {
  readonly items: string[];
  constructor(items: string[]) { super("items_unavailable"); this.items = items; }
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);
}
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function readFields(body: Buffer): Fields | undefined {
  const params = new URLSearchParams(body.toString("utf8"));
  const fields = { ...EMPTY_FIELDS };
  for (const key of Object.keys(fields) as (keyof Fields)[]) {
    const value = params.get(key);
    if (value !== null) fields[key] = value;
  }
  return fields;
}
function parseCart(source: string): CartLine[] | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(source); } catch { return; }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_CART_LINES) return;
  const seen = new Set<string>(), lines: CartLine[] = [];
  for (const item of parsed) {
    const row = record(item);
    const rawId = row.id;
    const id = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : "";
    const quantity = row.quantity;
    if (!/^[1-9][0-9]{0,18}$/.test(id) || (id.length === MAX_ID.length && id > MAX_ID)
      || typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_CART_QUANTITY || seen.has(id)) return;
    seen.add(id); lines.push({ id, quantity });
  }
  return lines;
}
function validate(fields: Fields): { errors: Errors; lines?: CartLine[] } {
  const errors: Errors = {};
  const required: [keyof Fields, string, number][] = [
    ["name", "Enter your name.", 200], ["telephone", "Enter your telephone number.", 64],
  ];
  for (const [key, message, max] of required) {
    if (!fields[key].trim() || fields[key].trim().length > max) errors[key] = message;
  }
  if (fields.telephone.trim() && fields.telephone.trim().length > 64) errors.telephone = "Enter a telephone number no longer than 64 characters.";
  if (fields.email.trim() && (fields.email.trim().length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email.trim()))) errors.email = "Enter a valid email address or leave this blank.";
  if (fields.fulfilment !== "collection" && fields.fulfilment !== "delivery") errors.fulfilment = "Choose collection or delivery.";
  if (fields.fulfilment === "delivery") {
    for (const [key, label] of [["addressLine", "address line"], ["townCity", "town or city"], ["postcode", "postcode"]] as const) {
      if (!fields[key].trim() || fields[key].trim().length > 200) errors[key] = `Enter your ${label}.`;
    }
  }
  if (fields.instructions.length > 2000) errors.instructions = "Instructions must be 2000 characters or fewer.";
  const lines = parseCart(fields.cart);
  if (!lines) errors.cart = "Your cart is empty or contains invalid items. Return to your cart and try again.";
  return { errors, lines };
}
function field(name: keyof Fields, label: string, fields: Fields, errors: Errors, type = "text", required = false): string {
  const error = errors[name];
  const id = `field-${name}`;
  return `<label for="${id}">${label}${required ? " (required)" : ""}<input id="${id}" name="${name}" type="${type}" value="${esc(fields[name])}"${required ? " required" : ""}${error ? ` aria-invalid="true" aria-describedby="error-${name}"` : ""}></label>${error ? `<p class="error" id="error-${name}" role="alert">${esc(error)}</p>` : ""}`;
}
function render(fields: Fields, errors: Errors, notice = ""): string {
  const fulfilError = errors.fulfilment;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Checkout</title>${pageStyleTag()}</head><body><main><header class="page-header">${customerHeader("cart")}</header><h1>Checkout</h1>${notice ? `<p class="success" role="status">${esc(notice)}</p>` : ""}<p class="muted">Your order is not paid for when submitted. It will be pending acceptance.</p><section id="checkout-summary"><h2>Order summary</h2><p id="summary-message" class="empty" role="status">Loading your cart…</p><ul id="summary-items"></ul><p id="summary-total"></p></section><form method="post" action="/checkout" novalidate hidden>\n${field("name", "Name", fields, errors, "text", true)}${field("telephone", "Telephone number", fields, errors, "tel", true)}${field("email", "Email address (optional)", fields, errors, "email")}\n<fieldset><legend>How would you like to receive your order? (required)</legend><label><input type="radio" name="fulfilment" value="collection"${fields.fulfilment === "collection" ? " checked" : ""}> Collection</label><label><input type="radio" name="fulfilment" value="delivery"${fields.fulfilment === "delivery" ? " checked" : ""}> Delivery</label>${fulfilError ? `<p class="error" id="error-fulfilment" role="alert">${esc(fulfilError)}</p>` : ""}</fieldset>\n<section id="delivery-fields"><h2>Delivery address</h2>${field("addressLine", "Address line", fields, errors)}${field("townCity", "Town or city", fields, errors)}${field("postcode", "Postcode", fields, errors)}</section>\n${field("instructions", "Additional instructions (optional)", fields, errors)}<input type="hidden" name="cart" id="cart" value="${esc(fields.cart)}"><div>${errors.cart ? `<p class="error" id="error-cart" role="alert">${esc(errors.cart)}</p>` : ""}</div><button type="submit">Submit order</button></form><p><a href="/cart">Return to cart</a></p></main><script>(()=>{const form=document.querySelector('form'), cart=document.getElementById('cart'), address=document.getElementById('delivery-fields'), message=document.getElementById('summary-message'), list=document.getElementById('summary-items'), total=document.getElementById('summary-total'), badge=document.getElementById('cartBadge'), link=document.getElementById('cartLink');const money=p=>'£'+(p/100).toFixed(2);function fulfil(){const selected=form.querySelector('input[name="fulfilment"]:checked');const delivery=selected&&selected.value==='delivery';address.hidden=!delivery;for(const input of address.querySelectorAll('input'))input.required=!!delivery}form.querySelectorAll('input[name="fulfilment"]').forEach(input=>input.addEventListener('change',fulfil));fulfil();try{const data=JSON.parse(sessionStorage.getItem('cart-items')||'[]');const lines=Array.isArray(data)?data.filter(item=>item&&typeof item.id==='string'&&/^[1-9][0-9]{0,18}$/.test(item.id)&&Number.isSafeInteger(item.quantity)&&item.quantity>0&&item.quantity<=${MAX_CART_QUANTITY}).slice(0,${MAX_CART_LINES}):[];const count=lines.reduce((sum,line)=>sum+line.quantity,0);badge.textContent=count>99?'99+':String(count);badge.hidden=count===0;link.setAttribute('aria-label','View cart, '+count+(count===1?' item':' items'));if(!lines.length){message.textContent='Your cart is empty or invalid. Return to the menu and add available items.';message.className='empty';return}cart.value=JSON.stringify(lines.map(item=>({id:item.id,quantity:item.quantity})));fetch('/api/cart/data',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({items:lines})}).then(async response=>{if(!response.ok)throw Error();return response.json()}).then(data=>{if(!Array.isArray(data.items)||data.items.length!==lines.length||!data.items.length)throw Error();for(const item of data.items){const row=document.createElement('li');const name=document.createElement('strong');const details=document.createElement('span');name.textContent=item.name;details.textContent=' · Quantity '+item.quantity+' · '+money(item.pricePence)+' each · '+money(item.lineTotalPence);row.append(name,details);list.append(row)}message.textContent='';message.className='';total.textContent='Total: '+money(data.totalPence);form.hidden=false}).catch(()=>{message.textContent='Your cart is empty, invalid, or has unavailable items. Return to your cart to update it.';message.className='empty';form.hidden=true})}catch{message.textContent='Your cart is unavailable. Return to the menu and try again.';message.className='empty';form.hidden=true}form.addEventListener('submit',()=>{try{const data=JSON.parse(sessionStorage.getItem('cart-items')||'[]');if(Array.isArray(data))cart.value=JSON.stringify(data.map(item=>({id:item.id,quantity:item.quantity})))}catch{cart.value='[]'}})})()</script></body></html>`;
}
function renderOrderingUnavailable(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Checkout</title>${pageStyleTag()}</head><body><main><header class="page-header">${customerHeader("cart")}</header><h1>Checkout</h1><p class="status" role="status">${ORDERING_MESSAGE}</p><p><a href="/menu">Return to menu</a></p></main></body></html>`;
}
async function orderingEnabled(database: CheckoutDatabase): Promise<boolean> {
  try {
    const rows = await database.queryRows("SELECT ordering_enabled FROM ordering_status");
    return record(rows[0]).ordering_enabled === true;
  } catch {
    return false;
  }
}
function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(body);
}
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += part.length; if (size > BODY_LIMIT) return;
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}

async function submit(database: CheckoutDatabase, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const contentType = req.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/x-www-form-urlencoded(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(contentType)) {
    html(res, 400, render(EMPTY_FIELDS, { cart: "Submit the checkout form using the provided form." })); return;
  }
  const body = await readBody(req);
  if (!body) { html(res, 400, render(EMPTY_FIELDS, { cart: "The submitted form is empty or too large." })); return; }
  const fields = readFields(body);
  if (!fields) { html(res, 400, render(EMPTY_FIELDS, { cart: "The submitted form is invalid." })); return; }
  const validation = validate(fields);
  if (Object.keys(validation.errors).length) { html(res, 400, render(fields, validation.errors)); return; }
  const lines = validation.lines as CartLine[];
  try {
    const orderNumber = `MV-${randomBytes(12).toString("hex").toUpperCase()}`;
    const id = await database.transaction(async (connection) => {
      const settingRows = await connection.query("SELECT ordering_enabled FROM settings WHERE id = true FOR UPDATE");
      if (record(settingRows[0]).ordering_enabled !== true) throw new Error("ordering_disabled");
      const menuRows = await connection.query(
        "SELECT id, name, price_pence, is_available FROM menu_items WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE",
        [lines.map((line) => line.id)],
      );
      const byId = new Map<string, Record<string, unknown>>();
      for (const value of menuRows) { const row = record(value); byId.set(String(row.id), row); }
      const missing = lines.filter((line) => !byId.has(line.id)).map((line) => line.id);
      if (missing.length) throw new ItemConflict(missing);
      const unavailable = lines.filter((line) => {
        const item = byId.get(line.id);
        return !item || item.is_available !== true || typeof item.name !== "string" || !item.name.trim()
          || typeof item.price_pence !== "number" || !Number.isSafeInteger(item.price_pence) || item.price_pence < 0;
      }).map((line) => {
        const item = byId.get(line.id);
        return item && typeof item.name === "string" && item.name.trim() ? item.name : line.id;
      });
      if (unavailable.length) throw new ItemConflict(unavailable);
      let total = 0;
      const snapshots = lines.map((line) => {
        const item = byId.get(line.id) as Record<string, unknown>;
        const lineTotal = (item.price_pence as number) * line.quantity;
        if (!Number.isSafeInteger(lineTotal)) throw new Error("invalid_total");
        total += lineTotal;
        return { ...line, name: item.name as string, price: item.price_pence as number };
      });
      if (!Number.isSafeInteger(total) || total > 2147483647) throw new Error("invalid_total");
      const address = fields.fulfilment === "delivery";
      const orderRows = await connection.query(
        `INSERT INTO orders (order_number, status, customer_name, customer_phone, customer_email, fulfilment_method, delivery_address_line, delivery_town_city, delivery_postcode, instructions, total_pence)
         VALUES ($1, 'Pending Acceptance', $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [orderNumber, fields.name.trim(), fields.telephone.trim(), fields.email.trim() || null, fields.fulfilment,
          address ? fields.addressLine.trim() : null, address ? fields.townCity.trim() : null, address ? fields.postcode.trim() : null,
          fields.instructions.trim() || null, total],
      );
      const orderId = record(orderRows[0]).id;
      if (orderId === undefined) throw new Error("order_insert_failed");
      for (const snapshot of snapshots) {
        await connection.query(
          "INSERT INTO order_lines (order_id, menu_item_id, item_name, unit_price_pence, quantity) VALUES ($1, $2, $3, $4, $5)",
          [orderId, snapshot.id, snapshot.name, snapshot.price, snapshot.quantity],
        );
      }
      return orderNumber;
    });
    res.writeHead(303, { "location": `/order-confirmation?orderNumber=${encodeURIComponent(id)}`, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end();
  } catch (error) {
    if (error instanceof ItemConflict) {
      html(res, 409, render(fields, { cart: `These items are unavailable: ${error.items.join(", ")}. Please update your cart and try again.` }));
      return;
    }
    if (error instanceof Error && error.message === "ordering_disabled") {
      html(res, 503, renderOrderingUnavailable());
      return;
    }
    html(res, 503, render(fields, { cart: "We could not submit this order. Please check availability and try again." }));
  }
}

function confirmationUnavailable(title: string, message: string, status: number, res: ServerResponse): void {
  html(res, status, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${pageStyleTag()}</head><body><main><header class="page-header">${customerHeader("cart")}</header><h1>${title}</h1><p class="status" role="alert">${message}</p><p><a href="/menu">Return to menu</a></p></main></body></html>`);
}
async function confirmation(database: CheckoutDatabase, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let orderNumber = "";
  try { orderNumber = new URL(req.url ?? "/order-confirmation", "http://localhost").searchParams.get("orderNumber") ?? ""; } catch { /* Treat malformed URLs as unavailable. */ }
  if (!orderNumber) {
    confirmationUnavailable("Order not found", "We could not find that order. Check the order link and try again.", 404, res);
    return;
  }
  try {
    const rows = await database.queryRows(
      "SELECT id, order_number, status, fulfilment_method, total_pence FROM orders WHERE order_number = $1",
      [orderNumber],
    );
    if (!rows.length) {
      confirmationUnavailable("Order not found", "We could not find that order. Check the order link and try again.", 404, res);
      return;
    }
    const order = record(rows[0]);
    if (typeof order.id !== "string" && typeof order.id !== "number") throw new Error("invalid_confirmation_order");
    if (typeof order.order_number !== "string" || typeof order.status !== "string"
      || typeof order.fulfilment_method !== "string" || !["collection", "delivery"].includes(order.fulfilment_method)
      || typeof order.total_pence !== "number" || !Number.isSafeInteger(order.total_pence) || order.total_pence < 0) {
      throw new Error("invalid_confirmation_order");
    }
    const lineRows = await database.queryRows(
      "SELECT item_name, quantity FROM order_lines WHERE order_id = $1 ORDER BY id",
      [order.id],
    );
    const lines = lineRows.map((value) => record(value));
    if (lines.some((line) => typeof line.item_name !== "string" || typeof line.quantity !== "number" || !Number.isSafeInteger(line.quantity) || line.quantity < 1)) {
      throw new Error("invalid_confirmation_lines");
    }
    const summary = lines.length
      ? `<ul>${lines.map((line) => `<li>${esc(line.item_name as string)} — Quantity ${line.quantity}</li>`).join("")}</ul>`
      : "<p>No item details are available for this order.</p>";
    const orderState = order.status === "Pending Acceptance"
      ? "Mavis has received your order. It is pending acceptance."
      : `Your order has been received. Its current status is ${esc(order.status)}.`;
    const fulfilment = order.fulfilment_method === "collection" ? "Collection" : "Delivery";
    const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Order confirmation</title>${pageStyleTag()}</head><body><main><header class="page-header">${customerHeader("cart")}</header><h1>Order confirmation</h1><p>Your order number is <strong>${esc(order.order_number)}</strong>.</p><section aria-labelledby="summary-heading"><h2 id="summary-heading">Order summary</h2>${summary}<p>Total: <strong>£${(order.total_pence / 100).toFixed(2)}</strong></p><p>Fulfilment method: ${fulfilment}</p></section><p role="status">${orderState}</p><p>Payment has not been taken.</p><p><a href="/menu">Return to menu</a></p></main><script>try{sessionStorage.removeItem('cart-items')}catch{}</script></body></html>`;
    html(res, 200, body);
  } catch {
    confirmationUnavailable("Order unavailable", "We could not load this order right now. Please try again later.", 503, res);
  }
}

export function createCheckoutRoutes(database: CheckoutDatabase): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/checkout"), async (_req, res) => {
    if (!(await orderingEnabled(database))) return html(res, 200, renderOrderingUnavailable());
    html(res, 200, render(EMPTY_FIELDS, {}));
  });
  routes.set(routeKey("POST", "/checkout"), (req, res) => submit(database, req, res));
  routes.set(routeKey("GET", "/order-confirmation"), (req, res) => confirmation(database, req, res));
  return routes;
}

// Exported for focused validation tests without exposing database or request internals.
export const checkoutValidation = (fields: Partial<Fields>) => validate({ ...EMPTY_FIELDS, ...fields });
export const checkoutFieldNames = Object.keys(EMPTY_FIELDS) as (keyof Fields)[];
export { MAX_CART_LINES, MAX_CART_QUANTITY };
