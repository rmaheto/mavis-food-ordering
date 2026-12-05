import test from "node:test";
import assert from "node:assert/strict";
import { AdminAuth } from "./admin-auth.ts";
import type { AuthDatabase } from "./admin-auth.ts";

class FakeDatabase implements AuthDatabase {
  user: { id: number; email: string; password_hash: string; is_active: boolean } | undefined;
  sessions = new Map<string, { id: number; csrf_hash: string; expires_at: Date }>();
  attempts = new Map<string, number>();
  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    if (sql.includes("FROM admin_auth_attempts") && sql.startsWith("SELECT")) {
      const keys = values[0] as string[];
      return keys.some((key) => (this.attempts.get(key) ?? 0) >= 5) ? [{}] : [];
    }
    if (sql.includes("FROM admin_users WHERE lower(email)")) {
      return this.user && this.user.email.toLowerCase() === values[0]
        ? [{ ...this.user }]
        : [];
    }
    if (sql.startsWith("INSERT INTO admin_auth_attempts")) {
      const key = values[0] as string;
      this.attempts.set(key, (this.attempts.get(key) ?? 0) + 1);
      return [];
    }
    if (sql.startsWith("DELETE FROM admin_auth_attempts")) {
      for (const key of values[0] as string[]) this.attempts.delete(key);
      return [];
    }
    if (sql.startsWith("INSERT INTO admin_sessions")) {
      this.sessions.set(values[1] as string, {
        id: Number(values[0]),
        csrf_hash: values[2] as string,
        expires_at: values[3] as Date,
      });
      return [];
    }
    if (sql.includes("JOIN admin_users")) {
      const session = this.sessions.get(values[0] as string);
      return session && session.expires_at > (values[1] as Date) && this.user?.is_active
        ? [{ id: session.id, email: this.user.email, csrf_hash: session.csrf_hash }]
        : [];
    }
    if (sql.startsWith("SELECT csrf_hash")) {
      const session = this.sessions.get(values[0] as string);
      return session && session.expires_at > (values[1] as Date) ? [{ csrf_hash: session.csrf_hash }] : [];
    }
    if (sql.startsWith("DELETE FROM admin_sessions")) {
      this.sessions.delete(values[0] as string);
      return [];
    }
    if (sql.startsWith("INSERT INTO admin_users")) {
      if (this.user?.email.toLowerCase() === values[0]) throw new Error("duplicate");
      this.user = { id: 1, email: values[0] as string, password_hash: values[1] as string, is_active: true };
      return [{ id: 1 }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  }
}

test("admin passwords are salted hashes and sign-in creates a hashed-token session", async () => {
  const db = new FakeDatabase();
  const auth = new AdminAuth(db);
  assert.equal(await auth.createAdmin("Root@example.com", "a-very-long-admin-password"), true);
  assert.ok(db.user?.password_hash.startsWith("scrypt$"));
  assert.ok(!db.user?.password_hash.includes("a-very-long-admin-password"));
  const result = await auth.signIn(" ROOT@example.com ", "a-very-long-admin-password", "127.0.0.1");
  assert.ok(result);
  assert.notEqual(result.sessionToken, [...db.sessions.keys()][0]);
  assert.equal((await auth.authenticate(result.sessionToken))?.email, "root@example.com");
  assert.equal(await auth.csrfValid(result.sessionToken, result.admin.csrfToken), true);
  assert.equal(await auth.csrfValid(result.sessionToken, "wrong"), false);
});

test("failed attempts are rate-limited by normalized identity and peer", async () => {
  const db = new FakeDatabase();
  const auth = new AdminAuth(db);
  await auth.createAdmin("admin@example.com", "a-very-long-admin-password");
  for (let i = 0; i < 5; i += 1) {
    assert.equal(await auth.signIn("ADMIN@example.com", "wrong-password", "192.0.2.1"), null);
  }
  assert.equal(await auth.signIn("admin@example.com", "a-very-long-admin-password", "192.0.2.1"), null);
  assert.equal(await auth.signIn("admin@example.com", "a-very-long-admin-password", "192.0.2.2"), null);
});

test("expired sessions and sign-out are rejected", async () => {
  const db = new FakeDatabase();
  let current = new Date("2026-01-01T00:00:00Z");
  const auth = new AdminAuth(db, { now: () => current });
  await auth.createAdmin("admin@example.com", "a-very-long-admin-password");
  const signedIn = await auth.signIn("admin@example.com", "a-very-long-admin-password", "198.51.100.1");
  assert.ok(signedIn);
  assert.ok(await auth.authenticate(signedIn.sessionToken));
  current = new Date(signedIn.expiresAt.getTime() + 1);
  assert.equal(await auth.authenticate(signedIn.sessionToken), null);
  await auth.signOut(signedIn.sessionToken);
  assert.equal(db.sessions.size, 0);
});

test("invalid and duplicate administrator creation is refused", async () => {
  const db = new FakeDatabase();
  const auth = new AdminAuth(db);
  assert.equal(await auth.createAdmin("not-an-email", "a-very-long-admin-password"), false);
  assert.equal(await auth.createAdmin("admin@example.com", "short"), false);
  assert.equal(await auth.createAdmin("admin@example.com", "a-very-long-admin-password"), true);
  assert.equal(await auth.createAdmin("ADMIN@example.com", "another-long-password"), false);
});
