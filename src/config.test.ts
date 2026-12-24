import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { ConfigError, loadConfig } from "./config.ts";

// A valid CA comes from Node's own trust list; a malformed one is plain words.
const dir = mkdtempSync(join(tmpdir(), "cfg-test-"));
const validCa = join(dir, "valid-ca.pem");
const wordsCa = join(dir, "words-ca.pem");
writeFileSync(validCa, `${rootCertificates[0] as string}\n`);
writeFileSync(wordsCa, "these are just ordinary words and not a certificate\n");
after(() => rmSync(dir, { recursive: true, force: true }));

const valid: Record<string, string> = {
  DB_HOST: "db.example.internal",
  DB_PORT: "5432",
  DB_NAME: "mavis",
  DB_SECRET_ARN: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:example/db-AbCdEf",
  DB_CA_FILE: validCa,
  APP_REGION: "eu-west-1",
  PORT: "3000",
};

const malformed: Record<string, string> = {
  DB_HOST: "bad host!",
  DB_PORT: "70000x",
  DB_NAME: "1 bad name",
  DB_SECRET_ARN: "not-an-arn-value",
  DB_CA_FILE: wordsCa,
  APP_REGION: "Mars North",
  PORT: "99999",
};

function failure(env: Record<string, string>, name: string, value?: string): Error {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.variable, name);
    assert.ok(error.message.includes(name));
    if (value !== undefined) assert.ok(!error.message.includes(value));
    return error;
  }
  assert.fail(`expected ${name} to be rejected`);
}

test("accepts valid configuration", () => {
  const config = loadConfig(valid);
  assert.equal(config.port, 3000);
  assert.equal(config.db.host, "db.example.internal");
  assert.equal(config.db.port, 5432);
  assert.equal(config.db.name, "mavis");
  assert.equal(config.db.caFile, validCa);
  assert.equal(config.db.ca, `${rootCertificates[0] as string}\n`);
  assert.equal(config.region, "eu-west-1");
  assert.equal(config.storeProfile.configured, false);
});

test("PORT defaults to 8080", () => {
  const env = { ...valid };
  delete env["PORT"];
  assert.equal(loadConfig(env).port, 8080);
});

for (const name of Object.keys(valid)) {
  test(`${name}: missing is refused naming the variable`, () => {
    const env = { ...valid };
    delete env[name];
    if (name === "PORT") {
      assert.equal(loadConfig(env).port, 8080);
      return;
    }
    failure(env, name);
    failure({ ...env, [name]: "" }, name);
  });

  test(`${name}: malformed is refused without echoing the value`, () => {
    const value = malformed[name] as string;
    failure({ ...valid, [name]: value }, name, value);
  });
}

test("port zero and out-of-range values are malformed", () => {
  failure({ ...valid, DB_PORT: "0" }, "DB_PORT");
  failure({ ...valid, PORT: "-1" }, "PORT");
  failure({ ...valid, PORT: "" }, "PORT");
});

test("DB_CA_FILE naming a file that does not exist is malformed", () => {
  failure({ ...valid, DB_CA_FILE: join(dir, "absent.pem") }, "DB_CA_FILE");
});

test("DB_HOST: valid names and boundaries are accepted", () => {
  const longest = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
  assert.equal(longest.length, 253);
  for (const host of ["localhost", "a", "a-b", "A1.b2-c3", "10.0.0.1", "a".repeat(63), longest]) {
    assert.equal(loadConfig({ ...valid, DB_HOST: host }).db.host, host);
  }
});

test("DB_HOST: a name longer than 253 characters is refused", () => {
  const tooLong = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(62)].join(".");
  assert.equal(tooLong.length, 254);
  failure({ ...valid, DB_HOST: tooLong }, "DB_HOST");
});

test("DB_HOST: a label longer than 63 characters is refused", () => {
  failure({ ...valid, DB_HOST: "a".repeat(64) }, "DB_HOST");
  failure({ ...valid, DB_HOST: `ok.${"a".repeat(64)}.example` }, "DB_HOST");
});

test("DB_HOST: empty labels are refused", () => {
  for (const host of ["a..b", ".a", "a.", "a.b.", ".", ".."]) {
    failure({ ...valid, DB_HOST: host }, "DB_HOST");
  }
});

test("DB_HOST: labels may not start or end with a hyphen", () => {
  for (const host of ["-a", "a-", "a.-b", "a-.b", "a.b-", "-"]) {
    failure({ ...valid, DB_HOST: host }, "DB_HOST");
  }
});

test("DB_HOST: characters other than letters, digits and hyphens are refused", () => {
  for (const host of ["a_b", "a b", "a/b", "a:b", "a@b", "caf\u00e9.example"]) {
    failure({ ...valid, DB_HOST: host }, "DB_HOST");
  }
});

test("IMAGE_BASE_URL is optional and accepts a clean HTTPS URL", () => {
  assert.equal(loadConfig(valid).imageBaseUrl, undefined);
  assert.equal(loadConfig({ ...valid, IMAGE_BASE_URL: "https://images.example.test/menu" }).imageBaseUrl, "https://images.example.test/menu");
});

test("IMAGE_BASE_URL rejects malformed, insecure, and trailing empty delimiters", () => {
  for (const value of ["not a URL", "http://images.example.test", "https://user:pass@images.example.test", "https://images.example.test?", "https://images.example.test#"]) {
    failure({ ...valid, IMAGE_BASE_URL: value }, "IMAGE_BASE_URL", value);
  }
});

