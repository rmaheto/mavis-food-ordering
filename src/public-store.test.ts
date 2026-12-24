import test from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAdminAuth } from "./admin-auth.ts";
import { createApp, shutdown } from "./http.ts";
import type { PreDispatch, Routes } from "./http.ts";
import { createPublicStoreRoutes } from "./public-store.ts";
import type { PublicStoreDatabase } from "./public-store.ts";
import { UNCONFIGURED_STORE_PROFILE } from "./store-profile.ts";
import type { StoreProfile, StoreProfileSource } from "./store-profile.ts";

const keys = (value: object) => Object.keys(value).sort();
const marker = "FREE-TEXT-MARKER";

function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

const configuredProfile = (): StoreProfile => freezeDeep({
  configured: true,
  business: { name: `${marker} business`, phone: "+44 20 1234 5678", email: "hello@example.test" },
  collection: {
    offered: true,
    address: { lines: [`${marker} line 1`, `${marker} line 2`], townCity: `${marker} town`, postcode: "SW1A 1AA" },
    instructions: `${marker} instructions`,
  },
  delivery: { offered: false, areaDescription: `${marker} delivery area` },
  openingHours: {
    timezone: "Europe/London",
    weekly: [
      { day: "monday", periods: [{ opens: "09:00", closes: "12:00" }, { opens: "13:00", closes: "17:00" }] },
      { day: "friday", periods: [{ opens: "10:30", closes: "18:00" }] },
    ],
    closures: [{ date: "2030-12-25", note: `${marker} closure note` }],
  },
});

