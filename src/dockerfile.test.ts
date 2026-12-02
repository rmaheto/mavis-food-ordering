import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ADD_LINE =
  "ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b --chmod=0444 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds/global-bundle.pem";

const text = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
const lines = text.split("\n").map((line) => line.trim());

test("the Dockerfile has exactly one ADD, the pinned CA bundle instruction", () => {
  const adds = lines.filter((line) => line.startsWith("ADD"));
  assert.deepEqual(adds, [ADD_LINE]);
});

test("the CA bundle instruction sits after FROM and before USER node", () => {
  const from = lines.findIndex((line) => line.startsWith("FROM "));
  const add = lines.indexOf(ADD_LINE);
  const users = lines.filter((line) => line.startsWith("USER "));
  assert.deepEqual(users, ["USER node"]);
  const user = lines.indexOf("USER node");
  assert.ok(from >= 0 && from < add && add < user);
});

test("the CA bundle comes from the RDS trust store and lands at the configured path", () => {
  const parts = ADD_LINE.split(" ");
  const found = (lines.find((line) => line.startsWith("ADD")) ?? "").split(/\s+/);
  assert.deepEqual(found, parts);
  assert.ok((found[3] ?? "").startsWith("https://truststore.pki.rds.amazonaws.com/"));
  assert.equal(found[4], "/etc/ssl/rds/global-bundle.pem");
});

test("no line downloads with curl or wget or overrides certificate verification", () => {
  const banned = /\b(curl|wget)\b|--insecure|--no-check-certificate|NODE_TLS_REJECT_UNAUTHORIZED|sslverify|--trusted-host/i;
  assert.deepEqual(
    lines.filter((line) => banned.test(line)),
    [],
  );
});
