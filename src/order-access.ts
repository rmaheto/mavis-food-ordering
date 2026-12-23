import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";
import { customerHeader, pageStyleTag } from "./page-styles.ts";

const BODY_LIMIT = 8192;
const GENERIC_BAD_REQUEST = { error: "invalid_request" };
const GENERIC_NOT_FOUND = { error: "not_found" };
const GENERIC_RATE_LIMIT = { error: "rate_limited" };
const LOOKUP_FAILURE = "We couldn't find an order matching those details. Check them and try again.";
const STATUSES = new Set(["Pending Acceptance", "Confirmed", "Preparing", "Ready", "Completed", "Declined"]);
const GLOBAL_LIMIT_KEY = createHash("sha256").update("order-lookup-global-rate-limit-v1").digest("hex");

export interface OrderAccessDatabase {
  queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function closeAfterResponse(req: IncomingMessage, res: ServerResponse, status = 400): void {
  req.pause();
  res.shouldKeepAlive = false;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    connection: "close",
  });
  res.end(JSON.stringify(status === 429 ? GENERIC_RATE_LIMIT : GENERIC_BAD_REQUEST), () => req.socket.destroy());
}

function readBody(req: IncomingMessage, res: ServerResponse): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };
    const onData = (chunk: Buffer | string): void => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > BODY_LIMIT) {
        cleanup();
        closeAfterResponse(req, res);
        resolve(undefined);
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
  });
}

function validString(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maximum;
}

function orderKey(orderNumber: string): string {
  const key = createHash("sha256").update(orderNumber).digest("hex");
  // Preserve existing per-order keys except for the reserved global digest.
  return key === GLOBAL_LIMIT_KEY
    ? createHash("sha256").update("order-key-collision:").update(orderNumber).digest("hex")
    : key;
}

// A single reserved digest row caps all public lookups in a fixed 15-minute window.
export const RECORD_GLOBAL_ATTEMPT_SQL = `
INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at, locked_until, updated_at)
VALUES ($1, 1, now(), now(), NULL, now())
ON CONFLICT (order_key) DO UPDATE SET
  attempt_count = CASE
    WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN 1
    WHEN order_lookup_attempts.attempt_count < 300 THEN order_lookup_attempts.attempt_count + 1
    ELSE order_lookup_attempts.attempt_count
  END,
  window_started_at = CASE
    WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN now()
    ELSE order_lookup_attempts.window_started_at
  END,
  last_attempt_at = CASE
    WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes'
      OR order_lookup_attempts.attempt_count < 300 THEN now()
    ELSE order_lookup_attempts.last_attempt_at
  END,
  locked_until = CASE
    WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN NULL
    WHEN order_lookup_attempts.attempt_count < 300 THEN NULL
    ELSE order_lookup_attempts.window_started_at + interval '15 minutes'
  END,
  updated_at = CASE
    WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes'
      OR order_lookup_attempts.attempt_count < 300 THEN now()
    ELSE order_lookup_attempts.updated_at
  END
RETURNING locked_until IS NULL AS allowed,
          attempt_count = 1 AS new_window`;

// Active locks are not extended. Fixed per-order windows expire 15 minutes
// after the first attempt, not 15 minutes after the most recent attempt.
export const RECORD_ATTEMPT_SQL = `
INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at, locked_until, updated_at)
VALUES ($1, 1, now(), now(), NULL, now())
ON CONFLICT (order_key) DO UPDATE SET
  attempt_count = CASE
    WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.attempt_count
    WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN 1
    ELSE LEAST(order_lookup_attempts.attempt_count + 1, 5)
  END,
  window_started_at = CASE
    WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.window_started_at
    WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN now()
    ELSE order_lookup_attempts.window_started_at
  END,
  last_attempt_at = CASE
    WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.last_attempt_at
    ELSE now()
  END,
  locked_until = CASE
    WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.locked_until
    WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN NULL
    WHEN order_lookup_attempts.attempt_count + 1 >= 5 THEN now() + interval '15 minutes'
    ELSE NULL
  END,
  updated_at = now()
RETURNING locked_until IS NOT NULL AND locked_until > now() AS locked`;

export const CLEANUP_ATTEMPTS_SQL = `DELETE FROM order_lookup_attempts
WHERE updated_at < now() - interval '24 hours'
  AND (locked_until IS NULL OR locked_until <= now())
  AND order_key <> $1`;

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Check your order status</title>
  ${pageStyleTag()}
