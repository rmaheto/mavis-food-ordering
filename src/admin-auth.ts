import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Handler, Routes } from "./http.ts";

const scrypt = promisify(scryptCallback);
const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;
const LOCK_MINUTES = 15;
const ATTEMPT_RETENTION_HOURS = 24;
const SESSION_COOKIE = "admin_session";
const SIGN_IN_PATH = "/admin/api/sign-in";
const GENERIC_FAILURE = { error: "authentication_failed" };
const DUMMY_SALT = Buffer.from("4d3c2b1a0f9e8d7c6b5a493827161504", "hex");
const DUMMY_KEY = Buffer.from("9f2d5c7a1b3e4f608192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8", "hex");

export type PasswordDeriver = (password: string, salt: Buffer, keyLength: number) => Promise<Buffer>;
const derivePassword: PasswordDeriver = async (password, salt, keyLength) => await scrypt(password, salt, keyLength) as Buffer;

export interface AuthDatabase { queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]> }
export interface AdminAuth { readonly routes: Routes; authorize(req: IncomingMessage, res: ServerResponse): Promise<boolean> }

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function exactKeys(body: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(body);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(body, key));
}
function normalizeEmail(email: string): string { return email.trim().toLowerCase(); }
export function hashSessionToken(token: string): string { return createHash("sha256").update(token).digest("hex"); }

export async function createPasswordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64) as Buffer;
  return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

async function verifyPassword(password: string, encoded: unknown, derive: PasswordDeriver): Promise<boolean> {
  let salt: Buffer | undefined;
  let expected: Buffer | undefined;
  if (typeof encoded === "string") {
    const pieces = encoded.split("$");
    if (pieces.length === 3 && pieces[0] === "scrypt") {
      const saltText = pieces[1] ?? "";
      const expectedText = pieces[2] ?? "";
      try {
        const parsedSalt = Buffer.from(saltText, "base64url");
        const parsedExpected = Buffer.from(expectedText, "base64url");
        if (/^[A-Za-z0-9_-]+$/.test(saltText) && /^[A-Za-z0-9_-]+$/.test(expectedText)
          && parsedSalt.length === 16 && parsedExpected.length === 64
          && parsedSalt.toString("base64url") === saltText && parsedExpected.toString("base64url") === expectedText) {
          salt = parsedSalt;
          expected = parsedExpected;
        }
      } catch { /* Invalid encodings use the same dummy derivation as a missing hash. */ }
    }
  }
  if (salt === undefined || expected === undefined) {
    try {
      const actual = await derive(password, DUMMY_SALT, DUMMY_KEY.length);
      if (actual.length === DUMMY_KEY.length) timingSafeEqual(actual, DUMMY_KEY);
    } catch { /* A derivation failure still results in the generic authentication failure. */ }
    return false;
  }
  try {
    const actual = await derive(password, salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}

function cookieValue(req: IncomingMessage): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== "string") return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0 || part.slice(0, index).trim() !== SESSION_COOKIE) continue;
    const value = part.slice(index + 1).trim();
    return value.length > 0 && value.length <= 256 ? value : undefined;
  }
  return undefined;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const contentType = req.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType.trim())) return undefined;
  const declaredLength = req.headers["content-length"];
  if (declaredLength !== undefined && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > 8192)) return undefined;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    length += bytes.length;
    if (length > 8192) return undefined;
    chunks.push(bytes);
  }
  try { return asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
  catch { return undefined; }
}
function validEmail(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized);
}
function changing(method: string | undefined): boolean { return method !== "GET" && method !== "HEAD" && method !== "OPTIONS"; }

