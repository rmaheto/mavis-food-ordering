import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

const SCRYPT_N = 1 << 14;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SESSION_MS = 8 * 60 * 60 * 1000;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;
const ATTEMPT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DUMMY_HASH = `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${"00".repeat(16)}$${"00".repeat(KEY_LENGTH)}`;

export interface AuthDatabase {
  queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}

export interface AuthenticatedAdmin {
  readonly id: string;
  readonly email: string;
}

export interface SignInResult {
  readonly sessionToken: string;
  readonly admin: AuthenticatedAdmin & { readonly csrfToken: string };
  readonly expiresAt: Date;
}

function deriveKey(
  password: string,
  salt: Buffer,
  keyLength: number,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function normalizeEmail(email: string): string { return email.trim().toLowerCase(); }

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await deriveKey(password, salt, KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4] ?? "";
  const keyHex = parts[5] ?? "";
  if (n !== SCRYPT_N || r !== SCRYPT_R || p !== SCRYPT_P || !/^[a-f0-9]{32}$/.test(saltHex) || !/^[a-f0-9]{128}$/.test(keyHex)) return false;
  const expected = Buffer.from(keyHex, "hex");
  try {
    const actual = await deriveKey(password, Buffer.from(saltHex, "hex"), expected.length, { N: n, r, p });
    return timingSafeEqual(actual, expected);
  } catch { return false; }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

export class AdminAuth {
  readonly #db: AuthDatabase;
  readonly #now: () => Date;
  constructor(db: AuthDatabase, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
  }

  async signIn(email: string, password: string, _peer: string): Promise<SignInResult | null> {
    const identity = normalizeEmail(email);
    if (identity.length === 0 || identity.length > 320 || password.length > 1024) return null;
    const key = `email:${identity}`;
    const limited = await this.#db.queryRows(
      "SELECT 1 FROM admin_auth_attempts WHERE attempt_key = $1 AND locked_until > $2 LIMIT 1", [key, this.#now()],
    );
    if (limited.length > 0) return null;
    const rows = await this.#db.queryRows(
      "SELECT id, email, password_hash, is_active FROM admin_users WHERE lower(email) = $1 LIMIT 1", [identity],
    );
    const user = asRecord(rows[0]);
    const stored = typeof user?.password_hash === "string" ? user.password_hash : DUMMY_HASH;
    const valid = await verifyPassword(password, stored);
    if (!user || user.is_active !== true || !valid) {
      await this.#db.queryRows(
        `DELETE FROM admin_auth_attempts
         WHERE updated_at < now() - ($1 * interval '1 millisecond')
           AND (locked_until IS NULL OR locked_until <= now())`, [ATTEMPT_RETENTION_MS],
      );
      await this.#db.queryRows(
        `INSERT INTO admin_auth_attempts (attempt_key, failures, locked_until, updated_at)
         VALUES ($1, 1, NULL, now())
         ON CONFLICT (attempt_key) DO UPDATE SET
           failures = CASE WHEN admin_auth_attempts.updated_at < now() - ($4 * interval '1 millisecond') THEN 1 ELSE admin_auth_attempts.failures + 1 END,
           locked_until = CASE WHEN (CASE WHEN admin_auth_attempts.updated_at < now() - ($4 * interval '1 millisecond') THEN 1 ELSE admin_auth_attempts.failures + 1 END) >= $2 THEN now() + ($3 * interval '1 millisecond') ELSE NULL END,
           updated_at = now()`, [key, MAX_FAILURES, LOCK_MS, LOCK_MS],
      );
      return null;
    }
    await this.#db.queryRows("DELETE FROM admin_auth_attempts WHERE attempt_key = $1", [key]);
    await this.#db.queryRows("DELETE FROM admin_sessions WHERE expires_at <= $1", [this.#now()]);
    const sessionToken = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const expiresAt = new Date(this.#now().getTime() + SESSION_MS);
    await this.#db.queryRows(
      "INSERT INTO admin_sessions (admin_user_id, token_hash, csrf_hash, expires_at) VALUES ($1, $2, $3, $4)",
      [user.id, digest(sessionToken), digest(csrfToken), expiresAt],
    );
    return { sessionToken, admin: { id: String(user.id), email: String(user.email), csrfToken }, expiresAt };
  }

  async authenticate(token: string | undefined): Promise<AuthenticatedAdmin | null> {
    // Use a non-matching digest for absent cookies, so every admin-namespace
    // request performs the same persisted session lookup before being refused.
    if (token !== undefined && token.length > 256) return null;
    const rows = await this.#db.queryRows(
      `SELECT u.id, u.email FROM admin_sessions s JOIN admin_users u ON u.id = s.admin_user_id
       WHERE s.token_hash = $1 AND s.expires_at > $2 AND u.is_active = true`, [digest(token ?? ""), this.#now()],
    );
    const row = asRecord(rows[0]);
    return row ? { id: String(row.id), email: String(row.email) } : null;
  }

  async csrfValid(token: string | undefined, supplied: string | undefined): Promise<boolean> {
    if (!token || !supplied) return false;
    const rows = await this.#db.queryRows(
      "SELECT csrf_hash FROM admin_sessions WHERE token_hash = $1 AND expires_at > $2", [digest(token), this.#now()],
    );
    const stored = asRecord(rows[0])?.csrf_hash;
    if (typeof stored !== "string" || !/^[a-f0-9]{64}$/.test(stored)) return false;
    return timingSafeEqual(Buffer.from(stored, "hex"), Buffer.from(digest(supplied), "hex"));
  }

  async signOut(token: string | undefined): Promise<void> {
    if (token) await this.#db.queryRows("DELETE FROM admin_sessions WHERE token_hash = $1", [digest(token)]);
  }

  async createAdmin(email: string, password: string): Promise<boolean> {
    const normalized = normalizeEmail(email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) || normalized.length > 320 || password.length < 12 || password.length > 1024) return false;
    const encoded = await hashPassword(password);
    try {
      await this.#db.queryRows("INSERT INTO admin_users (email, password_hash) VALUES ($1, $2) RETURNING id", [normalized, encoded]);
      return true;
    } catch { return false; }
  }
}

export const ADMIN_SESSION_COOKIE = "admin_session";
export const ADMIN_SESSION_COOKIE_OPTIONS = "Path=/admin; HttpOnly; Secure; SameSite=Strict";
