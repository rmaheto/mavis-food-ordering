import type { ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";

export interface PublicMenuDatabase {
  queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}

interface Category {
  id: string;
  name: unknown;
  sortOrder: unknown;
}

interface MenuItem {
  id: string;
  categoryId: string | null;
  name: unknown;
  description: unknown;
  pricePence: number;
  available: unknown;
  thumbnailUrl: string | null;
}

const ALLERGEN_NOTICE = "Allergen information is not yet available online. If you have a food allergy or intolerance, please contact us before placing an order.";

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid menu row");
  return value as Record<string, unknown>;
}

function validId(value: unknown): string {
  if (typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  throw new Error("Invalid menu row");
}

function validPrice(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid menu row");
  return value;
}

function thumbnailUrl(base: string | undefined, reference: unknown): string | null {
  if (!base || typeof reference !== "string" || reference.length === 0 || reference.startsWith("/")) return null;
  if (/[\\%?#\u0000-\u0020\u007f]/.test(reference)) return null;
  const segments = reference.split("/");
  if (segments.some(segment => segment === "" || segment === "." || segment === ".." || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment))) return null;
  return `${base.replace(/\/+$/, "")}/${segments.map(encodeURIComponent).join("/")}`;
}

function categoryFromRow(value: unknown): Category {
  const row = record(value);
  return { id: validId(row.id), name: row.name, sortOrder: row.sort_order };
}

function itemFromRow(value: unknown, imageBaseUrl?: string): MenuItem {
  const row = record(value);
  return {
    id: validId(row.id),
    categoryId: row.category_id === null ? null : validId(row.category_id),
    name: row.name,
    description: row.description,
    pricePence: validPrice(row.price_pence),
    available: row.is_available,
    thumbnailUrl: thumbnailUrl(imageBaseUrl, row.thumbnail_ref),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

async function getPublicMenu(database: PublicMenuDatabase, imageBaseUrl: string | undefined, res: ServerResponse): Promise<void> {
  const [categoryRows, itemRows] = await Promise.all([
    database.queryRows("SELECT id, name, sort_order FROM categories ORDER BY sort_order, id"),
    database.queryRows("SELECT m.id, m.category_id, m.name, m.description, m.price_pence, m.is_available, m.thumbnail_ref FROM menu_items m LEFT JOIN categories c ON c.id = m.category_id ORDER BY (m.category_id IS NULL), c.sort_order, m.name, m.id"),
  ]);
  const categories = categoryRows.map(categoryFromRow);
  const items = itemRows.map(row => itemFromRow(row, imageBaseUrl));
  sendJson(res, 200, { currency: "GBP", allergenNotice: ALLERGEN_NOTICE, categories, items });
}

export function createPublicMenuRoutes(database: PublicMenuDatabase, imageBaseUrl?: string): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/api/menu"), (_req, res) => getPublicMenu(database, imageBaseUrl, res));
  return routes;
}