export function createAdminAuth(database: AuthDatabase, now: () => number = Date.now, derive: PasswordDeriver = derivePassword): AdminAuth {
  const routes: Routes = new Map();
  const signIn: Handler = async (req, res) => {
    const body = await readJson(req);
    if (body === undefined || !exactKeys(body, ["email", "password"]) || !validEmail(body["email"])
      || typeof body["password"] !== "string" || body["password"].length === 0 || body["password"].length > 1024) {
      sendJson(res, 401, GENERIC_FAILURE); return;
    }
    const email = normalizeEmail(body["email"]);
    const [attemptValue] = await database.queryRows(
      "SELECT failure_count, last_failed_at, locked_until FROM admin_auth_attempts WHERE normalized_email = $1", [email],
    );
    const attempt = asRecord(attemptValue);
    const until = attempt?.["locked_until"];
    const locked = until instanceof Date && until.getTime() > now();
    const [adminValue] = await database.queryRows("SELECT id, password_hash, is_active FROM admin_users WHERE lower(email) = $1", [email]);
    const admin = asRecord(adminValue);
    const correct = await verifyPassword(body["password"], admin?.["password_hash"], derive);
    if (locked || admin === undefined || admin["is_active"] !== true || !correct) {
      await database.queryRows(
        "DELETE FROM admin_auth_attempts WHERE updated_at < now() - ($1 * interval '1 hour') AND (locked_until IS NULL OR locked_until <= now())", [ATTEMPT_RETENTION_HOURS],
      );
      if (!locked) await database.queryRows(
        "INSERT INTO admin_auth_attempts (normalized_email, failure_count, last_failed_at, locked_until, updated_at) VALUES ($1, 1, now(), NULL, now()) ON CONFLICT (normalized_email) DO UPDATE SET failure_count = CASE WHEN admin_auth_attempts.last_failed_at < now() - ($2 * interval '1 minute') THEN 1 ELSE admin_auth_attempts.failure_count + 1 END, last_failed_at = now(), locked_until = CASE WHEN (CASE WHEN admin_auth_attempts.last_failed_at < now() - ($2 * interval '1 minute') THEN 1 ELSE admin_auth_attempts.failure_count + 1 END) >= 5 THEN now() + ($2 * interval '1 minute') ELSE NULL END, updated_at = now()", [email, LOCK_MINUTES],
      );
      sendJson(res, 401, GENERIC_FAILURE); return;
    }
    await database.queryRows("DELETE FROM admin_auth_attempts WHERE normalized_email = $1", [email]);
    await database.queryRows("DELETE FROM admin_auth_sessions WHERE expires_at <= now()", []);
    const token = randomBytes(32).toString("base64url");
    const csrf = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now() + SESSION_LIFETIME_MS);
    await database.queryRows("INSERT INTO admin_auth_sessions (token_hash, admin_id, csrf_token, expires_at) VALUES ($1, $2, $3, $4)", [hashSessionToken(token), admin["id"], csrf, expiresAt]);
    sendJson(res, 200, { csrfToken: csrf }, {
      "set-cookie": `${SESSION_COOKIE}=${token}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_LIFETIME_MS / 1000}`,
    });
  };
  const signOut: Handler = async (req, res) => {
    const token = cookieValue(req);
    if (token !== undefined) await database.queryRows("DELETE FROM admin_auth_sessions WHERE token_hash = $1", [hashSessionToken(token)]);
    sendJson(res, 200, { status: "signed_out" }, { "set-cookie": `${SESSION_COOKIE}=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
  };
  const createAdmin: Handler = async (req, res) => {
    const body = await readJson(req);
    if (body === undefined || !exactKeys(body, ["email", "password"]) || !validEmail(body["email"])
      || typeof body["password"] !== "string" || body["password"].length < 12 || body["password"].length > 1024) {
      sendJson(res, 400, { error: "invalid_request" }); return;
    }
    const email = normalizeEmail(body["email"]);
    const passwordHash = await createPasswordHash(body["password"]);
    const inserted = await database.queryRows("INSERT INTO admin_users (email, password_hash) VALUES ($1, $2) ON CONFLICT (lower(email)) DO NOTHING RETURNING id", [email, passwordHash]);
    if (inserted.length === 0) { sendJson(res, 409, { error: "conflict" }); return; }
    sendJson(res, 201, { status: "created" });
  };
  routes.set(routeKey("POST", SIGN_IN_PATH), signIn);
  routes.set(routeKey("POST", "/admin/api/sign-out"), signOut);
  routes.set(routeKey("POST", "/admin/api/admins"), createAdmin);

  const authorize = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path === SIGN_IN_PATH || !(path === "/admin" || path.startsWith("/admin/"))) return true;
    const token = cookieValue(req);
    if (token === undefined) { sendJson(res, 401, GENERIC_FAILURE); return false; }
    const [sessionValue] = await database.queryRows(
      "SELECT s.admin_id, s.csrf_token FROM admin_auth_sessions s JOIN admin_users a ON a.id = s.admin_id WHERE s.token_hash = $1 AND s.expires_at > now() AND a.is_active = true", [hashSessionToken(token)],
    );
    const session = asRecord(sessionValue);
    if (session === undefined || typeof session["csrf_token"] !== "string") { sendJson(res, 401, GENERIC_FAILURE); return false; }
    if (changing(req.method)) {
      const csrf = req.headers["x-csrf-token"];
      if (typeof csrf !== "string" || csrf.length > 256 || csrf !== session["csrf_token"]) { sendJson(res, 403, { error: "forbidden" }); return false; }
    }
    return true;
  };
  return { routes, authorize };
}

export const authenticationPolicy = { lockMinutes: LOCK_MINUTES, attemptRetentionHours: ATTEMPT_RETENTION_HOURS };
