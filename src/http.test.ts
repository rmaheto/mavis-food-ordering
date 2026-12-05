import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { rootCertificates } from "node:tls";
import { Database } from "./database.ts";
import { AdminAuth } from "./admin-auth.ts";
import { createApp, defaultRoutes, installShutdown, routeKey, shutdown } from "./http.ts";
import type { Routes } from "./http.ts";

async function start(routes?: Routes, auth?: AdminAuth): Promise<{ server: Server; base: string }> {
  const server = createApp(routes, auth);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

test("importing the module does not start a server", () => {
  const server = createApp();
  assert.equal(server.listening, false);
});

test("GET / answers 200 with a small JSON body", async () => {
  const { server, base } = await start();
  try {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(await res.json(), { status: "ok" });
  } finally {
    await shutdown(server);
  }
});

test("unknown routes answer 404", async () => {
  const { server, base } = await start();
  try {
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/`, { method: "POST" })).status, 404);
  } finally {
    await shutdown(server);
  }
});

test("a throwing handler answers a generic 500", async () => {
  const marker = "MARKER_VALUE_12345";
  const prevError = console.error;
  console.error = () => {};
  const routes = defaultRoutes();
  routes.set(routeKey("GET", "/sync"), () => { throw new Error(marker); });
  routes.set(routeKey("GET", "/async"), async () => { throw new Error(marker); });
  const { server, base } = await start(routes);
  try {
    for (const path of ["/sync", "/async"]) {
      const res = await fetch(`${base}${path}`);
      const text = await res.text();
      assert.equal(res.status, 500);
      assert.deepEqual(JSON.parse(text), { error: "internal_error" });
      assert.ok(!text.includes(marker));
      assert.ok(!text.includes("Error:"));
      assert.ok(!text.includes(" at "));
    }
  } finally {
    console.error = prevError;
    await shutdown(server);
  }
});

test("shutdown closes the server", async () => {
  const { server, base } = await start();
  await fetch(`${base}/`);
  await shutdown(server);
  assert.equal(server.listening, false);
});

test("SIGTERM and SIGINT close the server", async () => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    const { server } = await start();
    const target = new EventEmitter();
    const done = installShutdown(server, target);
    target.emit(signal);
    await done;
    assert.equal(server.listening, false);
    assert.equal(target.listenerCount("SIGTERM"), 0);
    assert.equal(target.listenerCount("SIGINT"), 0);
  }
});

test("GET /ready answers 200 when the readiness check succeeds", async () => {
  const { server, base } = await start(defaultRoutes(async () => true));
  try {
    const res = await fetch(`${base}/ready`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ready" });
  } finally {
    await shutdown(server);
  }
});

test("GET /ready answers a generic 503 when check fails, throws or is absent", async () => {
  const marker = "MARKER_VALUE_12345";
  const checks = [async () => false, async () => { throw new Error(marker); }, undefined];
  for (const check of checks) {
    const { server, base } = await start(defaultRoutes(check));
    try {
      const res = await fetch(`${base}/ready`);
      const text = await res.text();
      assert.equal(res.status, 503);
      assert.deepEqual(JSON.parse(text), { status: "unavailable" });
      assert.ok(!text.includes(marker));
      assert.equal((await fetch(`${base}/`)).status, 200);
    } finally {
      await shutdown(server);
    }
  }
});

test("GET /ready answers 503 with an unreachable database and GET / stays 200", async () => {
  const db = new Database({
    host: "db.example.internal", port: 5432, name: "appdb", ca: rootCertificates[0] as string,
    secretArn: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:example/db-AbCdEf", region: "eu-west-1",
  }, { fetchSecret: async () => { throw new Error("unreachable"); } });
  const { server, base } = await start(defaultRoutes(() => db.ready()));
  try {
    assert.equal((await fetch(`${base}/ready`)).status, 503);
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal(server.listening, true);
  } finally {
    await shutdown(server);
    await db.close();
  }
});

test("GET / does not consult readiness", async () => {
  let calls = 0;
  const { server, base } = await start(defaultRoutes(async () => { calls += 1; return false; }));
  try {
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal(calls, 0);
  } finally { await shutdown(server); }
});

test("admin pages, APIs and unknown admin paths are refused before handlers", async () => {
  let queries = 0;
  const auth = new AdminAuth({ queryRows: async () => { queries += 1; return []; } });
  let protectedHandlerCalls = 0;
  const routes = defaultRoutes(undefined, auth);
  routes.set(routeKey("GET", "/admin/orders"), () => { protectedHandlerCalls += 1; });
  const { server, base } = await start(routes, auth);
  try {
    for (const path of ["/admin/orders", "/admin/api/orders", "/admin/not-a-route"]) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "unauthorized" });
    }
    assert.equal(protectedHandlerCalls, 0);
    assert.equal(queries, 3);
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/ready`)).status, 503);
    assert.equal((await fetch(`${base}/admin/auth/sign-in`, { method: "POST" })).status, 400);
    assert.equal((await fetch(`${base}/admin/signup`, { method: "POST" })).status, 401);
  } finally { await shutdown(server); }
});

// Keep the production TLS/readiness behavior exercised by the original HTTP suite.
test("root stays available even when database readiness is absent", async () => {
  const { server, base } = await start();
  try {
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/ready`)).status, 503);
  } finally { await shutdown(server); }
});