</head>
<body>
  <main>
    <header class="page-header">${customerHeader("order-status")}</header>
    <h1>Check your order status</h1>
    <p>Enter your order number and the telephone number used for your order.</p>
    <form id="statusForm">
      <label for="orderNumber">Order number</label>
      <input id="orderNumber" name="orderNumber" autocomplete="off" maxlength="200" required>
      <label for="telephoneNumber">Telephone number</label>
      <input id="telephoneNumber" name="telephoneNumber" type="tel" autocomplete="tel" maxlength="64" required>
      <button type="submit">Check status</button>
    </form>
    <p id="message" role="status" aria-live="polite" aria-atomic="true"></p>
    <script>
      (() => {
        const form = document.getElementById('statusForm');
        const message = document.getElementById('message');
        form.addEventListener('submit', async event => {
          event.preventDefault();
          message.textContent = '';
          const data = new FormData(form);
          try {
            const response = await fetch('/api/orders/status', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ orderNumber: data.get('orderNumber'), telephoneNumber: data.get('telephoneNumber') }),
            });
            if (!response.ok) {
              message.textContent = "${LOOKUP_FAILURE}";
              return;
            }
            const result = await response.json();
            message.textContent = result.status === 'Ready'
              ? 'Ready for ' + (result.fulfilmentMethod === 'collection' ? 'collection' : 'delivery') + '.'
              : 'Current status: ' + result.status + '.';
          } catch {
            message.textContent = "${LOOKUP_FAILURE}";
          }
        });
      })();
    </script>
  </main>
</body>
</html>`;

function statusPage(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(PAGE);
}

async function status(database: OrderAccessDatabase, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const contentType = req.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(contentType)) {
    closeAfterResponse(req, res);
    return;
  }
  const bytes = await readBody(req, res);
  if (bytes === undefined) return;
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch {
    sendJson(res, 400, GENERIC_BAD_REQUEST);
    return;
  }
  const body = record(parsed);
  if (body === undefined || Object.keys(body).length !== 2
      || !Object.hasOwn(body, "orderNumber") || !Object.hasOwn(body, "telephoneNumber")
      || !validString(body["orderNumber"], 200) || !validString(body["telephoneNumber"], 64)) {
    sendJson(res, 400, GENERIC_BAD_REQUEST);
    return;
  }

  const orderNumber = (body["orderNumber"] as string).trim();
  const telephoneNumber = (body["telephoneNumber"] as string).trim();
  const [globalAttempt] = await database.queryRows(RECORD_GLOBAL_ATTEMPT_SQL, [GLOBAL_LIMIT_KEY]);
  if (record(globalAttempt)?.["allowed"] !== true) {
    sendJson(res, 429, GENERIC_RATE_LIMIT);
    return;
  }
  const key = orderKey(orderNumber);
  const [attemptValue] = await database.queryRows(RECORD_ATTEMPT_SQL, [key]);
  if (record(globalAttempt)?.["new_window"] === true) {
    // A single bounded cleanup per global window avoids rescanning on every hit.
    await database.queryRows(CLEANUP_ATTEMPTS_SQL, [GLOBAL_LIMIT_KEY]);
  }
  if (record(attemptValue)?.["locked"] === true) {
    sendJson(res, 429, GENERIC_RATE_LIMIT);
    return;
  }

  const orders = await database.queryRows(
    "SELECT status, fulfilment_method FROM orders WHERE order_number = $1 AND btrim(customer_phone) = $2",
    [orderNumber, telephoneNumber],
  );
  const order = record(orders[0]);
  const orderStatus = order?.["status"];
  const fulfilmentMethod = order?.["fulfilment_method"];
  if (typeof orderStatus !== "string" || !STATUSES.has(orderStatus)
      || (orderStatus === "Ready" && fulfilmentMethod !== "collection" && fulfilmentMethod !== "delivery")) {
    sendJson(res, 404, GENERIC_NOT_FOUND);
    return;
  }
  await database.queryRows("DELETE FROM order_lookup_attempts WHERE order_key = $1", [key]);
  sendJson(res, 200, orderStatus === "Ready"
    ? { status: orderStatus, fulfilmentMethod }
    : { status: orderStatus });
}

export function createOrderAccessRoutes(database: OrderAccessDatabase): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/order-status"), (_req, res) => statusPage(res));
  routes.set(routeKey("POST", "/api/orders/status"), (req, res) => status(database, req, res));
  return routes;
}
