import test from "node:test";
import assert from "node:assert/strict";
import { parseStoreProfile, UNCONFIGURED_STORE_PROFILE } from "./store-profile.ts";

const valid = {
  business: { name: "Mavis Bakery", phone: "+1 (555) 123-4567", email: "hello@example.test" },
  collection: {
    offered: true,
    address: { lines: ["1 High Street", "Unit 2"], townCity: "Exampleton", postcode: "AB1 2CD" },
    instructions: "Use the side door",
  },
  delivery: { offered: true, areaDescription: "Within Exampleton" },
  openingHours: {
    timezone: "Europe/London",
    weekly: [
      { day: "monday", periods: [{ opens: "09:00", closes: "12:00" }, { opens: "13:00", closes: "17:00" }] },
      { day: "friday", periods: [{ opens: "10:30", closes: "18:00" }] },
    ],
    closures: [{ date: "2026-12-25", note: "Christmas" }, { date: "2026-12-26", note: null }],
  },
};

function encoded(value: unknown): string {
  return JSON.stringify(value);
}

function invalid(mutator: (value: any) => void): string {
  const copy = JSON.parse(encoded(valid)) as any;
  mutator(copy);
  return encoded(copy);
}

test("parses the complete profile with exactly the public shape", () => {
  const profile = parseStoreProfile(encoded(valid));
  assert.deepEqual(profile, { configured: true, ...valid });
  assert.deepEqual(Object.keys(profile), ["configured", "business", "collection", "delivery", "openingHours"]);
  assert.deepEqual(Object.keys(profile.business), ["name", "phone", "email"]);
  assert.deepEqual(Object.keys(profile.collection), ["offered", "address", "instructions"]);
  assert.deepEqual(Object.keys(profile.collection.address!), ["lines", "townCity", "postcode"]);
  assert.deepEqual(Object.keys(profile.delivery), ["offered", "areaDescription"]);
  assert.deepEqual(Object.keys(profile.openingHours), ["timezone", "weekly", "closures"]);
  assert.deepEqual(Object.keys(profile.openingHours.weekly[0]!), ["day", "periods"]);
  assert.deepEqual(Object.keys(profile.openingHours.weekly[0]!.periods[0]!), ["opens", "closes"]);
  assert.deepEqual(Object.keys(profile.openingHours.closures[0]!), ["date", "note"]);
});

test("undefined gives the stable exact unconfigured profile", () => {
  const expected = {
    configured: false,
    business: { name: null, phone: null, email: null },
    collection: { offered: false, address: null, instructions: null },
    delivery: { offered: false, areaDescription: null },
    openingHours: { timezone: null, weekly: [], closures: [] },
  };
  assert.deepEqual(parseStoreProfile(undefined), expected);
  assert.deepEqual(UNCONFIGURED_STORE_PROFILE, expected);
  assert.equal(parseStoreProfile(undefined), UNCONFIGURED_STORE_PROFILE);
});

function assertDeeplyFrozen(profile: any): void {
  assert.equal(Object.isFrozen(profile), true);
  for (const value of Object.values(profile)) {
    if (value !== null && typeof value === "object") {
      assert.equal(Object.isFrozen(value), true);
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child !== null && typeof child === "object") assertDeeplyFrozen(child);
        }
      } else assertDeeplyFrozen(value);
    }
  }
}

test("configured and unconfigured profiles are deeply frozen and mutation throws", () => {
  const configured = parseStoreProfile(encoded(valid));
  for (const profile of [configured, UNCONFIGURED_STORE_PROFILE]) assertDeeplyFrozen(profile);
  assert.throws(() => { (configured as any).business.name = "Changed"; }, TypeError);
  assert.throws(() => { (configured.business as any).newKey = true; }, TypeError);
  assert.throws(() => { (configured.collection.address!.lines as any).push("extra"); }, TypeError);
  assert.throws(() => { (configured.openingHours.weekly as any).push({}); }, TypeError);
  assert.throws(() => { (UNCONFIGURED_STORE_PROFILE.business as any).name = "Changed"; }, TypeError);
  assert.throws(() => { (UNCONFIGURED_STORE_PROFILE.openingHours.weekly as any).push({}); }, TypeError);
  assert.throws(() => { (UNCONFIGURED_STORE_PROFILE as any).extra = true; }, TypeError);
});

