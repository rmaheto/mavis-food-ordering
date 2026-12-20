import type { IncomingMessage, ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Handler, Routes } from "./http.ts";

const MAX_BODY_BYTES = 2048;
const STATUS_PATH = "/api/orders/status";

export interface OrderLookupDatabase {
  queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBody(req: IncomingMessage): Promise<unknown | undefined> {
  const contentType = req.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType.trim())) return undefined;
  const declaredLength = req.headers["content-length"];
  if (declaredLength !== undefined && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) return undefined;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    length += bytes.length;
    if (length > MAX_BODY_BYTES) return undefined;
    chunks.push(bytes);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { return undefined; }
}

function validLookup(value: unknown): value is { orderNumber: string; telephone: string } {
  if (!isRecord(value)) return false;
  if (Object.keys(value).length !== 2 || !Object.hasOwn(value, "orderNumber") || !Object.hasOwn(value, "telephone")) return false;
  const orderNumber = value["orderNumber"];
  const telephone = value["telephone"];
  return typeof orderNumber === "string" && orderNumber.trim().length > 0 && orderNumber.length <= 128
    && typeof telephone === "string" && telephone.trim().length > 0 && telephone.length <= 64;
}

export function createOrderAccess(database: OrderLookupDatabase): Routes {
  const routes: Routes = new Map();
  const lookup: Handler = async (req, res) => {
    const body = await readBody(req);
    if (!validLookup(body)) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    const rows = await database.queryRows(
      "SELECT order_number, status FROM orders WHERE order_number = $1 AND customer_phone = $2 LIMIT 1",
      [body.orderNumber, body.telephone],
    );
    const order = rows[0];
    if (!isRecord(order) || typeof order["order_number"] !== "string" || typeof order["status"] !== "string") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    // Deliberately expose only the status-page fields, never customer or address data.
    sendJson(res, 200, { orderNumber: order["order_number"], status: order["status"] });
  };
  routes.set(routeKey("POST", STATUS_PATH), lookup);
  return routes;
}

export const orderStatusPath = STATUS_PATH;
export const orderLookupBodyLimit = MAX_BODY_BYTES;
