import test from "node:test";
import assert from "node:assert/strict";
import { AdminAuth } from "./admin-auth.ts";
import type { AuthDatabase } from "./admin-auth.ts";

interface Attempt {
  failures: number;
  updatedAt: Date;
  lockedUntil: Date | null;
}

class FakeDatabase implements AuthDatabase {
  user: { id: number; email: string; password_hash: string; is_active: boolean } | undefined;
  sessions = new Map<string, { id: number; csrf_hash: string; expires_at: Date }>();
  attempts = new Map<string, Attempt>();
  now = new Date("2026-01-01T00:00:00Z");

  async queryRows(sql: string, values: readonly unknown[] = []): Promise<unknown[]> {
    if (sql.includes("FROM admin_auth_attempts") && sql.startsWith("SELECT")) {
      const attempt = this.attempts.get(values[0] as string);
      return attempt?.lockedUntil && attempt.lockedUntil > (values[1] as Date) ? [{}] : [];
    }
    if (sql.includes("FROM admin_users WHERE lower(email)")) {
      return this.user && this.user.email.toLowerCase() === values[0]
        ? [{ ...this.user }]
        : [];
    }
    if (sql.startsWith("DELETE FROM admin_auth_attempts") && sql.includes("updated_at")) {
      const retentionMs = Number(values[0]);
      for (const [key, attempt] of this.attempts) {
        const activeLock = attempt.lockedUntil !== null && attempt.lockedUntil > this.now;
        if (attempt.updatedAt.getTime() < this.now.getTime() - retentionMs && !activeLock) this.attempts.delete(key);
      }
      return [];
    }
    if (sql.startsWith("INSERT INTO admin_auth_attempts")) {
      const [key, threshold, lockMs, resetMs] = values as [string, number, number, number];
      const previous = this.attempts.get(key);
      const failures = previous && previous.updatedAt.getTime() >= this.now.getTime() - resetMs
        ? previous.failures + 1
        : 1;
      this.attempts.set(key, {
        failures,
        updatedAt: new Date(this.now),
        lockedUntil: failures >= threshold ? new Date(this.now.getTime() + lockMs) : null,
      });
      return [];
    }
    if (sql.startsWith("DELETE FROM admin_auth_attempts")) {
      this.attempts.delete(values[0] as string);
      return [];
    }
    if (sql.startsWith("DELETE FROM admin_sessions WHERE expires_at")) {
      const now = values[0] as Date;
      for (const [token, session] of this.sessions) {
        if (session.expires_at <= now) this.sessions.delete(token);
      }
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
    if (sql.startsWith("DELETE FROM admin_sessions WHERE token_hash")) {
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

function authFor(db: FakeDatabase): AdminAuth {
  return new AdminAuth(db, { now: () => new Date(db.now) });
}

test("admin passwords are salted hashes and sign-in creates a hashed-token session", async () => {
  const db = new FakeDatabase();
  const auth = authFor(db);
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

test("failed attempts are limited by normalized email only, independently of peer address", async () => {
  const db = new FakeDatabase();
  const auth = authFor(db);
  await auth.createAdmin("admin@example.com", "a-very-long-admin-password");
  await auth.createAdmin("other@example.com", "another-long-admin-password");
  for (let i = 0; i < 5; i += 1) {
    assert.equal(await auth.signIn("ADMIN@example.com", "wrong-password", "192.0.2.1"), null);
  }
  assert.equal(await auth.signIn("admin@example.com", "a-very-long-admin-password", "192.0.2.2"), null);
  assert.ok(await auth.signIn("other@example.com", "another-long-admin-password", "192.0.2.1"));
});

test("failed sign-ins prune stale unlocked attempts but retain active locks", async () => {
  const db = new FakeDatabase();
  const auth = authFor(db);
  await auth.createAdmin("admin@example.com", "a-very-long-admin-password");
  db.attempts.set("email:stale@example.com", {
    failures: 2, updatedAt: new Date(db.now.getTime() - 25 * 60 * 60 * 1000), lockedUntil: null,
  });
  db.attempts.set("email:locked@example.com", {
    failures: 5, updatedAt: new Date(db.now.getTime() - 25 * 60 * 60 * 1000),
    lockedUntil: new Date(db.now.getTime() + 60 * 1000),
  });
  await auth.signIn("admin@example.com", "wrong-password", "192.0.2.1");
  assert.equal(db.attempts.has("email:stale@example.com"), false);
  assert.equal(db.attempts.has("email:locked@example.com"), true);
  assert.equal(db.attempts.get("email:admin@example.com")?.failures, 1);
});

test("failure count restarts when the previous failure is older than the lock period", async () => {
  const db = new FakeDatabase();
  const auth = authFor(db);
  await auth.createAdmin("admin@example.com", "a-very-long-admin-password");
  db.attempts.set("email:admin@example.com", {
    failures: 4,
    updatedAt: new Date(db.now.getTime() - 16 * 60 * 1000),
    lockedUntil: null,
  });
  await auth.signIn("admin@example.com", "wrong-password", "192.0.2.1");
  assert.equal(db.attempts.get("email:admin@example.com")?.failures, 1);
  assert.equal(db.attempts.get("email:admin@example.com")?.lockedUntil, null);
});

test("successful sign-in removes expired sessions", async () => {
  const db = new FakeDatabase();
  const auth = authFor(db);
  await auth.createAdmin("admin@example.com", "a-very-long-admin-password");
  db.sessions.set("expired-token-hash", { id: 1, csrf_hash: "x", expires_at: new Date(db.now.getTime() - 1) });
  db.sessions.set("live-token-hash", { id: 1, csrf_hash: "x", expires_at: new Date(db.now.getTime() + 60_000) });
  assert.ok(await auth.signIn("admin@example.com", "a-very-long-admin-password", "198.51.100.1"));
  assert.equal(db.sessions.has("expired-token-hash"), false);
  assert.equal(db.sessions.has("live-token-hash"), true);
});

test("expired sessions and sign-out are rejected", async () => {
  const db = new FakeDatabase();
  const auth = authFor(db);
  await auth.createAdmin("admin@example.com", "a-very-long-admin-password");
  const signedIn = await auth.signIn("admin@example.com", "a-very-long-admin-password", "198.51.100.1");
  assert.ok(signedIn);
  assert.ok(await auth.authenticate(signedIn.sessionToken));
  db.now = new Date(signedIn.expiresAt.getTime() + 1);
  assert.equal(await auth.authenticate(signedIn.sessionToken), null);
  await auth.signOut(signedIn.sessionToken);
  assert.equal(db.sessions.size, 0);
});

test("invalid and duplicate administrator creation is refused", async () => {
  const db = new FakeDatabase();
  const auth = authFor(db);
  assert.equal(await auth.createAdmin("not-an-email", "a-very-long-admin-password"), false);
  assert.equal(await auth.createAdmin("admin@example.com", "short"), false);
  assert.equal(await auth.createAdmin("admin@example.com", "a-very-long-admin-password"), true);
  assert.equal(await auth.createAdmin("ADMIN@example.com", "another-long-password"), false);
});
