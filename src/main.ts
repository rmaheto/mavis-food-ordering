import { ConfigError, loadConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { createAdminAuth } from "./admin-auth.ts";
import { Database } from "./database.ts";
import { createImageUploadRoutes } from "./image-upload.ts";
import { createMenuRoutes } from "./menu.ts";
import { createPublicMenuRoutes } from "./public-menu.ts";
import { createPublicStoreRoutes } from "./public-store.ts";
import { environmentStoreProfileSource } from "./store-profile.ts";
import { createCartRoutes } from "./cart.ts";
import { createOrderAccessRoutes } from "./order-access.ts";
import { createCheckoutRoutes } from "./checkout.ts";
import { createOrderManagementRoutes } from "./order-management.ts";
import { createApp, defaultRoutes, installShutdown } from "./http.ts";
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

const auth = createAdminAuth(database);
const routes = defaultRoutes(ready);
for (const [key, handler] of auth.routes) routes.set(key, handler);
for (const [key, handler] of createMenuRoutes(database, config.imageBaseUrl)) routes.set(key, handler);
for (const [key, handler] of createPublicMenuRoutes(database, config.imageBaseUrl)) routes.set(key, handler);
for (const [key, handler] of createPublicStoreRoutes(database, environmentStoreProfileSource(config.storeProfile))) routes.set(key, handler);
for (const [key, handler] of createCartRoutes(database, config.imageBaseUrl)) routes.set(key, handler);
for (const [key, handler] of createCheckoutRoutes(database)) routes.set(key, handler);
for (const [key, handler] of createImageUploadRoutes(database, config.imageBucket, config.region)) routes.set(key, handler);
for (const [key, handler] of createOrderAccessRoutes(database)) routes.set(key, handler);
for (const [key, handler] of createOrderManagementRoutes(database)) routes.set(key, handler);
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
