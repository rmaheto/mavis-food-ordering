import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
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
  routes.set(routeKey("GET", "/sync"), () => {
    throw new Error(marker);
  });
  routes.set(routeKey("GET", "/async"), async () => {
    throw new Error(marker);
  });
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