async function serve(routes: Routes, preDispatch?: PreDispatch): Promise<{ server: Server; base: string }> {
  const server = createApp(routes, preDispatch);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

function databaseWith(read: () => Promise<unknown[]>): PublicStoreDatabase {
  return { async queryRows(text: string): Promise<unknown[]> {
    assert.equal(text, "SELECT ordering_enabled FROM ordering_status");
    return read();
  } };
}

function assertProfileKeys(body: Record<string, any>): void {
  assert.deepEqual(keys(body), ["business", "collection", "configured", "delivery", "openingHours", "ordering"]);
  assert.deepEqual(keys(body.business), ["email", "name", "phone"]);
  assert.deepEqual(keys(body.collection), ["address", "instructions", "offered"]);
  if (body.collection.address !== null) assert.deepEqual(keys(body.collection.address), ["lines", "postcode", "townCity"]);
  assert.deepEqual(keys(body.delivery), ["areaDescription", "offered"]);
  assert.deepEqual(keys(body.openingHours), ["closures", "timezone", "weekly"]);
  for (const day of body.openingHours.weekly) {
    assert.deepEqual(keys(day), ["day", "periods"]);
    for (const period of day.periods) assert.deepEqual(keys(period), ["closes", "opens"]);
  }
  for (const closure of body.openingHours.closures) assert.deepEqual(keys(closure), ["date", "note"]);
  assert.deepEqual(keys(body.ordering), ["enabled", "state"]);
}

test("GET /api/store projects a configured frozen profile with exact schema and headers", async () => {
  const profile = configuredProfile();
  const source: StoreProfileSource = { current: () => profile };
  const { server, base } = await serve(createPublicStoreRoutes(databaseWith(async () => [{ ordering_enabled: true }]), source));
  try {
    const response = await fetch(`${base}/api/store?ignored=yes`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("set-cookie"), null);
    const body = await response.json() as Record<string, any>;
    assertProfileKeys(body);
    assert.deepEqual(body, {
      configured: true,
      business: { name: `${marker} business`, phone: "+44 20 1234 5678", email: "hello@example.test" },
      collection: { offered: true, address: { lines: [`${marker} line 1`, `${marker} line 2`], townCity: `${marker} town`, postcode: "SW1A 1AA" }, instructions: `${marker} instructions` },
      delivery: { offered: false, areaDescription: `${marker} delivery area` },
      openingHours: { timezone: "Europe/London", weekly: [
        { day: "monday", periods: [{ opens: "09:00", closes: "12:00" }, { opens: "13:00", closes: "17:00" }] },
        { day: "friday", periods: [{ opens: "10:30", closes: "18:00" }] },
      ], closures: [{ date: "2030-12-25", note: `${marker} closure note` }] },
      ordering: { state: "enabled", enabled: true },
    });
    assert.equal(JSON.stringify(body).includes("openNow"), false);
    assert.notEqual(body.business, profile.business);
    assert.notEqual(body.collection, profile.collection);
    assert.notEqual(body.collection.address, profile.collection.address);
    assert.notEqual(body.collection.address.lines, profile.collection.address?.lines);
    assert.notEqual(body.delivery, profile.delivery);
    assert.notEqual(body.openingHours, profile.openingHours);
    assert.notEqual(body.openingHours.weekly, profile.openingHours.weekly);
    assert.notEqual(body.openingHours.weekly[0], profile.openingHours.weekly[0]);
    assert.notEqual(body.openingHours.weekly[0].periods, profile.openingHours.weekly[0]?.periods);
    assert.notEqual(body.openingHours.weekly[0].periods[0], profile.openingHours.weekly[0]?.periods[0]);
    assert.notEqual(body.openingHours.closures, profile.openingHours.closures);
    assert.notEqual(body.openingHours.closures[0], profile.openingHours.closures[0]);
  } finally {
    await shutdown(server);
  }
});

test("unconfigured source produces its exact public projection", async () => {
  const { server, base } = await serve(createPublicStoreRoutes(databaseWith(async () => [{ ordering_enabled: false }]), { current: () => UNCONFIGURED_STORE_PROFILE }));
  try {
    const response = await fetch(`${base}/api/store`);
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, any>;
    assertProfileKeys(body);
    assert.deepEqual(body, {
      configured: false,
      business: { name: null, phone: null, email: null },
      collection: { offered: false, address: null, instructions: null },
      delivery: { offered: false, areaDescription: null },
      openingHours: { timezone: null, weekly: [], closures: [] },
      ordering: { state: "disabled", enabled: false },
    });
  } finally {
    await shutdown(server);
  }
});

test("ordering query maps only one boolean row and always fails closed without leaking errors", async () => {
  let result: unknown[] = [{ ordering_enabled: true }];
  let fail = false;
  let calls = 0;
  const database = databaseWith(async () => {
    calls++;
    if (fail) throw new Error("DB-SECRET-MARKER");
    return result;
  });
  const { server, base } = await serve(createPublicStoreRoutes(database, { current: () => UNCONFIGURED_STORE_PROFILE }));
  try {
    const cases: { rows: unknown[]; state: string; enabled: boolean; rejected?: boolean }[] = [
      { rows: [{ ordering_enabled: true }], state: "enabled", enabled: true },
      { rows: [{ ordering_enabled: false }], state: "disabled", enabled: false },
      { rows: [], state: "unknown", enabled: false },
      { rows: [{ ordering_enabled: null }], state: "unknown", enabled: false },
      { rows: [{ ordering_enabled: "true" }], state: "unknown", enabled: false },
      { rows: [{ ordering_enabled: true }, { ordering_enabled: false }], state: "unknown", enabled: false },
      { rows: [], state: "unknown", enabled: false, rejected: true },
    ];
    for (const item of cases) {
      result = item.rows;
      fail = item.rejected === true;
      const response = await fetch(`${base}/api/store`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      const headers = [...response.headers].map(pair => pair.join(":")).join(" ");
      const text = await response.text();
      const body = JSON.parse(text) as { ordering: { state: string; enabled: boolean } };
      assert.deepEqual(body.ordering, { state: item.state, enabled: item.enabled });
      if (item.rejected) {
        assert.equal(text.includes("DB-SECRET-MARKER"), false);
        assert.equal(headers.includes("DB-SECRET-MARKER"), false);
      }
    }
    assert.equal(calls, cases.length);
  } finally {
    await shutdown(server);
  }
});

test("extra profile properties are excluded and free text is copied unchanged", async () => {
  const original = configuredProfile();
  const withExtras = freezeDeep({
    ...original,
    privateRoot: "private-root",
    business: { ...original.business, privateBusiness: "private-business" },
    openingHours: { ...original.openingHours, privateHours: "private-hours" },
  }) as unknown as StoreProfile;
  const { server, base } = await serve(createPublicStoreRoutes(databaseWith(async () => [{ ordering_enabled: false }]), { current: () => withExtras }));
  try {
    const response = await fetch(`${base}/api/store`);
    const body = await response.json() as Record<string, any>;
    assertProfileKeys(body);
    assert.equal(body.business.name, `${marker} business`);
    assert.deepEqual(body.collection.address.lines, [`${marker} line 1`, `${marker} line 2`]);
    assert.equal(body.collection.address.townCity, `${marker} town`);
    assert.equal(body.collection.instructions, `${marker} instructions`);
    assert.equal(body.delivery.areaDescription, `${marker} delivery area`);
    assert.equal(body.openingHours.closures[0].note, `${marker} closure note`);
    assert.equal(JSON.stringify(body).includes("private"), false);
    assert.equal(JSON.stringify(body).includes("FREE-TEXT-MARKER"), true);
  } finally {
    await shutdown(server);
  }
});

test("GET is public without credentials; unsupported methods remain not found", async () => {
  const database = databaseWith(async () => [{ ordering_enabled: false }]);
  const auth = createAdminAuth(database);
  const routes = new Map(auth.routes);
  for (const [key, handler] of createPublicStoreRoutes(database, { current: () => UNCONFIGURED_STORE_PROFILE })) routes.set(key, handler);
  const { server, base } = await serve(routes, auth.authorize);
  try {
    const response = await fetch(`${base}/api/store`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal((await fetch(`${base}/api/store`, { method: "POST" })).status, 404);
    assert.equal((await fetch(`${base}/api/store`, { method: "PUT" })).status, 404);
    assert.equal((await fetch(`${base}/api/store`, { method: "DELETE" })).status, 404);
  } finally {
    await shutdown(server);
  }
});
