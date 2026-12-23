import type { IncomingMessage, ServerResponse } from "node:http";
import { hashSessionToken } from "./admin-auth.ts";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";

export interface OrderManagementDatabase { queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>; }
type Row = Record<string, unknown>;
const STATUSES = ["Pending Acceptance", "Confirmed", "Preparing", "Ready", "Completed", "Declined"] as const;
type Status = typeof STATUSES[number];
const NEXT: Record<Status, readonly Status[]> = { "Pending Acceptance": ["Confirmed", "Declined"], Confirmed: ["Preparing"], Preparing: ["Ready"], Ready: ["Completed"], Completed: [], Declined: [] };
function rec(value: unknown): Row | undefined { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : undefined; }
function escape(value: unknown): string { return String(value ?? "").replace(/[&<>\"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '\"': "&quot;", "'": "&#39;" })[c] ?? c); }
function money(value: unknown): string { const n = Number(value); return Number.isSafeInteger(n) && n >= 0 ? `£${(n / 100).toFixed(2)}` : "Unavailable"; }
function dateText(value: unknown): string { const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : undefined; return date && Number.isFinite(date.getTime()) ? date.toISOString() : "Time unavailable"; }
function sendJson(res: ServerResponse, status: number, body: unknown): void { res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(body)); }
function sendHtml(res: ServerResponse, body: string, status = 200): void { res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" }); res.end(body); }
function page(title: string, content: string): string { return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>body{margin:0;background:#f6f7f8;color:#202124;font:16px/1.5 system-ui,sans-serif}main{width:min(100% - 1rem,70rem);margin:1rem auto}a{color:#124b78}.group{padding:.5rem 1rem;background:white;border:1px solid #ccd2d8;border-radius:.5rem;margin:1rem 0}.pending{border:3px solid #9b4a00;background:#fff5e8}.status{font-weight:bold;display:block}h1,.group li{overflow-wrap:anywhere}dl{display:grid;grid-template-columns:minmax(8rem,12rem) 1fr;gap:.5rem}dt{font-weight:bold}dd{margin:0;overflow-wrap:anywhere}.table-scroll{max-width:100%;overflow-x:auto}table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{text-align:left;border-bottom:1px solid #ccd2d8;padding:.5rem;overflow-wrap:anywhere}button{font:inherit;min-height:44px;padding:.5rem;margin:.25rem}@media(max-width:480px){dl{grid-template-columns:1fr;gap:0}dd{margin-bottom:.7rem}}</style></head><body><main>${content}</main></body></html>`; }
function validOrderNumber(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 100 && value.trim() === value; }
function orderListRow(value: unknown): Row | undefined { const row = rec(value); if (!row || typeof row.order_number !== "string" || typeof row.status !== "string" || !STATUSES.includes(row.status as Status)) return; return { orderNumber: row.order_number, status: row.status, customerName: row.customer_name, totalPence: row.total_pence, fulfilmentMethod: row.fulfilment_method, placedAt: dateText(row.created_at) }; }
export async function readOrderDetail(database: OrderManagementDatabase, orderNumber: string): Promise<Row | undefined> {
  const rows = await database.queryRows("SELECT id, order_number, status, customer_name, customer_phone, customer_email, fulfilment_method, delivery_address_line, delivery_town_city, delivery_postcode, instructions, total_pence, created_at FROM orders WHERE order_number = $1", [orderNumber]);
  const row = rec(rows[0]); if (!row || typeof row.status !== "string" || !STATUSES.includes(row.status as Status)) return;
  const lines = await database.queryRows("SELECT item_name, unit_price_pence, quantity FROM order_lines WHERE order_id = $1 ORDER BY id", [row.id]);
  return { orderNumber: row.order_number, status: row.status, customerName: row.customer_name, customerPhone: row.customer_phone, customerEmail: row.customer_email, fulfilmentMethod: row.fulfilment_method, addressLine: row.delivery_address_line, townCity: row.delivery_town_city, postcode: row.delivery_postcode, instructions: row.instructions, totalPence: row.total_pence, placedAt: dateText(row.created_at), items: lines.map((item) => { const line = rec(item); return line ? { name: line.item_name, quantity: line.quantity, unitPricePence: line.unit_price_pence, lineTotalPence: Number(line.unit_price_pence) * Number(line.quantity) } : undefined; }).filter(Boolean) };
}
function listPage(orders: Row[]): string {
  const sections: [string, Status[]][] = [["Pending Acceptance", ["Pending Acceptance"]], ["In progress", ["Confirmed", "Preparing", "Ready"]], ["Completed", ["Completed"]], ["Declined", ["Declined"]]];
  const content = `<h1>Orders</h1><p><a href="/admin">Menu management</a></p>${sections.map(([label, statuses]) => { const group = orders.filter((order) => statuses.includes(order.status as Status)); return `<section class="group ${label === "Pending Acceptance" ? "pending" : ""}"><h2>${escape(label)} (${group.length})</h2>${group.length ? `<ul>${group.map((order) => `<li><a href="/admin/orders/detail?orderNumber=${encodeURIComponent(String(order.orderNumber))}"><strong>${escape(order.orderNumber)}</strong> · ${escape(order.customerName)} · ${escape(money(order.totalPence))}<span class="status">${escape(order.status)}</span></a><time>${escape(order.placedAt)}</time></li>`).join("")}</ul>` : "<p>No orders.</p>"}</section>`; }).join("")}`;
  return page("Orders", content);
}
function detailPage(order: Row, csrf: string): string {
  const address = order.fulfilmentMethod === "delivery" ? [order.addressLine, order.townCity, order.postcode].filter((v) => typeof v === "string" && v).join(", ") || "Address unavailable" : "Not applicable — collection";
  const items = order.items as Row[]; const choices = NEXT[order.status as Status] ?? [];
  const buttons = choices.map((status) => `<button type="button" data-status="${escape(status)}">${status === "Confirmed" ? "Accept (Confirm)" : status === "Declined" ? "Decline" : `Move to ${escape(status)}`}</button>`).join("");
  const script = `(()=>{const csrf=${JSON.stringify(csrf)},number=${JSON.stringify(String(order.orderNumber))};document.querySelectorAll('[data-status]').forEach(button=>button.addEventListener('click',async()=>{button.disabled=true;try{const response=await fetch('/admin/api/orders/status',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify({orderNumber:number,status:button.dataset.status})});if(!response.ok)throw Error('Could not update status; reload and try again.');location.reload()}catch(error){document.getElementById('message').textContent=error.message;button.disabled=false}}))})();`;
  const content = `<h1>Order ${escape(order.orderNumber)}</h1><p><a href="/admin/orders">← All orders</a></p><p class="status">Status: ${escape(order.status)}</p><dl><dt>Customer</dt><dd>${escape(order.customerName)}</dd><dt>Telephone</dt><dd>${escape(order.customerPhone)}</dd><dt>Email</dt><dd>${escape(order.customerEmail || "Not provided")}</dd><dt>Fulfilment method</dt><dd>${escape(order.fulfilmentMethod)}</dd><dt>Address</dt><dd>${escape(address)}</dd><dt>Time placed</dt><dd>${escape(order.placedAt)}</dd><dt>Instructions</dt><dd>${escape(order.instructions || "None")}</dd></dl><h2>Items</h2><div class="table-scroll"><table><thead><tr><th>Item</th><th>Quantity</th><th>Unit price</th><th>Line total</th></tr></thead><tbody>${items.map((line) => `<tr><td>${escape(line.name)}</td><td>${escape(line.quantity)}</td><td>${escape(money(line.unitPricePence))}</td><td>${escape(money(line.lineTotalPence))}</td></tr>`).join("")}</tbody><tfoot><tr><th colspan="3">Total</th><td>${escape(money(order.totalPence))}</td></tr></tfoot></table></div><h2>Update status</h2><p id="message" role="status" aria-live="polite"></p>${buttons || "<p>This order has no further status actions.</p>"}<script>${script}</script>`;
  return page("Order detail", content);
}
async function readBody(req: IncomingMessage): Promise<unknown | undefined> { const chunks: Buffer[] = []; let size = 0; for await (const chunk of req) { const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array); size += bytes.length; if (size > 8192) return; chunks.push(bytes); } try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return; } }
function sessionToken(req: IncomingMessage): string | undefined { const cookie = req.headers.cookie; if (typeof cookie !== "string") return; for (const part of cookie.split(";")) { const i = part.indexOf("="); if (i >= 0 && part.slice(0, i).trim() === "admin_session") { const token = part.slice(i + 1).trim(); return token && token.length <= 256 ? token : undefined; } } }
async function csrf(database: OrderManagementDatabase, req: IncomingMessage): Promise<string> { const token = sessionToken(req); if (!token) return ""; const rows = await database.queryRows("SELECT csrf_token FROM admin_auth_sessions WHERE token_hash = $1 AND expires_at > now()", [hashSessionToken(token)]); const value = rec(rows[0])?.csrf_token; return typeof value === "string" ? value : ""; }
function queryNumber(req: IncomingMessage): string | undefined { try { const url = new URL(req.url ?? "/", "http://localhost"); if ([...url.searchParams.keys()].some((key) => key !== "orderNumber") || url.searchParams.getAll("orderNumber").length !== 1) return; const value = url.searchParams.get("orderNumber"); return value && validOrderNumber(value) ? value : undefined; } catch { return; } }
async function list(database: OrderManagementDatabase, res: ServerResponse, html: boolean): Promise<void> {
  const rows = await database.queryRows("SELECT order_number, status, customer_name, total_pence, fulfilment_method, created_at FROM orders ORDER BY CASE status WHEN 'Pending Acceptance' THEN 0 WHEN 'Confirmed' THEN 1 WHEN 'Preparing' THEN 1 WHEN 'Ready' THEN 1 WHEN 'Completed' THEN 2 ELSE 3 END, created_at DESC, id DESC");
  const orders = rows.map(orderListRow).filter((row): row is Row => row !== undefined);
  if (html) sendHtml(res, listPage(orders)); else sendJson(res, 200, { orders });
}
async function detail(database: OrderManagementDatabase, req: IncomingMessage, res: ServerResponse, html: boolean): Promise<void> {
  const number = queryNumber(req); if (!number) { sendJson(res, 400, { error: "invalid_request" }); return; }
  const order = await readOrderDetail(database, number); if (!order) { sendJson(res, 404, { error: "not_found" }); return; }
  if (html) sendHtml(res, detailPage(order, await csrf(database, req))); else sendJson(res, 200, order);
}
async function update(database: OrderManagementDatabase, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const type = req.headers["content-type"];
  if (typeof type !== "string" || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(type)) { sendJson(res, 400, { error: "invalid_request" }); return; }
  const body = rec(await readBody(req));
  if (!body || Object.keys(body).length !== 2 || !Object.hasOwn(body, "orderNumber") || !Object.hasOwn(body, "status") || !validOrderNumber(body.orderNumber) || typeof body.status !== "string" || !STATUSES.includes(body.status as Status)) { sendJson(res, 400, { error: "invalid_request" }); return; }
  const status = body.status as Status;
  const rows = await database.queryRows("UPDATE orders SET status = $1, updated_at = now() WHERE order_number = $2 AND status = ANY($3::text[]) RETURNING order_number", [status, body.orderNumber, STATUSES.filter((value) => NEXT[value].includes(status))]);
  if (rows.length) { sendJson(res, 200, { orderNumber: body.orderNumber, status }); return; }
  const existing = await database.queryRows("SELECT status FROM orders WHERE order_number = $1", [body.orderNumber]);
  sendJson(res, existing.length ? 409 : 404, { error: existing.length ? "invalid_transition" : "not_found" });
}
export function createOrderManagementRoutes(database: OrderManagementDatabase): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/admin/orders"), (_req, res) => list(database, res, true));
  routes.set(routeKey("GET", "/admin/orders/detail"), (req, res) => detail(database, req, res, true));
  routes.set(routeKey("GET", "/admin/api/orders"), (_req, res) => list(database, res, false));
  routes.set(routeKey("GET", "/admin/api/orders/detail"), (req, res) => detail(database, req, res, false));
  routes.set(routeKey("POST", "/admin/api/orders/status"), (req, res) => update(database, req, res));
  return routes;
}
export const orderStatusTransitions: Readonly<Record<Status, readonly Status[]>> = NEXT;
export const orderManagementValidation = { validOrderNumber, statuses: STATUSES };