test("IMAGE_BUCKET is optional and accepts a valid bucket name", () => {
  assert.equal(loadConfig(valid).imageBucket, undefined);
  assert.equal(loadConfig({ ...valid, IMAGE_BUCKET: "mavis-menu-images-123" }).imageBucket, "mavis-menu-images-123");
});

test("IMAGE_BUCKET rejects malformed names without echoing the value", () => {
  for (const value of ["ab", "UpperCase", "bad_name", "bad..dots", "-starts-bad", "ends-bad-", "192.168.1.1", "has space"]) {
    failure({ ...valid, IMAGE_BUCKET: value }, "IMAGE_BUCKET", value);
  }
});

const validStoreProfile = {
  business: { name: "Mavis Bakery", phone: "+1 (555) 123-4567", email: "hello@example.test" },
  collection: { offered: true, address: { lines: ["1 High Street"], townCity: "Exampleton", postcode: "AB1 2CD" }, instructions: null },
  delivery: { offered: false, areaDescription: null },
  openingHours: { timezone: "Europe/London", weekly: [], closures: [] },
};
const profileJson = (value: unknown): string => JSON.stringify(value);
const invalidProfile = (change: (value: any) => void): string => {
  const value = JSON.parse(profileJson(validStoreProfile)) as any;
  change(value);
  return profileJson(value);
};

test("loadConfig integrates a configured store profile", () => {
  const config = loadConfig({ ...valid, STORE_PROFILE_JSON: profileJson(validStoreProfile) });
  assert.deepEqual(config.storeProfile, { configured: true, ...validStoreProfile });
  assert.equal(Object.isFrozen(config.storeProfile), true);
});

test("invalid store profiles fail with only the sanitized variable error", () => {
  const invalidValues = [
    "", "not-json", "[]", "null",
    invalidProfile((v) => { delete v.delivery; }),
    invalidProfile((v) => { delete v.business.email; }),
    invalidProfile((v) => { v.unexpected = "MARKER"; }),
    invalidProfile((v) => { v.business.unexpected = true; }),
    invalidProfile((v) => { v.collection.unexpected = true; }),
    invalidProfile((v) => { v.collection.address.unexpected = true; }),
    invalidProfile((v) => { v.delivery.fee = "MARKER"; }),
    invalidProfile((v) => { v.openingHours.unexpected = true; }),
    invalidProfile((v) => { v.business.name = "<MARKER>"; }),
    invalidProfile((v) => { v.business.name = "bad\u0001value"; }),
    invalidProfile((v) => { v.business.phone = "123"; }),
    invalidProfile((v) => { v.business.email = "bad-email"; }),
    invalidProfile((v) => { v.collection.address = null; }),
    invalidProfile((v) => { v.collection.address.lines = ["1", "2", "3", "4"]; }),
    invalidProfile((v) => { v.collection.address.postcode = "!"; }),
    invalidProfile((v) => { v.openingHours.timezone = "Not/A_Zone"; }),
    invalidProfile((v) => { v.openingHours.weekly = [{ day: "tuesday", periods: [{ opens: "09:00", closes: "10:00" }] }, { day: "tuesday", periods: [{ opens: "09:00", closes: "10:00" }] }]; }),
    invalidProfile((v) => { v.openingHours.weekly = [{ day: "tuesday", periods: [{ opens: "09:00", closes: "10:00" }] }, { day: "monday", periods: [{ opens: "09:00", closes: "10:00" }] }]; }),
    invalidProfile((v) => { v.openingHours.weekly = [{ day: "monday", periods: [{ opens: "24:00", closes: "25:00" }] }]; }),
    invalidProfile((v) => { v.openingHours.weekly = [{ day: "monday", periods: [{ opens: "10:00", closes: "10:00" }] }]; }),
    invalidProfile((v) => { v.openingHours.weekly = [{ day: "monday", periods: [{ opens: "09:00", closes: "12:00" }, { opens: "11:00", closes: "13:00" }] }]; }),
    invalidProfile((v) => { v.openingHours.weekly = [{ day: "monday", periods: Array.from({ length: 4 }, () => ({ opens: "09:00", closes: "10:00" })) }]; }),
    invalidProfile((v) => { v.openingHours.closures = [{ date: "2026-02-30", note: null }]; }),
    invalidProfile((v) => { v.openingHours.closures = [{ date: "2026-12-25", note: null }, { date: "2026-12-25", note: null }]; }),
    invalidProfile((v) => { v.openingHours.closures = [{ date: "2026-12-26", note: null }, { date: "2026-12-25", note: null }]; }),
    invalidProfile((v) => { v.openingHours.closures = Array.from({ length: 61 }, (_, i) => ({ date: `2027-${String(Math.floor(i / 28) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`, note: null })); }),
    '{"__proto__":{},"business":{},"collection":{},"delivery":{},"openingHours":{}}',
  ];
  for (const input of invalidValues) {
    const error = failure({ ...valid, STORE_PROFILE_JSON: input }, "STORE_PROFILE_JSON", "MARKER");
    assert.equal(error.message, "Invalid configuration: STORE_PROFILE_JSON is malformed");
  }
});

