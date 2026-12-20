import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createAdminAuth, createPasswordHash, hashSessionToken } from "./admin-auth.ts";
import type { AuthDatabase, PasswordDeriver } from "./admin-auth.ts";
import { createApp, defaultRoutes } from "./http.ts";
import { shutdown } from "./http.ts";
import type { Routes } from "./http.ts";

interface Attempt { count: number; last: number; lock: number | null; updated: number }
interface Session { id: number; csrf: string; expires: number }

class FakeAuthDatabase implements AuthDatabase {
  readonly admins: { id: number; email: string; password_hash: string; is_active: boolean }[] = [];
  readonly attempts = new Map<string, Attempt>();
  readonly sessions = new Map<string, Session>();
  readonly statements: { sql: string; values?: readonly unknown[] }[] = [];
  clock = Date.now();
  #nextId = 1;
  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    this.statements.push({ sql, values });
    if (sql.startsWith("SELECT failure_count")) {
      const value = this.attempts.get(String(values[0]));
      return value === undefined ? [] : [{ failure_count: value.count, last_failed_at: new Date(value.last), locked_until: value.lock === null ? null : new Date(value.lock) }];
    }
    if (sql.startsWith("SELECT id, password_hash")) {
      const admin = this.admins.find((item) => item.email.toLowerCase() === values[0]);
      return admin === undefined ? [] : [admin];
    }
    if (sql.startsWith("DELETE FROM admin_auth_attempts WHERE updated_at")) {
      for (const [email, attempt] of this.attempts) if (attempt.updated < this.clock - Number(values[0]) * 60 * 60 * 1000 && (attempt.lock === null || attempt.lock <= this.clock)) this.attempts.delete(email);
      return [];
    }
    if (sql.startsWith("INSERT INTO admin_auth_attempts")) {
      const email = String(values[0]); const old = this.attempts.get(email);
      const reset = old === undefined || old.last < this.clock - Number(values[1]) * 60 * 1000;
      const count = reset ? 1 : old.count + 1;
      this.attempts.set(email, { count, last: this.clock, lock: count >= 5 ? this.clock + 15 * 60 * 1000 : null, updated: this.clock });
      return [];
    }
    if (sql.startsWith("DELETE FROM admin_auth_attempts WHERE normalized_email")) { this.attempts.delete(String(values[0])); return []; }
    if (sql.startsWith("DELETE FROM admin_auth_sessions WHERE expires_at")) {
      for (const [hash, session] of this.sessions) if (session.expires <= this.clock) this.sessions.delete(hash);
      return [];
    }
    if (sql.startsWith("INSERT INTO admin_auth_sessions")) {
      this.sessions.set(String(values[0]), { id: Number(values[1]), csrf: String(values[2]), expires: (values[3] as Date).getTime() }); return [];
    }
    if (sql.startsWith("SELECT s.admin_id")) {
      const session = this.sessions.get(String(values[0]));
      if (session === undefined || session.expires <= this.clock || !this.admins.some((admin) => admin.id === session.id && admin.is_active)) return [];
      return [{ admin_id: session.id, csrf_token: session.csrf }];
    }
    if (sql.startsWith("DELETE FROM admin_auth_sessions WHERE token_hash")) { this.sessions.delete(String(values[0])); return [];
    }
    if (sql.startsWith("INSERT INTO admin_users")) {
      const email = String(values[0]);
      if (this.admins.some((admin) => admin.email.toLowerCase() === email.toLowerCase())) {
        if (sql.includes("ON CONFLICT (lower(email))")) return [];
        throw new Error("duplicate");
      }
      this.admins.push({ id: this.#nextId++, email, password_hash: String(values[1]), is_active: true });
      return sql.includes("RETURNING id") ? [{ id: this.#nextId - 1 }] : [];
    }
    throw new Error(`Unexpected statement: ${sql}`);
  }
}

async function start(db: FakeAuthDatabase, extra?: (routes: Routes) => void, derive?: PasswordDeriver) {
  const auth = createAdminAuth(db, () => db.clock, derive);
  const routes = defaultRoutes();
  for (const [key, handler] of auth.routes) routes.set(key, handler);
  routes.set("GET /admin/orders", (_req, res) => { res.writeHead(200); res.end("orders"); });
  extra?.(routes);
  const server = createApp(routes, auth.authorize);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}
async function addAdmin(db: FakeAuthDatabase, email = "Mavis@Example.com", password = "correct horse battery") {
  db.admins.push({ id: 1, email, password_hash: await createPasswordHash(password), is_active: true });
}
async function failedSignIn(base: string, email: string, password = "wrong") {
  return fetch(`${base}/admin/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
}

test("scrypt hashes use independent salts and are never plaintext", async () => {
  const first = await createPasswordHash("secret-password"); const second = await createPasswordHash("secret-password");
  assert.match(first, /^scrypt\$/); assert.notEqual(first, second); assert.ok(!first.includes("secret-password"));
});
test("failed sign-ins derive once for unknown and known administrator emails", async () => {
  const db = new FakeAuthDatabase(); await addAdmin(db); let derivations = 0;
  const derive: PasswordDeriver = async (_password, _salt, keyLength) => { derivations += 1; return Buffer.alloc(keyLength); };
  const { server, base } = await start(db, undefined, derive);
  try {
    assert.equal((await failedSignIn(base, "unknown@example.com")).status, 401); assert.equal(derivations, 1);
    assert.equal((await failedSignIn(base, "mavis@example.com")).status, 401); assert.equal(derivations, 2);
  } finally { await shutdown(server); }
});
test("admin path is refused before dispatch; sign-in failures are generic and email-keyed", async () => {
  const db = new FakeAuthDatabase(); const { server, base } = await start(db);
  try {
    const blocked = await fetch(`${base}/admin/orders`); assert.equal(blocked.status, 401);
    assert.deepEqual(await blocked.json(), { error: "authentication_failed" });
    assert.equal((await fetch(`${base}/admin/api/sign-in`, { method: "POST", body: "not json" })).status, 401);
    const result = await failedSignIn(base, "  Unknown@Example.com "); assert.equal(result.status, 401);
    assert.deepEqual(await result.json(), { error: "authentication_failed" });
    assert.deepEqual([...db.attempts.keys()], ["unknown@example.com"]);
    assert.ok(db.statements.every((statement) => Array.isArray(statement.values)));
    assert.ok(db.statements.every((statement) => !statement.sql.includes("peer") && !statement.sql.includes("address")));
  } finally { await shutdown(server); }
});
test("five normalized-email failures lock for 15 minutes; attempts restart after the lock period", async () => {
  const db = new FakeAuthDatabase(); const { server, base } = await start(db);
  try {
    for (let index = 1; index <= 5; index += 1) assert.equal((await failedSignIn(base, " USER@example.com ")).status, 401);
    const attempt = db.attempts.get("user@example.com"); assert.equal(attempt?.count, 5); assert.equal(attempt?.lock, db.clock + 15 * 60 * 1000);
    db.clock += 14 * 60 * 1000; await failedSignIn(base, "user@example.com"); assert.equal(db.attempts.get("user@example.com")?.count, 5);
    db.clock += 2 * 60 * 1000; await failedSignIn(base, "user@example.com");
    assert.equal(db.attempts.get("user@example.com")?.count, 1); assert.equal(db.attempts.get("user@example.com")?.lock, null);
  } finally { await shutdown(server); }
});
test("failure retention removes stale unlocked rows while preserving active locks", async () => {
  const db = new FakeAuthDatabase();
  db.attempts.set("stale@example.com", { count: 2, last: db.clock - 30 * 60 * 60 * 1000, lock: null, updated: db.clock - 25 * 60 * 60 * 1000 });
  db.attempts.set("locked@example.com", { count: 5, last: db.clock - 30 * 60 * 60 * 1000, lock: db.clock + 60_000, updated: db.clock - 25 * 60 * 60 * 1000 });
  const { server, base } = await start(db);
  try {
    await failedSignIn(base, "trigger@example.com"); assert.equal(db.attempts.has("stale@example.com"), false); assert.equal(db.attempts.has("locked@example.com"), true);
    assert.ok(db.statements.some(({ sql, values }) => sql.includes("updated_at < now()") && values?.[0] === 24));
  } finally { await shutdown(server); }
});
test("successful sign-in stores only session-token hash and requires CSRF for state changes", async () => {
  const db = new FakeAuthDatabase(); await addAdmin(db);
  db.sessions.set("expired", { id: 1, csrf: "old", expires: db.clock - 1 });
  db.attempts.set("mavis@example.com", { count: 2, last: db.clock, lock: null, updated: db.clock });
  const { server, base } = await start(db);
  try {
    const login = await fetch(`${base}/admin/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: " MAVIS@example.com ", password: "correct horse battery" }) });
    assert.equal(login.status, 200); const data = await login.json() as { csrfToken: string };
    const setCookie = login.headers.get("set-cookie") ?? "";
    for (const cookieAttribute of [/HttpOnly/, /Secure/, /SameSite=Strict/, /Path=\/admin/]) assert.match(setCookie, cookieAttribute);
    const token = /admin_session=([^;]+)/.exec(setCookie)?.[1]; assert.ok(token);
    assert.ok(!db.sessions.has(token)); assert.ok(db.sessions.has(hashSessionToken(token)));
    assert.equal(db.sessions.has("expired"), false); assert.equal(db.attempts.has("mavis@example.com"), false);
    const cookie = `admin_session=${token}`;
    assert.equal((await fetch(`${base}/admin/orders`, { headers: { cookie } })).status, 200);
    assert.equal((await fetch(`${base}/admin/api/sign-out`, { method: "POST", headers: { cookie } })).status, 403);
    assert.equal((await fetch(`${base}/admin/api/admins`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ email: "new@example.com", password: "long secure password" }) })).status, 403);
    const created = await fetch(`${base}/admin/api/admins`, { method: "POST", headers: { cookie, "x-csrf-token": data.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ email: " New@Example.com ", password: "long secure password" }) });
    assert.equal(created.status, 201); assert.equal(db.admins[1]?.email, "new@example.com"); assert.match(db.admins[1]?.password_hash ?? "", /^scrypt\$/);
    const duplicate = await fetch(`${base}/admin/api/admins`, { method: "POST", headers: { cookie, "x-csrf-token": data.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ email: " NEW@example.com ", password: "another long password" }) });
    assert.equal(duplicate.status, 409); assert.deepEqual(await duplicate.json(), { error: "conflict" }); assert.equal(db.admins.length, 2);
    const signedOut = await fetch(`${base}/admin/api/sign-out`, { method: "POST", headers: { cookie, "x-csrf-token": data.csrfToken } });
    assert.equal(signedOut.status, 200); assert.match(signedOut.headers.get("set-cookie") ?? "", /Max-Age=0/);
    assert.equal(db.sessions.has(hashSessionToken(token)), false); assert.equal((await fetch(`${base}/admin/orders`, { headers: { cookie } })).status, 401);
  } finally { await shutdown(server); }
});
test("unauthenticated administrator creation is refused", async () => {
  const db = new FakeAuthDatabase(); const { server, base } = await start(db);
  try {
    const response = await fetch(`${base}/admin/api/admins`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "public@example.com", password: "long secure password" }) });
    assert.equal(response.status, 401); assert.equal(db.admins.length, 0);
  } finally { await shutdown(server); }
});
test("admin JSON input rejects missing media type, unknown fields, invalid email and oversized bodies generically", async () => {
  const db = new FakeAuthDatabase();
  const { server, base } = await start(db);
  try {
    const inputs = [
      { headers: {}, body: JSON.stringify({ email: "valid@example.com", password: "secret" }) },
      { headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "valid@example.com", password: "secret", extra: "private" }) },
      { headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "not-an-email", password: "secret" }) },
      { headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "valid@example.com", password: "x".repeat(9000) }) },
    ];
    for (const input of inputs) {
      const response = await fetch(`${base}/admin/api/sign-in`, { method: "POST", headers: input.headers as Record<string, string>, body: input.body });
      assert.equal(response.status, 401);
      const text = await response.text(); assert.equal(text, '{"error":"authentication_failed"}');
    }
    assert.equal(db.statements.length, 0);
  } finally { await shutdown(server); }
});
test("authenticated admin creation rejects unexpected and invalid request fields", async () => {
  const db = new FakeAuthDatabase(); await addAdmin(db);
  const { server, base } = await start(db);
  try {
    const login = await fetch(`${base}/admin/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "mavis@example.com", password: "correct horse battery" }) });
    const csrf = (await login.json() as { csrfToken: string }).csrfToken;
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    for (const body of [
      { email: "new@example.com", password: "a long secure password", role: "superuser" },
      { email: "not-an-email", password: "a long secure password" },
      { email: "new@example.com", password: "short" },
    ]) {
      const response = await fetch(`${base}/admin/api/admins`, { method: "POST", headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(response.status, 400); assert.deepEqual(await response.json(), { error: "invalid_request" });
    }
    assert.equal(db.admins.length, 1);
    assert.equal(db.statements.filter((entry) => entry.sql.startsWith("INSERT INTO admin_users")).length, 0);
  } finally { await shutdown(server); }
});