test("enforces the UTF-8 byte limit", () => {
  const base = encoded(valid);
  const exactly4096 = base + " ".repeat(4096 - new TextEncoder().encode(base).byteLength);
  assert.equal(new TextEncoder().encode(exactly4096).byteLength, 4096);
  assert.equal(parseStoreProfile(exactly4096).configured, true);
  assert.throws(() => parseStoreProfile(`${exactly4096} `));
});

test("rejects malformed JSON and non-object roots", () => {
  for (const raw of ["", "{", "[]", "null", "\"text\""]) assert.throws(() => parseStoreProfile(raw));
});

test("rejects missing, extra, and dangerous keys at every object level", () => {
  const cases = [
    invalid((v) => { delete v.business; }),
    invalid((v) => { delete v.business.name; }),
    invalid((v) => { v.extra = 1; }),
    invalid((v) => { v.business.extra = 1; }),
    invalid((v) => { v.collection.extra = 1; }),
    invalid((v) => { v.collection.address.extra = 1; }),
    invalid((v) => { v.delivery.fee = 1; }),
    invalid((v) => { v.openingHours.extra = 1; }),
    invalid((v) => { v.openingHours.weekly[0].extra = 1; }),
    invalid((v) => { v.openingHours.weekly[0].periods[0].extra = 1; }),
    invalid((v) => { v.openingHours.closures[0].extra = 1; }),
    '{"__proto__":{},"business":{},"collection":{},"delivery":{},"openingHours":{}}',
  ];
  for (const raw of cases) assert.throws(() => parseStoreProfile(raw));
});

test("rejects invalid field values, schedules, and closures", () => {
  const bad = [
    invalid((v) => { v.business.name = " name"; }),
    invalid((v) => { v.business.name = "<bad>"; }),
    invalid((v) => { v.business.name = "bad\u0001name"; }),
    invalid((v) => { v.business.phone = "123"; }),
    invalid((v) => { v.business.email = "not-an-email"; }),
    invalid((v) => { v.collection.address = null; }),
    invalid((v) => { v.collection.address.lines = ["1", "2", "3", "4"]; }),
    invalid((v) => { v.collection.address.postcode = "!"; }),
    invalid((v) => { v.openingHours.timezone = "Not/A_Zone"; }),
    invalid((v) => { v.openingHours.weekly[1].day = "monday"; }),
    invalid((v) => { v.openingHours.weekly.reverse(); }),
    invalid((v) => { v.openingHours.weekly[0].periods[0].opens = "24:00"; }),
    invalid((v) => { v.openingHours.weekly[0].periods[0].closes = "09:00"; }),
    invalid((v) => { v.openingHours.weekly[0].periods = [{ opens: "09:00", closes: "12:00" }, { opens: "11:00", closes: "13:00" }]; }),
    invalid((v) => { v.openingHours.weekly[0].periods.push({ opens: "18:00", closes: "19:00" }, { opens: "20:00", closes: "21:00" }); }),
    invalid((v) => { v.openingHours.closures[0].date = "2026-02-30"; }),
    invalid((v) => { v.openingHours.closures[1].date = "2026-12-25"; }),
    invalid((v) => { v.openingHours.closures.reverse(); }),
    invalid((v) => { v.openingHours.closures = Array.from({ length: 61 }, (_, i) => ({ date: `2027-${String(Math.floor(i / 28) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`, note: null })); }),
  ];
  for (const raw of bad) assert.throws(() => parseStoreProfile(raw));
});
