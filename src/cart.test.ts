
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
