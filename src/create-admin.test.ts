import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import pg from "pg";
import type { Client as PgClient } from "pg";
import { Database } from "./database.ts";
import type { SecretFetcher, TransactionConnection } from "./database.ts";
import { createAdminAuth } from "./admin-auth.ts";
import { createApp, defaultRoutes, shutdown } from "./http.ts";
import { createFirstAdmin } from "./create-admin.ts";
import type { AdminProvisioningDatabase } from "./create-admin.ts";

const PASSWORD = "distinctive admin secret password";
const ARN = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:admin-test-AbCdEf";
const input = (email = " First.Admin@Example.com ") => ({
  ADMIN_EMAIL: email,
  ADMIN_PASSWORD_SECRET_ARN: ARN,
});

interface MessageOutput {
  readonly messages: string[];
  log(message: string): void;
  error(message: string): void;
}
function messages(): MessageOutput {
  const collected: string[] = [];
  return { messages: collected, log: (message) => collected.push(message), error: (message) => collected.push(message) };
}

class FakeDatabase implements AdminProvisioningDatabase {
  readonly admins: { id: number; email: string; password_hash: string }[];
  readonly statements: { sql: string; values: readonly unknown[] }[] = [];
  transactions = 0;
  constructor(admins: { id: number; email: string; password_hash: string }[] = []) { this.admins = admins; }

  async transaction<T>(callback: (connection: TransactionConnection) => Promise<T> | T): Promise<T> {
    this.transactions += 1;
    return callback({
      query: async (sql, values = []) => {
        this.statements.push({ sql, values });
        if (sql.startsWith("SELECT pg_advisory_xact_lock")) return [];
        if (sql.startsWith("SELECT id FROM admin_users WHERE lower(email)")) {
          return this.admins.filter((admin) => admin.email.toLowerCase() === values[0]);
        }
        if (sql.startsWith("SELECT id FROM admin_users LIMIT")) return this.admins;
        if (sql.startsWith("INSERT INTO admin_users")) {
          this.admins.push({ id: this.admins.length + 1, email: String(values[0]), password_hash: String(values[1]) });
          return [{ id: this.admins.length }];
        }
        throw new Error("unexpected statement");
      },
    });
  }
}

const secretFetcher: SecretFetcher = async () => JSON.stringify({ password: PASSWORD });
function assertNoSecrets(output: MessageOutput, hash?: string): void {
  const text = output.messages.join("\n");
  assert.ok(!text.includes(PASSWORD));
  assert.ok(!text.includes(JSON.stringify({ password: PASSWORD })));
  if (hash !== undefined) assert.ok(!text.includes(hash));
}

test("validates email, secret identifier, secret JSON and password length without touching the database", async () => {
  const invalidInputs: Array<{ env: NodeJS.ProcessEnv; secret?: string; step: string }> = [
    { env: { ...input(), ADMIN_EMAIL: "  " }, step: "email validation" },
    { env: input("plain-address"), step: "email validation" },
    { env: { ADMIN_EMAIL: "a@example.com" }, step: "password secret identifier" },
    { env: input(), secret: undefined, step: "password secret" },
    { env: input(), secret: "not-json", step: "password secret" },
    { env: input(), secret: "null", step: "password secret" },
    { env: input(), secret: JSON.stringify({ password: 7 }), step: "password secret" },
    { env: input(), secret: JSON.stringify({ password: "short" }), step: "password validation" },
    { env: input(), secret: JSON.stringify({ password: "p".repeat(1025) }), step: "password validation" },
  ];
  for (const item of invalidInputs) {
    const output = messages();
    const database = new FakeDatabase();
    const result = await createFirstAdmin({
      env: item.env,
      fetchSecret: async () => item.secret,
      database,
      output,
    });
    assert.equal(result, 1);
    assert.match(output.messages[0] ?? "", new RegExp(item.step));
    assert.equal(database.transactions, 0);
    assertNoSecrets(output);
  }
});

test("creates a normalized first administrator within one locked transaction", async () => {
  const database = new FakeDatabase();
  const output = messages();
  let requestedArn = "";
  const result = await createFirstAdmin({
    env: input(),
    fetchSecret: async (arn) => { requestedArn = arn; return JSON.stringify({ password: PASSWORD }); },
    database,
    output,
  });
  assert.equal(result, 0);
  assert.equal(requestedArn, ARN);
  assert.equal(database.transactions, 1);
  assert.deepEqual(database.admins.map(({ email }) => email), ["first.admin@example.com"]);
  const hash = database.admins[0]?.password_hash;
  assert.match(hash ?? "", /^scrypt\$/);
  assert.ok(!hash?.includes(PASSWORD));
  assert.deepEqual(database.statements.map(({ sql }) => sql.startsWith("INSERT INTO admin_users") ? "INSERT INTO admin_users" : sql.split(" ").slice(0, 4).join(" ")), [
    "SELECT pg_advisory_xact_lock($1)",
    "SELECT id FROM admin_users",
    "SELECT id FROM admin_users",
    "INSERT INTO admin_users",
  ]);
  assert.equal(database.statements[3]?.sql, "INSERT INTO admin_users (email, password_hash) VALUES ($1, $2)");
  assert.deepEqual(database.statements[0]?.values, [73190517]);
  assert.deepEqual(database.statements[1]?.values, ["first.admin@example.com"]);
  assert.equal(output.messages[0], "First administrator provisioned");
  assertNoSecrets(output, hash);
});

