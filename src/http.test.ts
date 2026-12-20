import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { rootCertificates } from "node:tls";
import { Database } from "./database.ts";
import { createApp, defaultRoutes, installShutdown, routeKey, shutdown } from "./http.ts";
import type { Routes } from "./http.ts";

async function start(routes?: Routes): Promise<{ server: Server; base: string }> {
  const server = createApp(routes);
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
  } finally { await shutdown(server); }
});

test("unknown routes answer 404", async () => {
  const { server, base } = await start();
  try {
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/`, { method: "POST" })).status, 404);
  } finally { await shutdown(server); }
});

test("a throwing handler answers a generic 500 and exception details are not logged", async () => {
  const marker = "CUSTOMER_MARKER_AND_SECRET_12345";
  const previousError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => { logged.push(args); };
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
    assert.deepEqual(logged, [["request failed"], ["request failed"]]);
    assert.ok(!JSON.stringify(logged).includes(marker));
  } finally {
    console.error = previousError;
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
  } finally { await shutdown(server); }
});

test("GET /ready answers a generic 503 when the check fails, throws or is absent", async () => {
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
    } finally { await shutdown(server); }
  }
});

test("GET /ready answers 503 with an unreachable database and GET / stays 200", async () => {
  const db = new Database(
    {
      host: "db.example.internal", port: 5432, name: "appdb", ca: rootCertificates[0] as string,
      secretArn: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:example/db-AbCdEf", region: "eu-west-1",
    },
    { fetchSecret: async () => { throw new Error("unreachable"); } },
  );
  const { server, base } = await start(defaultRoutes(() => db.ready()));
  try {
    assert.equal((await fetch(`${base}/ready`)).status, 503);
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal(server.listening, true);
  } finally { await shutdown(server); await db.close(); }
});

test("GET / does not consult the readiness check", async () => {
  let calls = 0;
  const { server, base } = await start(defaultRoutes(async () => { calls += 1; return false; }));
  try {
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal(calls, 0);
  } finally { await shutdown(server); }
});

test("pre-dispatch authorization refuses a route before its handler runs", async () => {
  let dispatched = false;
  const routes = defaultRoutes();
  routes.set(routeKey("GET", "/admin/orders"), (_req, res) => { dispatched = true; res.end("should not reach here"); });
  const server = createApp(routes, async (_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "authentication_failed" }));
    return false;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/admin/orders`);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "authentication_failed" });
    assert.equal(dispatched, false);
  } finally { await shutdown(server); }
});
