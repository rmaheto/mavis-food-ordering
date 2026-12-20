import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Handler } from "./http.ts";

const BODY_LIMIT = 8192;
const LOCK_MINUTES = 15;
const RETENTION_HOURS = 24;
const MAX_ORDER_NUMBER = 128;
const MAX_TELEPHONE = 64;
const NOT_FOUND = { error: "order_not_found" };
const RATE_LIMITED = { error: "lookup_unavailable" };
const INVALID_REQUEST = { error: "invalid_request" };

export interface OrderAccessDatabase {
  queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}

export interface OrderAccess {
  readonly route: Handler;
}

interface LookupBody {
  orderNumber: string;
  telephoneNumber: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown | undefined> {
  const chunks: Buffer[] = [];
  let length = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    length += bytes.length;
    if (length > BODY_LIMIT) {
      tooLarge = true;
    } else {
      chunks.push(bytes);
    }
  }
  if (tooLarge) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function validBody(value: unknown): LookupBody | undefined {
  const body = asRecord(value);
  if (body === undefined) return undefined;
  const keys = Object.keys(body).sort();
  if (keys.length !== 2 || keys[0] !== "orderNumber" || keys[1] !== "telephoneNumber") return undefined;
  if (typeof body["orderNumber"] !== "string" || typeof body["telephoneNumber"] !== "string") return undefined;
  const orderNumber = body["orderNumber"].trim();
  const telephoneNumber = body["telephoneNumber"].trim();
  if (orderNumber.length === 0 || orderNumber.length > MAX_ORDER_NUMBER
    || telephoneNumber.length === 0 || telephoneNumber.length > MAX_TELEPHONE) return undefined;
  return { orderNumber, telephoneNumber };
}

function isJson(req: IncomingMessage): boolean {
  const header = req.headers["content-type"];
  return typeof header === "string" && /^application\/json(?:\s*;\s*charset=utf-8)?\s*$/i.test(header);
}

function activeLock(value: unknown, now: number): boolean {
  const record = asRecord(value);
  if (record === undefined || record["locked_until"] === null || record["locked_until"] === undefined) return false;
  const lockedUntil = record["locked_until"];
  const timestamp = lockedUntil instanceof Date
    ? lockedUntil.getTime()
    : typeof lockedUntil === "string" ? Date.parse(lockedUntil) : Number.NaN;
  return Number.isFinite(timestamp) && timestamp > now;
}

export function orderNumberDigest(orderNumber: string): string {
  return createHash("sha256").update(orderNumber.trim(), "utf8").digest("hex");
}

async function recordFailure(database: OrderAccessDatabase, digest: string): Promise<void> {
  await database.queryRows(
    "DELETE FROM order_lookup_attempts WHERE updated_at < now() - ($1 * interval '1 hour') AND (locked_until IS NULL OR locked_until <= now())",
    [RETENTION_HOURS],
  );
  await database.queryRows(
    "INSERT INTO order_lookup_attempts (order_key_hash, failure_count, last_failed_at, locked_until, updated_at) VALUES ($1, 1, now(), NULL, now()) ON CONFLICT (order_key_hash) DO UPDATE SET failure_count = CASE WHEN order_lookup_attempts.last_failed_at < now() - ($2 * interval '1 minute') THEN 1 ELSE order_lookup_attempts.failure_count + 1 END, last_failed_at = now(), locked_until = CASE WHEN (CASE WHEN order_lookup_attempts.last_failed_at < now() - ($2 * interval '1 minute') THEN 1 ELSE order_lookup_attempts.failure_count + 1 END) >= 5 THEN now() + ($2 * interval '1 minute') ELSE NULL END, updated_at = now()",
    [digest, LOCK_MINUTES],
  );
}

export function createOrderAccess(
  database: OrderAccessDatabase,
  now: () => number = Date.now,
): OrderAccess {
  const route: Handler = async (req, res) => {
    if (!isJson(req)) {
      sendJson(res, 400, INVALID_REQUEST);
      return;
    }
    const body = validBody(await readJson(req));
    if (body === undefined) {
      sendJson(res, 400, INVALID_REQUEST);
      return;
    }

    const digest = orderNumberDigest(body.orderNumber);
    const [attempt] = await database.queryRows(
      "SELECT locked_until FROM order_lookup_attempts WHERE order_key_hash = $1",
      [digest],
    );
    if (activeLock(attempt, now())) {
      sendJson(res, 429, RATE_LIMITED);
      return;
    }

    const [orderValue] = await database.queryRows(
      "SELECT status FROM orders WHERE order_number = $1 AND customer_phone = $2",
      [body.orderNumber, body.telephoneNumber],
    );
    const order = asRecord(orderValue);
    if (typeof order?.["status"] !== "string") {
      await recordFailure(database, digest);
      sendJson(res, 404, NOT_FOUND);
      return;
    }

    await database.queryRows("DELETE FROM order_lookup_attempts WHERE order_key_hash = $1", [digest]);
    sendJson(res, 200, { status: order["status"] });
  };

  return { route };
}

export function registerOrderAccess(database: OrderAccessDatabase, routes: Map<string, Handler>): void {
  routes.set(routeKey("POST", "/api/orders/status"), createOrderAccess(database).route);
}
