import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createCartRoutes } from "./cart.ts";
import type { CartDatabase } from "./cart.ts";
import { createApp, shutdown } from "./http.ts";

class FakeCartDatabase implements CartDatabase {
  async queryRows(): Promise<unknown[]> { return []; }
}

async function start(database: CartDatabase) {
  const server = createApp(createCartRoutes(database));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

test("cart review page includes the shared warm responsive stylesheet", async () => {
  const { server, base } = await start(new FakeCartDatabase());
  try {
    const html = await (await fetch(`${base}/cart`)).text();
    assert.match(html, /--page:#fffaf3/);
    assert.match(html, /--ink:#2b2118/);
    assert.match(html, /prefers-reduced-motion:reduce/);
    assert.match(html, /:focus-visible/);
    assert.match(html, /min-height:44px/);
    assert.match(html, /@media\(min-width:40rem\)/);
    assert.match(html, /#items/);
  } finally { await shutdown(server); }
});
