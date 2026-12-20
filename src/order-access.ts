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

type JsonReadResult = { kind: "oversized" } | { kind: "parsed"; value: unknown | undefined };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<JsonReadResult> {
  const chunks: Buffer[] = [];
  let length = 0;
  const iterator = req[Symbol.asyncIterator]();
  while (true) {
    const item = await iterator.next();
    if (item.done) break;
    const bytes = Buffer.isBuffer(item.value) ? item.value : Buffer.from(item.value as Uint8Array);
    length += bytes.length;
    if (length > BODY_LIMIT) {
      req.pause();
      return { kind: "oversized" };
    }
    chunks.push(bytes);
  }
  try {
    return { kind: "parsed", value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
  } catch {
    return { kind: "parsed", value: undefined };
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

export function orderNumberDigest(orderNumber: string): string {
  return createHash("sha256").update(orderNumber.trim(), "utf8").digest("hex");
}

async function recordAttempt(database: OrderAccessDatabase, digest: string): Promise<boolean> {
  await database.queryRows(
    "DELETE FROM order_lookup_attempts WHERE updated_at < now() - ($1 * interval '1 hour') AND (locked_until IS NULL OR locked_until <= now())",
    [RETENTION_HOURS],
  );
  const [result] = await database.queryRows(
    "INSERT INTO order_lookup_attempts (order_key_hash, failure_count, last_failed_at, locked_until, updated_at) VALUES ($1, 1, now(), NULL, now()) ON CONFLICT (order_key_hash) DO UPDATE SET failure_count = CASE WHEN order_lookup_attempts.last_failed_at < now() - ($2 * interval '1 minute') THEN 1 ELSE order_lookup_attempts.failure_count + 1 END, last_failed_at = now(), locked_until = CASE WHEN (CASE WHEN order_lookup_attempts.last_failed_at < now() - ($2 * interval '1 minute') THEN 1 ELSE order_lookup_attempts.failure_count + 1 END) >= 5 THEN now() + ($2 * interval '1 minute') ELSE NULL END, updated_at = now() RETURNING COALESCE(locked_until > now(), false) AS locked",
    [digest, LOCK_MINUTES],
  );
  return asRecord(result)?.["locked"] === true;
}

export function createOrderAccess(database: OrderAccessDatabase): OrderAccess {
  const route: Handler = async (req, res) => {
    if (!isJson(req)) {
      sendJson(res, 400, INVALID_REQUEST);
      return;
    }
    const parsed = await readJson(req);
    if (parsed.kind === "oversized") {
      res.writeHead(400, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(INVALID_REQUEST));
      return;
    }
    const body = validBody(parsed.value);
    if (body === undefined) {
      sendJson(res, 400, INVALID_REQUEST);
      return;
    }

    const digest = orderNumberDigest(body.orderNumber);
    if (await recordAttempt(database, digest)) {
      sendJson(res, 429, RATE_LIMITED);
      return;
    }

    const [orderValue] = await database.queryRows(
      "SELECT status FROM orders WHERE order_number = $1 AND customer_phone = $2",
      [body.orderNumber, body.telephoneNumber],
    );
    const order = asRecord(orderValue);
    if (typeof order?.["status"] !== "string") {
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
