import { ConfigError, loadConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { createAdminAuth } from "./admin-auth.ts";
import { Database } from "./database.ts";
import { createMenuRoutes } from "./menu.ts";
import type { MenuDatabase } from "./menu.ts";
import { createOrderAccessRoutes } from "./order-access.ts";
import { createApp, defaultRoutes, installShutdown, routeKey } from "./http.ts";
import type { Handler } from "./http.ts";
import { schemaReady } from "./schema-readiness.ts";

// Process entry point. Nothing else in src/ starts the server on import.
let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : "Invalid configuration");
  process.exit(1);
}

// Lazy: no secret is read and no connection is made until the first query.
const database = new Database({
  host: config.db.host,
  port: config.db.port,
  name: config.db.name,
  ca: config.db.ca,
  secretArn: config.db.secretArn,
  region: config.region,
});

// Ready only when the database answers and the ledger shows the schema applied.
// The schema check only reads; start-up never migrates.
const ready = async (): Promise<boolean> => (await database.ready()) && (await schemaReady(database));

function htmlEscape(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[character] as string);
}

function thumbnailUrl(base: string | undefined, reference: unknown): string | undefined {
  if (base === undefined || typeof reference !== "string" || reference.length === 0 || reference.startsWith("/") || reference.includes("\\") || /[?#%\u0000-\u0020\u007f]/.test(reference)) return undefined;
  const segments = reference.split("/");
  if (segments.some((part) => part === "" || part === "." || part === ".." || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part))) return undefined;
  return `${base.replace(/\/+$/, "")}/${segments.map(encodeURIComponent).join("/")}`;
}

function publicMenuHandler(menuDb: MenuDatabase, imageBaseUrl?: string): Handler {
  return async (_req, res) => {
    const [categoryRows, itemRows] = await Promise.all([
      menuDb.queryRows("SELECT id, name, sort_order FROM categories ORDER BY sort_order, id"),
      menuDb.queryRows("SELECT m.id, m.category_id, m.name, m.price_pence, m.is_available, m.thumbnail_ref FROM menu_items m LEFT JOIN categories c ON c.id = m.category_id ORDER BY c.sort_order NULLS LAST, c.id NULLS LAST, m.name, m.id"),
    ]);
    const categories = categoryRows.map((value) => value as Record<string, unknown>);
    const items = itemRows.map((value) => value as Record<string, unknown>);
    const groups = categories.map((category) => ({ id: String(category["id"]), name: category["name"], items: items.filter((item) => String(item["category_id"]) === String(category["id"])) }));
    const uncategorised = items.filter((item) => item["category_id"] === null || !groups.some((group) => group.items.includes(item)));
    if (uncategorised.length > 0) groups.push({ id: "uncategorised", name: "Uncategorised", items: uncategorised });
    const groupHtml = groups.map((group) => `<section><h2>${htmlEscape(group.name)}</h2><ul>${group.items.map((item) => {
      const image = thumbnailUrl(imageBaseUrl, item["thumbnail_ref"]);
      const thumbnail = image === undefined ? '<div class="fallback" role="img" aria-label="Thumbnail unavailable">Image unavailable</div>' : `<img src="${htmlEscape(image)}" alt="" loading="lazy">`;
      const price = Number(item["price_pence"]);
      const priceText = Number.isSafeInteger(price) && price >= 0 ? `£${(price / 100).toFixed(2)}` : "Price unavailable";
      const availability = item["is_available"] === true ? "Available" : "Unavailable";
      return `<li><div class="thumb">${thumbnail}</div><div class="details"><h3>${htmlEscape(item["name"])}</h3><p>${htmlEscape(priceText)} · ${availability}</p></div></li>`;
    }).join("")}</ul></section>`).join("");
    const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Menu</title><style>*{box-sizing:border-box}body{font:1rem system-ui,sans-serif;max-width:60rem;margin:1rem auto;padding:0 1rem;color:#222}h1{font-size:2rem}section{border-top:1px solid #bbb;padding:.5rem 0}ul{list-style:none;padding:0}li{display:flex;align-items:center;gap:1rem;padding:.8rem 0;border-bottom:1px solid #ddd;min-width:0}.thumb{width:5rem;height:5rem;flex:none}.thumb img{width:100%;height:100%;object-fit:cover;border-radius:.3rem}.fallback{width:100%;height:100%;display:grid;place-items:center;background:#eee;text-align:center;font-size:.75rem;padding:.2rem}.details{min-width:0;overflow-wrap:anywhere}.details h3,.details p{margin:.15rem 0}@media(max-width:360px){body{padding:0 .6rem}li{gap:.6rem}.thumb{width:4rem;height:4rem}}</style></head><body><main><h1>Menu</h1>${groupHtml}</main></body></html>`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(page);
  };
}

const auth = createAdminAuth(database);
const routes = defaultRoutes(ready);
for (const [key, handler] of auth.routes) routes.set(key, handler);
for (const [key, handler] of createMenuRoutes(database)) routes.set(key, handler);
routes.set(routeKey("GET", "/menu"), publicMenuHandler(database, config.imageBaseUrl));
for (const [key, handler] of createOrderAccessRoutes(database)) routes.set(key, handler);
const server = createApp(routes, auth.authorize);
server.once("error", () => {
  console.error("Server failed to start");
  process.exit(1);
});
server.listen(config.port, () => {
  console.log(`Listening on port ${config.port}`);
});

void installShutdown(server)
  .then(() => {
    console.log("Server closed");
    return database.close();
  })
  .then(() => {
    console.log("Database pool closed");
  });
