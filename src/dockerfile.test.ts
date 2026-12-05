import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ADD_LINE =
  "ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b --chmod=0444 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds/global-bundle.pem";
const DIRECTORY_SETUP = "RUN mkdir -p -m 0755 /etc/ssl/rds";
const RUNTIME_CHECK =
  "RUN test -x /etc/ssl && test -x /etc/ssl/rds && test -r /etc/ssl/rds/global-bundle.pem && ! test -w /etc/ssl/rds/global-bundle.pem && node -e 'require(\"node:fs\").readFileSync(\"/etc/ssl/rds/global-bundle.pem\")'";
const FINAL_CMD = 'CMD ["node", "src/main.ts"]';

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

test("the certificate directories are created with mode 0755 immediately before ADD", () => {
  const add = lines.indexOf(ADD_LINE);
  assert.ok(add > 0, "the pinned certificate ADD instruction must exist");
  assert.equal(
    lines[add - 1],
    DIRECTORY_SETUP,
    "a root RUN must create /etc/ssl/rds with mode 0755 immediately before ADD",
  );
});

test("only the directory setup and certificate ADD set modes on the certificate paths", () => {
  const modeSetting = /--chmod(?:=|\s)|\bchmod\b|\bmkdir\b.*(?:^|\s)-m(?:\s|$)|\binstall\b.*(?:^|\s)-m(?:\s|$)/;
  const certificatePath = /\/etc\/ssl(?:\/|\s|$)/;
  const modeInstructions = lines.filter(
    (line) => modeSetting.test(line) && certificatePath.test(line),
  );
  assert.deepEqual(
    modeInstructions,
    [DIRECTORY_SETUP, ADD_LINE],
    "only mkdir mode 0755 and the ADD mode 0444 may set modes on /etc/ssl or below",
  );
});

test("the node user immediately verifies certificate access and reads the bundle", () => {
  const user = lines.indexOf("USER node");
  assert.ok(user >= 0, "the Dockerfile must retain USER node");
  assert.equal(
    lines[user + 1],
    RUNTIME_CHECK,
    "RUN after USER node must check directory traversal, bundle permissions, and read the bundle with Node",
  );
});

test("USER node remains the only USER instruction and the final command is unchanged", () => {
  const users = lines.filter((line) => line.startsWith("USER "));
  assert.deepEqual(users, ["USER node"], "USER node must remain the only USER instruction");
  const commands = lines.filter((line) => line.startsWith("CMD "));
  assert.deepEqual(commands, [FINAL_CMD], "the sole CMD must remain node src/main.ts");
  const instructions = lines.filter((line) => line.length > 0 && !line.startsWith("#"));
  assert.equal(
    instructions[instructions.length - 1],
    FINAL_CMD,
    "CMD node src/main.ts must remain the final Dockerfile instruction",
  );
});

test("no line downloads with curl or wget or overrides certificate verification", () => {
  const banned = /\b(curl|wget)\b|--insecure|--no-check-certificate|NODE_TLS_REJECT_UNAUTHORIZED|sslverify|--trusted-host/i;
  assert.deepEqual(
    lines.filter((line) => banned.test(line)),
    [],
  );
});