test("existing matching administrator is idempotent, and any other administrator is refused", async () => {
  const same = new FakeDatabase([{ id: 1, email: "FIRST.ADMIN@example.com", password_hash: "existing" }]);
  const sameOutput = messages();
  assert.equal(await createFirstAdmin({ env: input(), fetchSecret: secretFetcher, database: same, output: sameOutput }), 0);
  assert.equal(same.admins.length, 1);
  assert.equal(same.transactions, 1);
  assert.match(sameOutput.messages[0] ?? "", /already provisioned/);
  assertNoSecrets(sameOutput);

  const other = new FakeDatabase([{ id: 1, email: "someone-else@example.com", password_hash: "existing" }]);
  const otherOutput = messages();
  assert.equal(await createFirstAdmin({ env: input(), fetchSecret: secretFetcher, database: other, output: otherOutput }), 1);
  assert.equal(other.admins.length, 1);
  assert.equal(other.transactions, 1);
  assert.match(otherOutput.messages[0] ?? "", /Further administrators are created by a signed-in administrator/);
  assertNoSecrets(otherOutput);
});

test("secret fetch and transaction failures report only the failed step", async () => {
  const fetchOutput = messages();
  assert.equal(await createFirstAdmin({
    env: input(), fetchSecret: async () => { throw new Error(PASSWORD); }, database: new FakeDatabase(), output: fetchOutput,
  }), 1);
  assert.match(fetchOutput.messages[0] ?? "", /password secret/);
  assertNoSecrets(fetchOutput);

  const failingDatabase: AdminProvisioningDatabase = {
    transaction: async () => { throw new Error(PASSWORD); },
  };
  const dbOutput = messages();
  assert.equal(await createFirstAdmin({ env: input(), fetchSecret: secretFetcher, database: failingDatabase, output: dbOutput }), 1);
  assert.match(dbOutput.messages[0] ?? "", /database transaction/);
  assertNoSecrets(dbOutput);
});

const pgEnv = process.env;
const live = ["HOST", "DATABASE", "USER", "PASSWORD", "CA"].every((suffix) => {
  const value = pgEnv[`ACP_TEST_PG${suffix}`];
  return value !== undefined && value !== "";
});
const pgValue = (suffix: string): string => pgEnv[`ACP_TEST_PG${suffix}`] as string;
const liveDbSecret: SecretFetcher = async () => JSON.stringify({ username: pgValue("USER"), password: pgValue("PASSWORD") });

async function directClient(database: string): Promise<PgClient> {
  const client = new pg.Client({
    host: pgValue("HOST"),
    port: Number(pgEnv["ACP_TEST_PGPORT"] ?? "5432"),
    database,
    user: pgValue("USER"),
    password: pgValue("PASSWORD"),
    ssl: { ca: readFileSync(pgValue("CA"), "utf8"), rejectUnauthorized: true },
  });
  client.on("error", () => {});
  await client.connect();
  return client;
}

test("PostgreSQL 16 integration provisions the first administrator and signs in", { skip: !live }, async () => {
  const databaseName = `acp_admin_${randomBytes(6).toString("hex")}`;
  const root = await directClient(pgValue("DATABASE"));
  let client: PgClient | undefined;
  let database: Database | undefined;
  let server: ReturnType<typeof createApp> | undefined;
  try {
    await root.query(`CREATE DATABASE ${databaseName}`);
    client = await directClient(databaseName);
    const version = await client.query("SHOW server_version_num");
    assert.match(String(version.rows[0]?.["server_version_num"]), /^16/);
    for (const name of ["001_core_data_model.sql", "003_admin_auth.sql"]) {
      const sql = readFileSync(new URL(`../db/migrations/${name}`, import.meta.url), "utf8");
      await client.query(sql);
    }

    const ca = readFileSync(pgValue("CA"), "utf8");
    const arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:db-test-AbCdEf";
    database = new Database({
      host: pgValue("HOST"),
      port: Number(pgEnv["ACP_TEST_PGPORT"] ?? "5432"),
      name: databaseName,
      ca,
      secretArn: arn,
      region: "eu-west-1",
    }, { fetchSecret: liveDbSecret });
    const commandOutput = messages();
    assert.equal(await createFirstAdmin({
      env: {
        DB_HOST: pgValue("HOST"),
        DB_PORT: pgEnv["ACP_TEST_PGPORT"] ?? "5432",
        DB_NAME: databaseName,
        DB_SECRET_ARN: arn,
        DB_CA_FILE: pgValue("CA"),
        APP_REGION: "eu-west-1",
        ADMIN_EMAIL: "integration@example.com",
        ADMIN_PASSWORD_SECRET_ARN: ARN,
      },
      fetchSecret: secretFetcher,
      database,
      output: commandOutput,
    }), 0);
    assertNoSecrets(commandOutput);

    const auth = createAdminAuth(database);
    const routes = defaultRoutes();
    for (const [key, handler] of auth.routes) routes.set(key, handler);
    const liveServer = createApp(routes, auth.authorize);
    server = liveServer;
    await new Promise<void>((resolveListen) => liveServer.listen(0, "127.0.0.1", resolveListen));
    const port = (liveServer.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/admin/api/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "integration@example.com", password: PASSWORD }),
    });
    assert.equal(response.status, 200);
  } finally {
    if (server !== undefined) await shutdown(server);
    await database?.close();
    await client?.end().catch(() => {});
    await root.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`).catch(() => {});
    await root.end().catch(() => {});
  }
});
