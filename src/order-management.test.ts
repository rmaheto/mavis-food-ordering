import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createAdminAuth } from "./admin-auth.ts";
import { createApp, shutdown } from "./http.ts";
import { createOrderManagementRoutes, orderManagementValidation, orderStatusTransitions, readOrderDetail } from "./order-management.ts";
import type { OrderManagementDatabase } from "./order-management.ts";

const order = { id: "7", order_number: "MV-ABC123", status: "Pending Acceptance", customer_name: "Alex <Customer>", customer_phone: "+44 7000 000000", customer_email: null, fulfilment_method: "delivery", delivery_address_line: "1 Main Street", delivery_town_city: "London", delivery_postcode: "N1 1AA", instructions: "Leave by door", total_pence: 1250, created_at: new Date("2025-01-02T03:04:05.000Z") };
const snapshot = [{ item_name: "Old recipe", unit_price_pence: 625, quantity: 2 }];
function databaseHarness() {
  const calls: { sql: string; values: readonly unknown[] }[] = [];
  let status = order.status;
  const db: OrderManagementDatabase = { queryRows: async (sql, values = []) => {
    calls.push({ sql, values });
    if (sql.includes("SELECT s.admin_id")) return [{ admin_id: 1, csrf_token: "valid-csrf" }];
    if (sql.includes("SELECT csrf_token FROM admin_auth_sessions")) return [{ csrf_token: "valid-csrf" }];
    if (sql.startsWith("SELECT order_number, status")) return [{ order_number: order.order_number, status, customer_name: order.customer_name, total_pence: order.total_pence, fulfilment_method: order.fulfilment_method, created_at: order.created_at }];
    if (sql.startsWith("SELECT id, order_number")) return values[0] === order.order_number ? [{ ...order, status }] : [];
    if (sql.startsWith("SELECT item_name")) return snapshot;
    if (sql.startsWith("UPDATE orders")) {
      if (values[1] !== order.order_number) return [];
      const allowed = values[2] as string[];
      if (allowed.includes(status)) { status = String(values[0]); return [{ order_number: order.order_number }]; }
      return [];
    }
    if (sql.startsWith("SELECT status FROM orders")) return values[0] === order.order_number ? [{ status }] : [];
    return [];
  } };
  return { db, calls, status: () => status };
}
function start(db: OrderManagementDatabase) {
  const auth = createAdminAuth({ queryRows: db.queryRows.bind(db) });
  const server = createApp(createOrderManagementRoutes(db), auth.authorize);
  return new Promise<{ server: ReturnType<typeof createApp>; port: number }>((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port })));
}
function request(port: number, path: string, method = "GET", body?: string, authenticated = true, csrf = true): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (authenticated) headers.cookie = `admin_session=${"a".repeat(32)}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    if (csrf && method !== "GET") headers["x-csrf-token"] = "valid-csrf";
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    if (body !== undefined) req.end(body); else req.end();
  });
}
async function serve<T>(db: OrderManagementDatabase, action: (port: number) => Promise<T>): Promise<T> {
  const { server, port } = await start(db);
  try { return await action(port); } finally { await shutdown(server); }
}

test("list API orders pending acceptance first and HTML makes pending orders stand out", async () => {
  const { db, calls } = databaseHarness();
  const result = await serve(db, async (port) => ({ json: await request(port, "/admin/api/orders"), html: await request(port, "/admin/orders") }));
  assert.equal(result.json.status, 200);
  assert.equal(JSON.parse(result.json.body).orders[0].status, "Pending Acceptance");
  assert.match(result.html.body, /class="group pending"/);
  assert.match(result.html.body, /Pending Acceptance/);
  assert.equal(calls.some((call) => /ORDER BY CASE status/.test(call.sql)), true);
  assert.equal(result.json.headers["cache-control"], "no-store");
});

test("list and detail routes reject unauthenticated access", async () => {
  const { db } = databaseHarness();
  await serve(db, async (port) => {
    assert.equal((await request(port, "/admin/api/orders", "GET", undefined, false)).status, 401);
    assert.equal((await request(port, "/admin/orders/detail?orderNumber=MV-ABC123", "GET", undefined, false)).status, 401);
  });
});

test("detail uses saved line snapshots and renders customer and fulfilment details safely", async () => {
  const { db, calls } = databaseHarness();
  const detail = await readOrderDetail(db, order.order_number);
  assert.equal(detail?.customerName, order.customer_name);
  assert.deepEqual(detail?.items, [{ name: "Old recipe", quantity: 2, unitPricePence: 625, lineTotalPence: 1250 }]);
  assert.equal(calls.some((call) => call.sql.includes("menu_items")), false);
  const response = await serve(db, (port) => request(port, "/admin/orders/detail?orderNumber=MV-ABC123"));
  assert.equal(response.status, 200);
  assert.match(response.body, /Alex &lt;Customer&gt;/);
  assert.match(response.body, /\+44 7000 000000/);
  assert.match(response.body, /Old recipe/);
  assert.match(response.body, /1 Main Street, London, N1 1AA/);
  assert.match(response.body, /Leave by door/);
  assert.match(response.body, /valid-csrf/);
});

test("detail validates query and returns JSON snapshot data", async () => {
  const { db } = databaseHarness();
  await serve(db, async (port) => {
    assert.equal((await request(port, "/admin/api/orders/detail")).status, 400);
    assert.equal((await request(port, "/admin/api/orders/detail?orderNumber=a&extra=b")).status, 400);
    const response = await request(port, "/admin/api/orders/detail?orderNumber=MV-ABC123");
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).items[0].unitPricePence, 625);
  });
});

test("allowed status transitions are conditional; stale, invalid, and missing updates fail", async () => {
  const { db, status } = databaseHarness();
  await serve(db, async (port) => {
    const accepted = await request(port, "/admin/api/orders/status", "POST", JSON.stringify({ orderNumber: order.order_number, status: "Confirmed" }));
    assert.equal(accepted.status, 200);
    assert.equal(status(), "Confirmed");
    assert.equal((await request(port, "/admin/api/orders/status", "POST", JSON.stringify({ orderNumber: order.order_number, status: "Completed" }))).status, 409);
    assert.equal((await request(port, "/admin/api/orders/status", "POST", JSON.stringify({ orderNumber: order.order_number, status: "Unknown" }))).status, 400);
    assert.equal((await request(port, "/admin/api/orders/status", "POST", JSON.stringify({ orderNumber: "missing", status: "Confirmed" }))).status, 404);
  });
  assert.deepEqual(orderStatusTransitions["Pending Acceptance"], ["Confirmed", "Declined"]);
});

test("state changes require CSRF and malformed bodies do not issue updates", async () => {
  const { db, calls } = databaseHarness();
  await serve(db, async (port) => {
    const body = JSON.stringify({ orderNumber: order.order_number, status: "Declined" });
    assert.equal((await request(port, "/admin/api/orders/status", "POST", body, true, false)).status, 403);
    assert.equal((await request(port, "/admin/api/orders/status", "POST", "{", true, true)).status, 400);
    assert.equal((await request(port, "/admin/api/orders/status", "POST", JSON.stringify({ orderNumber: " ", status: "Confirmed" }))).status, 400);
  });
  assert.equal(calls.some((call) => call.sql.startsWith("UPDATE orders")), false);
});

test("status transition set and order number validation match the defined workflow", () => {
  assert.equal(orderManagementValidation.validOrderNumber("MV-ABC"), true);
  assert.equal(orderManagementValidation.validOrderNumber(" "), false);
  assert.deepEqual(orderManagementValidation.statuses, ["Pending Acceptance", "Confirmed", "Preparing", "Ready", "Completed", "Declined"]);
  assert.deepEqual(orderStatusTransitions.Ready, ["Completed"]);
});

test("order numbers wrap and detail items table has a scroll container", async () => {
  const { db } = databaseHarness();
  const result = await serve(db, async (port) => ({
    detail: await request(port, "/admin/orders/detail?orderNumber=MV-ABC123"),
    list: await request(port, "/admin/orders"),
  }));
  assert.equal(result.detail.status, 200);
  assert.match(result.detail.body, /h1,\.group li\{[^}]*overflow-wrap:anywhere/);
  assert.match(result.detail.body, /class="table-scroll"><table>/);
  assert.match(result.list.body, /h1,\.group li\{[^}]*overflow-wrap:anywhere/);
});
