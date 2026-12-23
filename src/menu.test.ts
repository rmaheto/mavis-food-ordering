import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createMenuRoutes } from "./menu.ts";
import type { MenuDatabase } from "./menu.ts";
import { createApp, shutdown } from "./http.ts";

class FakeMenuDatabase implements MenuDatabase {
  enabled: boolean | undefined = true;
  failStatus = false;
  items = [{ id: 1, category_id: 1, name: "Soup", price_pence: 325, is_available: true, thumbnail_ref: null }];
  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    if (sql.includes("ordering_status")) {
      if (this.failStatus) throw new Error("status read failed");
      return this.enabled === undefined ? [] : [{ ordering_enabled: this.enabled }];
    }
    if (sql.startsWith("UPDATE settings")) { this.enabled = values[0] as boolean; return [{ id: true }]; }
    if (sql.startsWith("SELECT id, name, sort_order FROM categories")) return [{ id: 1, name: "Mains", sort_order: 0 }];
    if (sql.startsWith("SELECT m.id, m.category_id, m.name, m.price_pence")) return this.items;
    return [];
  }
}
async function start(database: MenuDatabase, protect = false) {
  const authorize = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    const path = (req.url ?? "").split("?")[0];
    if (!path?.startsWith("/admin/api/") || path === "/admin/api/sign-in") return true;
    if (req.headers.cookie !== "admin_session=ok") { res.writeHead(401); res.end(); return false; }
    if (req.method !== "GET" && req.headers["x-csrf-token"] !== "csrf") { res.writeHead(403); res.end(); return false; }
    return true;
  };
  const server = createApp(createMenuRoutes(database), protect ? authorize : undefined);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const adminHeaders = { cookie: "admin_session=ok", "x-csrf-token": "csrf" };

test("admin ordering switch requires an authenticated session and CSRF token and changes both states", async () => {
  const db = new FakeMenuDatabase(), { server, base } = await start(db, true);
  try {
    assert.equal((await fetch(`${base}/admin/api/ordering`)).status, 401);
    assert.equal((await fetch(`${base}/admin/api/ordering`, { headers: { cookie: "admin_session=ok" } })).status, 200);
    assert.equal((await fetch(`${base}/admin/api/ordering`, { method: "POST", headers: { ...adminHeaders, "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) })).status, 200);
    assert.equal(db.enabled, false);
    assert.equal((await fetch(`${base}/admin/api/ordering`, { headers: adminHeaders })).status, 200);
    assert.equal((await fetch(`${base}/admin/api/ordering`, { method: "POST", headers: { cookie: "admin_session=ok", "content-type": "application/json", "x-csrf-token": "wrong" }, body: JSON.stringify({ enabled: true }) })).status, 403);
    const resumed = await fetch(`${base}/admin/api/ordering`, { method: "POST", headers: { ...adminHeaders, "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
    assert.equal(resumed.status, 200);
    assert.equal(db.enabled, true);
  } finally { await shutdown(server); }
});

test("public menu remains visible with a clear banner and no ordering controls while off, and offers controls while on", async () => {
  const db = new FakeMenuDatabase(), { server, base } = await start(db);
  db.enabled = false;
  try {
    let page = await (await fetch(`${base}/menu`)).text();
    assert.match(page, /Soup/);
    assert.match(page, /New orders are currently unavailable/);
    assert.doesNotMatch(page, /class="add"|Add to cart|href="\/cart"/);
    db.enabled = true;
    page = await (await fetch(`${base}/menu`)).text();
    assert.match(page, /Soup/);
    assert.doesNotMatch(page, /New orders are currently unavailable/);
    assert.match(page, /class="add" data-id="1"/);
    assert.match(page, /Add to cart/);
  } finally { await shutdown(server); }
});

test("ordering status read failures and missing values fail closed on public menu and admin", async () => {
  const db = new FakeMenuDatabase(), { server, base } = await start(db);
  try {
    db.failStatus = true;
    const page = await (await fetch(`${base}/menu`)).text();
    assert.match(page, /Soup/);
    assert.match(page, /New orders are currently unavailable/);
    assert.doesNotMatch(page, /class="add"/);
    const admin = await (await fetch(`${base}/admin/api/ordering`)).json() as { enabled: boolean };
    assert.equal(admin.enabled, false);
    db.failStatus = false; db.enabled = undefined;
    const missing = await (await fetch(`${base}/menu`)).text();
    assert.match(missing, /New orders are currently unavailable/);
    assert.doesNotMatch(missing, /class="add"/);
  } finally { await shutdown(server); }
});

test("administrator page exposes a manual order acceptance control in the signed-in area", async () => {
  const { server, base } = await start(new FakeMenuDatabase());
  try {
    const html = await (await fetch(`${base}/admin`)).text();
    assert.match(html, /Order acceptance/);
    assert.match(html, /id="orderingToggle"/);
    assert.match(html, /Start accepting orders/);
    assert.match(html, /Pause new orders/);
    assert.match(html, /<div id="management" hidden>/);
  } finally { await shutdown(server); }
});
