import type { IncomingMessage, ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";

export interface CartDatabase { queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]> }
export const MAX_CART_QUANTITY = 99;
const MAX_LINES = 100;
type CartLine = { id: string; quantity: number };
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function itemId(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return;
  const id = String(value);
  return /^[1-9][0-9]{0,18}$/.test(id) ? id : undefined;
}
function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] as string);
}
function imageUrl(base: string | undefined, reference: unknown): string | undefined {
  if (!base || typeof reference !== "string" || !reference || reference.startsWith("/") || reference.includes("\\") || /[?#%\u0000-\u0020\u007f]/.test(reference)) return;
  const parts = reference.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part))) return;
  return `${base.replace(/\/+$/, "")}/${parts.map(encodeURIComponent).join("/")}`;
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
  if (!Array.isArray(input.items) || input.items.length > MAX_LINES) return json(res, 400, { error: "invalid_cart" });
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

async function publicMenu(database: CartDatabase, imageBase: string | undefined, res: ServerResponse): Promise<void> {
  const [categoryRows, itemRows] = await Promise.all([
    database.queryRows("SELECT id, name, sort_order FROM categories ORDER BY sort_order, id"),
    database.queryRows("SELECT m.id, m.category_id, m.name, m.price_pence, m.is_available, m.thumbnail_ref FROM menu_items m LEFT JOIN categories c ON c.id = m.category_id ORDER BY c.sort_order NULLS LAST, c.id NULLS LAST, m.name, m.id"),
  ]);
  const categories = categoryRows.map(record), items = itemRows.map(record);
  const groups = categories.map((category) => ({ name: category.name, items: items.filter((item) => String(item.category_id) === String(category.id)) }));
  const uncategorised = items.filter((item) => item.category_id === null || !groups.some((group) => group.items.includes(item)));
  if (uncategorised.length) groups.push({ name: "Uncategorised", items: uncategorised });
  const html = groups.map((group) => `<section><h2>${escapeHtml(group.name)}</h2><ul>${group.items.map((item) => {
    const id = itemId(item.id), available = item.is_available === true, price = item.price_pence;
    const thumbnail = imageUrl(imageBase, item.thumbnail_ref);
    const priceText = typeof price === "number" && Number.isSafeInteger(price) && price >= 0 ? `£${(price / 100).toFixed(2)}` : "Price unavailable";
    const controls = available && id ? `<form class="add" data-id="${id}"><label>Quantity <input name="quantity" type="number" min="1" max="99" value="1" required aria-label="Quantity for ${escapeHtml(item.name)}"></label><button type="submit">Add to cart</button></form>` : "";
    return `<li>${thumbnail ? `<img width="80" height="80" src="${escapeHtml(thumbnail)}" alt="" loading="lazy">` : '<div class="fallback" role="img" aria-label="Thumbnail unavailable">Image unavailable</div>'}<h3>${escapeHtml(item.name)}</h3><p>${priceText} · ${available ? "Available" : "Unavailable"}</p>${controls}</li>`;
  }).join("")}</ul></section>`).join("");
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Menu</title><style>body{font:1rem system-ui,sans-serif;max-width:60rem;margin:1rem auto;padding:0 1rem}h2{overflow-wrap:anywhere;word-break:break-word}li{padding:.8rem 0;overflow-wrap:anywhere}.fallback{display:inline-grid;width:80px;height:80px;place-items:center;background:#eee}input,button{font:inherit;padding:.45rem}.add{display:flex;align-items:end;gap:.5rem;flex-wrap:wrap}label{display:grid;gap:.2rem}.status{min-height:1.5em}</style></head><body><main><h1>Menu</h1><p class="status" id="message" role="status" aria-live="polite"></p><p><a href="/cart">Review cart</a></p>${html || '<p class="empty">There are no menu items available right now.</p>'}</main><script>(()=>{const key='cart-items',message=document.getElementById('message');document.addEventListener('submit',event=>{const form=event.target;if(!(form instanceof HTMLFormElement)||!form.matches('.add'))return;event.preventDefault();const quantity=Number(form.elements.quantity.value),id=form.dataset.id;if(!id||!Number.isSafeInteger(quantity)||quantity<1||quantity>99){message.textContent='Enter a quantity from 1 to 99.';return}try{const stored=JSON.parse(sessionStorage.getItem(key)||'[]'),lines=Array.isArray(stored)?stored:[],found=lines.find(line=>line&&line.id===id);if(found){if(!Number.isSafeInteger(found.quantity)||found.quantity+quantity>99){message.textContent='The maximum quantity is 99.';return}found.quantity+=quantity}else lines.push({id,quantity});sessionStorage.setItem(key,JSON.stringify(lines.map(line=>({id:line.id,quantity:line.quantity}))));message.textContent='Added to your cart.'}catch{message.textContent='Cart storage is unavailable in this browser session.'}})})();</script></body></html>`;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(page);
}

const CART_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your cart</title><style>body{font:1rem system-ui,sans-serif;max-width:60rem;margin:1rem auto;padding:0 1rem;color:#222}li{padding:1rem 0;border-bottom:1px solid #bbb;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.5rem;overflow-wrap:anywhere}button,input{font:inherit;padding:.45rem}label{display:block}#message{min-height:1.5em}#total{font-weight:700;font-size:1.2rem}</style></head><body><main><h1>Your cart</h1><p id="message" role="status" aria-live="polite"></p><ul id="items"></ul><p id="total"></p><p><a href="/menu">Back to menu</a></p></main><script>(()=>{const key='cart-items',list=document.getElementById('items'),message=document.getElementById('message'),total=document.getElementById('total');const money=p=>'£'+(p/100).toFixed(2);function read(){try{const data=JSON.parse(sessionStorage.getItem(key)||'[]');if(!Array.isArray(data))return[];return data.filter(x=>x&&typeof x.id==='string'&&/^[1-9][0-9]{0,18}$/.test(x.id)&&Number.isSafeInteger(x.quantity)&&x.quantity>0&&x.quantity<=99)}catch{return[]}}function save(lines){try{sessionStorage.setItem(key,JSON.stringify(lines.map(x=>({id:x.id,quantity:x.quantity}))))}catch{message.textContent='Session storage is unavailable; cart changes may not be saved.'}}function change(id,quantity){const lines=read(),line=lines.find(x=>x.id===id);if(!line)return;if(quantity<1)save(lines.filter(x=>x.id!==id));else{line.quantity=quantity;save(lines)}draw()}function draw(){const lines=read();save(lines);list.replaceChildren();total.textContent='';if(!lines.length){message.textContent='Your cart is empty.';return}message.textContent='Prices shown are indicative and use current menu data.';fetch('/api/cart/data',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({items:lines})}).then(async r=>{if(!r.ok)throw Error();return r.json()}).then(data=>{list.replaceChildren();for(const item of data.items){const li=document.createElement('li'),details=document.createElement('div'),controls=document.createElement('div'),name=document.createElement('strong'),price=document.createElement('p'),label=document.createElement('label'),input=document.createElement('input'),remove=document.createElement('button');name.textContent=item.name;price.textContent=money(item.pricePence)+' each · '+money(item.lineTotalPence);details.append(name,price);label.textContent='Quantity ';input.type='number';input.min='1';input.max='99';input.value=String(item.quantity);input.setAttribute('aria-label','Quantity for '+item.name);input.onchange=()=>{const n=Number(input.value);if(!Number.isSafeInteger(n)||n<1||n>99){message.textContent='Enter a quantity from 1 to 99.';draw();return}change(item.id,n)};remove.type='button';remove.textContent='Remove';remove.onclick=()=>change(item.id,0);controls.append(label,remove);label.append(input);li.append(details,controls);list.append(li)}const valid=new Set(data.items.map(x=>x.id)),remaining=lines.filter(x=>valid.has(x.id));if(remaining.length!==lines.length){save(remaining);message.textContent='Unavailable items were removed from your cart.'}if(!data.items.length)message.textContent='Your cart is empty. Menu availability may have changed.';else total.textContent='Indicative total: '+money(data.totalPence)}).catch(()=>{message.textContent='Cart details could not be loaded. Please try again.'})}draw()})();</script></body></html>`;

export function createCartRoutes(database: CartDatabase, imageBaseUrl?: string): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/cart"), (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(CART_PAGE);
  });
  routes.set(routeKey("POST", "/api/cart/data"), (req, res) => cartData(database, req, res));
  routes.set(routeKey("GET", "/menu"), (_req, res) => publicMenu(database, imageBaseUrl, res));
  return routes;
}
