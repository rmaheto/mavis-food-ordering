import test from "node:test";
import assert from "node:assert/strict";
import { PAGE_STYLES, pageStyleTag } from "./page-styles.ts";

test("shared styles define warm palette, readable system typography and controls", () => {
  assert.match(PAGE_STYLES, /--page:#fffaf3/);
  assert.match(PAGE_STYLES, /--card:#fff/);
  assert.match(PAGE_STYLES, /--ink:#2b2118/);
  assert.match(PAGE_STYLES, /--accent:#9a3412/);
  assert.match(PAGE_STYLES, /system-ui/);
  assert.match(PAGE_STYLES, /:focus-visible/);
  assert.match(PAGE_STYLES, /min-height:44px/);
});

test("shared styles cover mobile layouts, reduced motion and menu presentation", () => {
  assert.match(PAGE_STYLES, /@media\(min-width:40rem\)/);
  assert.match(PAGE_STYLES, /@media\(min-width:65rem\)/);
  assert.match(PAGE_STYLES, /prefers-reduced-motion:reduce/);
  assert.match(PAGE_STYLES, /\.menu-list/);
  assert.match(PAGE_STYLES, /\.cart-review-bar/);
  assert.match(PAGE_STYLES, /overflow-wrap:anywhere/);
});

test("style tag helper embeds the shared CSS without external resources", () => {
  const tag = pageStyleTag();
  assert.ok(tag.startsWith("<style>"));
  assert.ok(tag.endsWith("</style>"));
  assert.ok(tag.includes(PAGE_STYLES));
  assert.doesNotMatch(tag, /https?:\/\//);
});
