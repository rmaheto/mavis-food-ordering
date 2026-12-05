import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { EventEmitter } from "node:events";
import { ADMIN_SESSION_COOKIE, ADMIN_SESSION_COOKIE_OPTIONS } from "./admin-auth.ts";
import type { AdminAuth } from "./admin-auth.ts";

export type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
export type Routes = Map<string, Handler>;
export type Readiness = () => Promise<boolean>;

export function routeKey(method: string, path: string): string {
  return `${method} ${path}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function cookieValue(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== "string") return undefined;
  for (const item of header.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0 || item.slice(0, separator).trim() !== name) continue;
    try { return decodeURIComponent(item.slice(separator + 1).trim()); } catch { return undefined; }
  }
  return undefined;
}

async function requestJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 16_384) return undefined;
    chunks.push(buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

function authRoutes(auth: AdminAuth): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("POST", "/admin/auth/sign-in"), async (req, res) => {
    const body = await requestJson(req);
    if (!body || typeof body.email !== "string" || typeof body.password !== "string") {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    const result = await auth.signIn(body.email, body.password, req.socket.remoteAddress ?? "unknown");
    if (!result) {
      sendJson(res, 401, { error: "invalid_credentials" });
      return;
    }
    res.setHeader("set-cookie", `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(result.sessionToken)}; ${ADMIN_SESSION_COOKIE_OPTIONS}; Expires=${result.expiresAt.toUTCString()}`);
    sendJson(res, 200, { admin: { id: result.admin.id, email: result.admin.email }, csrfToken: result.admin.csrfToken });
  });
  routes.set(routeKey("POST", "/admin/auth/sign-out"), async (req, res) => {
    await auth.signOut(cookieValue(req, ADMIN_SESSION_COOKIE));
    res.setHeader("set-cookie", `${ADMIN_SESSION_COOKIE}=; ${ADMIN_SESSION_COOKIE_OPTIONS}; Max-Age=0`);
    sendJson(res, 200, { status: "signed_out" });
  });
  routes.set(routeKey("POST", "/admin/admins"), async (req, res) => {
    const body = await requestJson(req);
    if (!body || typeof body.email !== "string" || typeof body.password !== "string") {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    if (!await auth.createAdmin(body.email, body.password)) {
      sendJson(res, 400, { error: "admin_not_created" });
      return;
    }
    sendJson(res, 201, { status: "created" });
  });
  return routes;
}

export function defaultRoutes(readiness?: Readiness, auth?: AdminAuth): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/"), (_req, res) => sendJson(res, 200, { status: "ok" }));
  routes.set(routeKey("GET", "/ready"), async (_req, res) => {
    let ready = false;
    try { ready = readiness !== undefined && await readiness(); } catch { ready = false; }
    sendJson(res, ready ? 200 : 503, { status: ready ? "ready" : "unavailable" });
  });
  if (auth) for (const [key, handler] of authRoutes(auth)) routes.set(key, handler);
  return routes;
}

export function createApp(routes: Routes = defaultRoutes(), auth?: AdminAuth): Server {
  return createServer(async (req, res) => {
    try {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      const method = req.method ?? "GET";
      const onAdminNamespace = path === "/admin" || path.startsWith("/admin/");
      const signInPath = method === "POST" && path === "/admin/auth/sign-in";
      if (onAdminNamespace && !signInPath) {
        if (!auth) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        const token = cookieValue(req, ADMIN_SESSION_COOKIE);
        if (!await auth.authenticate(token)) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        const csrfHeader = req.headers["x-csrf-token"];
        const csrfToken = typeof csrfHeader === "string" ? csrfHeader : undefined;
        if (!["GET", "HEAD", "OPTIONS"].includes(method) && !await auth.csrfValid(token, csrfToken)) {
          sendJson(res, 403, { error: "csrf_failed" });
          return;
        }
      }
      const handler = routes.get(routeKey(method, path));
      if (handler === undefined) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      await handler(req, res);
    } catch {
      console.error("request failed");
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
      else res.end();
    }
  });
}

export function shutdown(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) { resolve(); return; }
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}

export function installShutdown(server: Server, target: EventEmitter = process, signals: readonly string[] = ["SIGTERM", "SIGINT"]): Promise<void> {
  return new Promise((resolve) => {
    const onSignal = () => {
      for (const signal of signals) target.removeListener(signal, onSignal);
      void shutdown(server).then(resolve);
    };
    for (const signal of signals) target.on(signal, onSignal);
  });
}
