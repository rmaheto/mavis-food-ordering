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
const EMPTY_FIELDS: Fields = { name: "", telephone: "", email: "", fulfilment: "", addressLine: "", townCity: "", postcode: "", instructions: "", cart: "[]" };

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
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Checkout</title>${pageStyleTag()}</head><body><main><header class="page-header">${customerHeader("cart")}</header><h1>Checkout</h1>${notice ? `<p class="success" role="status">${esc(notice)}</p>` : ""}<p class="muted">Your order is not paid for when submitted. It will be pending acceptance.</p><form method="post" action="/checkout" novalidate>
${field("name", "Name", fields, errors, "text", true)}${field("telephone", "Telephone number", fields, errors, "tel", true)}${field("email", "Email address (optional)", fields, errors, "email")}
<fieldset><legend>How would you like to receive your order? (required)</legend><label><input type="radio" name="fulfilment" value="collection"${fields.fulfilment === "collection" ? " checked" : ""}> Collection</label><label><input type="radio" name="fulfilment" value="delivery"${fields.fulfilment === "delivery" ? " checked" : ""}> Delivery</label>${fulfilError ? `<p class="error" id="error-fulfilment" role="alert">${esc(fulfilError)}</p>` : ""}</fieldset>
<section id="delivery-fields"><h2>Delivery address</h2>${field("addressLine", "Address line", fields, errors)}${field("townCity", "Town or city", fields, errors)}${field("postcode", "Postcode", fields, errors)}</section>
${field("instructions", "Additional instructions (optional)", fields, errors)}<input type="hidden" name="cart" id="cart" value="${esc(fields.cart)}"><div>${errors.cart ? `<p class="error" id="error-cart" role="alert">${esc(errors.cart)}</p>` : ""}</div><button type="submit">Submit order</button></form><p><a href="/cart">Return to cart</a></p></main><script>(()=>{const form=document.querySelector('form'), cart=document.getElementById('cart'), address=document.getElementById('delivery-fields');function fulfil(){const selected=form.querySelector('input[name="fulfilment"]:checked');const delivery=selected&&selected.value==='delivery';address.hidden=!delivery;for(const input of address.querySelectorAll('input'))input.required=!!delivery}form.querySelectorAll('input[name="fulfilment"]').forEach(input=>input.addEventListener('change',fulfil));fulfil();try{const data=JSON.parse(sessionStorage.getItem('cart-items')||'[]');if(Array.isArray(data))cart.value=JSON.stringify(data.map(item=>({id:item.id,quantity:item.quantity}))) }catch{}form.addEventListener('submit',()=>{try{const data=JSON.parse(sessionStorage.getItem('cart-items')||'[]');if(Array.isArray(data))cart.value=JSON.stringify(data.map(item=>({id:item.id,quantity:item.quantity}))) }catch{cart.value='[]'}})})()</script></body></html>`;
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
      if (byId.size !== lines.length) throw new Error("items_unavailable");
      let total = 0;
      const snapshots = lines.map((line) => {
        const item = byId.get(line.id);
        if (!item || item.is_available !== true || typeof item.name !== "string" || !item.name.trim()
          || typeof item.price_pence !== "number" || !Number.isSafeInteger(item.price_pence) || item.price_pence < 0) throw new Error("items_unavailable");
        const lineTotal = item.price_pence * line.quantity;
        if (!Number.isSafeInteger(lineTotal)) throw new Error("invalid_total");
        total += lineTotal;
        return { ...line, name: item.name, price: item.price_pence };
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
    html(res, 201, render(EMPTY_FIELDS, {}, `Your order ${id} has been received and is pending acceptance. It has not been paid for.`));
  } catch {
    html(res, 503, render(fields, { cart: "We could not submit this order. Please check availability and try again." }));
  }
}

export function createCheckoutRoutes(database: CheckoutDatabase): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/checkout"), (_req, res) => html(res, 200, render(EMPTY_FIELDS, {})));
  routes.set(routeKey("POST", "/checkout"), (req, res) => submit(database, req, res));
  return routes;
}

// Exported for focused validation tests without exposing database or request internals.
export const checkoutValidation = (fields: Partial<Fields>) => validate({ ...EMPTY_FIELDS, ...fields });
export const checkoutFieldNames = Object.keys(EMPTY_FIELDS) as (keyof Fields)[];
export { MAX_CART_LINES, MAX_CART_QUANTITY };
