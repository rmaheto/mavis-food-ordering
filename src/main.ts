import { ConfigError, loadConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { Database } from "./database.ts";
import { AdminAuth } from "./admin-auth.ts";
import { createApp, defaultRoutes, installShutdown } from "./http.ts";
import { schemaReady } from "./schema-readiness.ts";

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : "Invalid configuration");
  process.exit(1);
}

const database = new Database({
  host: config.db.host,
  port: config.db.port,
  name: config.db.name,
  ca: config.db.ca,
  secretArn: config.db.secretArn,
  region: config.region,
});
const auth = new AdminAuth(database);
const ready = async (): Promise<boolean> => (await database.ready()) && (await schemaReady(database));
const server = createApp(defaultRoutes(ready, auth), auth);
server.once("error", () => {
  console.error("Server failed to start");
  process.exit(1);
});
server.listen(config.port, () => console.log(`Listening on port ${config.port}`));

void installShutdown(server)
  .then(() => {
    console.log("Server closed");
    return database.close();
  })
  .then(() => console.log("Database pool closed"));
