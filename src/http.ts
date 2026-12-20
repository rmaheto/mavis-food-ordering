import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { EventEmitter } from "node:events";

export type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
export type Routes = Map<string, Handler>;
export type PreDispatch = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
// Resolves true only when the database answered a query.
export type Readiness = () => Promise<boolean>;

export function routeKey(method: string, path: string): string {
  return `${method} ${path}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

// The single place where routes are registered. Later objectives extend it.
export function defaultRoutes(readiness?: Readiness): Routes {
  const routes: Routes = new Map();
  // Liveness: the deployment health-check path; depends on nothing external.
  routes.set(routeKey("GET", "/"), (_req, res) => {
    sendJson(res, 200, { status: "ok" });
  });
  // Readiness: 200 only when the database answers; otherwise a generic 503.
  routes.set(routeKey("GET", "/ready"), async (_req, res) => {
    let ready = false;
    try {
      ready = readiness !== undefined && (await readiness());
    } catch {
      ready = false;
    }
    if (ready) {
      sendJson(res, 200, { status: "ready" });
    } else {
      sendJson(res, 503, { status: "unavailable" });
    }
  });
  return routes;
}

export function createApp(routes: Routes = defaultRoutes(), preDispatch?: PreDispatch): Server {
  return createServer(async (req, res) => {
    try {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      if (preDispatch !== undefined && !(await preDispatch(req, res))) return;
      const handler = routes.get(routeKey(req.method ?? "GET", path));
      if (handler === undefined) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      await handler(req, res);
    } catch {
      // Deliberately log nothing from the error: it could carry values.
      console.error("request failed");
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
      } else {
        res.end();
      }
    }
  });
}

export function shutdown(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}

// Closes the server on the first SIGTERM or SIGINT; resolves once it is closed.
export function installShutdown(
  server: Server,
  target: EventEmitter = process,
  signals: readonly string[] = ["SIGTERM", "SIGINT"],
): Promise<void> {
  return new Promise((resolve) => {
    const onSignal = () => {
      for (const signal of signals) target.removeListener(signal, onSignal);
      void shutdown(server).then(resolve);
    };
    for (const signal of signals) target.on(signal, onSignal);
  });
}
