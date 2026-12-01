import { ConfigError, loadConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { createApp, installShutdown } from "./http.ts";

// Process entry point. Nothing else in src/ starts the server on import.
let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : "Invalid configuration");
  process.exit(1);
}

const server = createApp();
server.once("error", () => {
  console.error("Server failed to start");
  process.exit(1);
});
server.listen(config.port, () => {
  console.log(`Listening on port ${config.port}`);
});

void installShutdown(server).then(() => {
  console.log("Server closed");
});
