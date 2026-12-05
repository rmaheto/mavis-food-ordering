import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import type { Client as PgClient } from "pg";
import { LEDGER_TABLE } from "./schema-readiness.ts";
import { provisionRoles, ProvisionRolesError, secretArnMatches, writeProvisionSecret } from "./provision-roles.ts";

const MASTER_ARN = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:rds!db-550e8400-e29b-41d4-a716-446655440000-a1b2c3";
const APP_ARN = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:app-db-a1b2c3";
const MIGRATION_ARN = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:migration-db-d4e5f6";
const sourceEnv = process.env;
const live = ["HOST", "DATABASE", "USER", "PASSWORD", "CA"].every((suffix) => {
  const value = sourceEnv[`ACP_TEST_PG${suffix}`];
  return value !== undefined && value !== "";
});
const value = (suffix: string) => sourceEnv[`ACP_TEST_PG${suffix}`] as string;
const randomName = (prefix: string) => `${prefix}_${randomBytes(5).toString("hex")}`;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

async function connect(database: string, username = value("USER"), password = value("PASSWORD")): Promise<PgClient> {
  const client = new pg.Client({
    host: value("HOST"), port: Number(sourceEnv["ACP_TEST_PGPORT"] ?? "5432"), database,
    user: username, password, ssl: { ca: readFileSync(value("CA"), "utf8"), rejectUnauthorized: true },
    connectionTimeoutMillis: 5000,
  });
  client.on("error", () => {});
  await client.connect();
  return client;
}
interface Fixture {
  readonly database: string; readonly bootstrap: string; readonly bootstrapPassword: string;
  readonly app: string; readonly migration: string; readonly secrets: Map<string, string>;
  readonly fetchCalls: string[]; readonly writerCalls: string[]; readonly logs: string[];
  readonly openAs: (role: string, password: string) => Promise<PgClient>;
  readonly run: (extra?: NodeJS.ProcessEnv, writer?: (arn: string, data: string) => Promise<void>) => Promise<void>;
}
async function withFixture(
  run: (fixture: Fixture) => Promise<void>,
  setup?: (admin: PgClient, db: string) => Promise<void>,
): Promise<void> {
  const database = randomName("acp_prov_db");
  const bootstrap = randomName("acp_boot");
  const bootstrapPassword = randomBytes(24).toString("base64url");
  const app = randomName("acp_app");
  const migration = randomName("acp_mig");
  const admin = await connect(value("DATABASE"));
  const opened: PgClient[] = [];
  const secrets = new Map<string, string>();
  const fetchCalls: string[] = [];
  const writerCalls: string[] = [];
  const logs: string[] = [];
  const oldLog = console.log;
  try {
    await admin.query(`CREATE ROLE ${quote(bootstrap)} LOGIN CREATEROLE NOSUPERUSER NOCREATEDB PASSWORD '${bootstrapPassword}'`);
    await admin.query(`CREATE DATABASE ${quote(database)} OWNER ${quote(bootstrap)}`);
    if (setup) await setup(admin, database);
    const environment: NodeJS.ProcessEnv = {
      DB_HOST: value("HOST"), DB_PORT: sourceEnv["ACP_TEST_PGPORT"] ?? "5432", DB_NAME: database,
      DB_CA_FILE: value("CA"), APP_REGION: "eu-west-1", MASTER_DB_SECRET_ARN: MASTER_ARN,
      DB_SECRET_ARN: APP_ARN, MIGRATION_DB_SECRET_ARN: MIGRATION_ARN,
      APP_DB_ROLE: app, MIGRATION_DB_ROLE: migration,
    };
    const openAs = async (role: string, password: string) => {
      const client = await connect(database, role, password);
      opened.push(client);
      return client;
    };
    const execute = async (extra: NodeJS.ProcessEnv = {}, writer?: (arn: string, data: string) => Promise<void>) => {
      await provisionRoles({
        env: { ...environment, ...extra },
        fetchSecret: async (arn) => {
          fetchCalls.push(arn);
          return JSON.stringify({ username: bootstrap, password: bootstrapPassword });
        },
        putSecret: async (arn, data) => {
          writerCalls.push(arn);
          if (writer) await writer(arn, data);
          else secrets.set(arn, data);
        },
      });
    };
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    await run({ database, bootstrap, bootstrapPassword, app, migration, secrets, fetchCalls, writerCalls, logs, openAs, run: execute });
  } finally {
    console.log = oldLog;
    for (const client of opened) await client.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${quote(database)} WITH (FORCE)`).catch(() => {});
    for (const role of [app, migration, bootstrap]) {
      await admin.query(`DROP OWNED BY ${quote(role)}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${quote(role)}`).catch(() => {});
    }
    await admin.end().catch(() => {});
  }
}
function credentials(raw: string | undefined) {
  assert.ok(raw);
  return JSON.parse(raw) as { username: string; password: string };
}

const invalidEnv = (): NodeJS.ProcessEnv => ({
  DB_HOST: "db.example.test", DB_PORT: "5432", DB_NAME: "database", DB_CA_FILE: "/missing/ca",
  APP_REGION: "eu-west-1", MASTER_DB_SECRET_ARN: MASTER_ARN, DB_SECRET_ARN: APP_ARN,
  MIGRATION_DB_SECRET_ARN: MIGRATION_ARN, APP_DB_ROLE: "app_role", MIGRATION_DB_ROLE: "migration_role",
});
async function assertRejectedBeforeCalls(env: NodeJS.ProcessEnv, named?: string): Promise<void> {
  const fetchCalls: string[] = [];
  const writerCalls: string[] = [];
  let message = "";
  await assert.rejects(
    provisionRoles({
      env,
      fetchSecret: async (arn) => { fetchCalls.push(arn); return undefined; },
      putSecret: async (arn) => { writerCalls.push(arn); },
    }),
    (error: unknown) => {
      if (!(error instanceof ProvisionRolesError) || error.step !== "configuration") return false;
      message = error.message;
      return (named === undefined || error.message.includes(named)) &&
        !["MASTER_DB_SECRET_ARN", "DB_SECRET_ARN", "MIGRATION_DB_SECRET_ARN"].some((key) => {
          const arn = env[key];
          return arn !== undefined && arn.length > 0 && error.message.includes(arn);
        });
    },
  );
  assert.ok(message);
  assert.deepEqual(fetchCalls, []);
  assert.deepEqual(writerCalls, []);
}

test("all required configuration values reject absent, empty, and whitespace values before secret calls", async () => {
  const variables = ["DB_HOST", "DB_PORT", "DB_NAME", "DB_CA_FILE", "APP_REGION", "MASTER_DB_SECRET_ARN", "DB_SECRET_ARN", "MIGRATION_DB_SECRET_ARN", "APP_DB_ROLE", "MIGRATION_DB_ROLE"];
  for (const variable of variables) {
    for (const invalid of [undefined, "", " \t\n"]) {
      const env = invalidEnv();
      if (invalid === undefined) delete env[variable];
      else env[variable] = invalid;
      await assertRejectedBeforeCalls(env, variable);
    }
  }
});

test("returned secret ARN identity uses exact equality and fails closed", () => {
  assert.equal(secretArnMatches(APP_ARN, APP_ARN), true);
  assert.equal(secretArnMatches(APP_ARN, APP_ARN.replace("app-db-a1b2c3", "app-db-d4e5f6")), false);
  assert.equal(secretArnMatches(APP_ARN, APP_ARN.replace(/-[A-Za-z0-9]{6}$/, "")), false);
  assert.equal(secretArnMatches(APP_ARN, undefined), false);
});

test("master read identity mismatch and absent ARN fail before parsing or database access", async () => {
  for (const returnedArn of ["arn:aws:secretsmanager:eu-west-1:123456789012:secret:other-a1b2c3", undefined]) {
    const env = { ...invalidEnv(), DB_HOST: "127.0.0.1", DB_PORT: "1", DB_CA_FILE: "/dev/null" };
    const fetchCalls: string[] = [];
    const writerCalls: string[] = [];
    await assert.rejects(provisionRoles({
      env,
      fetchSecret: async (arn) => { fetchCalls.push(arn); return { arn: returnedArn, secretString: "not parseable credentials" }; },
      putSecret: async (arn) => { writerCalls.push(arn); },
    }), (error: unknown) => error instanceof ProvisionRolesError && error.step === "master secret" &&
      !error.message.includes(MASTER_ARN) && !error.message.includes("not parseable credentials"));
    assert.deepEqual(fetchCalls, [MASTER_ARN]);
    assert.deepEqual(writerCalls, []);
  }
  const noSuffix = APP_ARN.replace(/-[A-Za-z0-9]{6}$/, "");
  assert.equal(secretArnMatches(APP_ARN, noSuffix), false);
});

test("secret write identity mismatch uses safe rotation recovery error", async () => {
  const configured = { masterArn: MASTER_ARN, appArn: APP_ARN, migrationArn: MIGRATION_ARN };
  for (const returnedArn of [undefined, APP_ARN.replace(/-[A-Za-z0-9]{6}$/, ""), MIGRATION_ARN]) {
    await assert.rejects(writeProvisionSecret(APP_ARN, "private-password", configured,
      async () => ({ arn: returnedArn })), (error: unknown) => error instanceof ProvisionRolesError &&
        error.step === "secret write" && error.message.includes("rerun with rotation is required") &&
        !error.message.includes(APP_ARN) && !error.message.includes("private-password"));
  }
});

test("unsafe secret settings are rejected before retrieval or writes", async () => {
  const variables = ["MASTER_DB_SECRET_ARN", "DB_SECRET_ARN", "MIGRATION_DB_SECRET_ARN"] as const;
  for (const variable of variables) {
    const malformed = invalidEnv();
    malformed[variable] = "not-an-arn";
    await assertRejectedBeforeCalls(malformed, variable);
    const base = invalidEnv()[variable] as string;
    for (const whitespace of [" ", "\t", "\n"]) {
      for (const makeValue of [
        (arn: string) => `${whitespace}${arn}`,
        (arn: string) => `${arn}${whitespace}`,
        (arn: string) => `${arn.slice(0, 12)}${whitespace}${arn.slice(12)}`,
      ]) {
        await assertRejectedBeforeCalls({ ...invalidEnv(), [variable]: makeValue(base) }, variable);
      }
    }
    const partial = invalidEnv();
    partial[variable] = partial[variable]?.replace(/-[A-Za-z0-9]{6}$/, "");
    await assertRejectedBeforeCalls(partial, variable);
  }
  const pairs: Array<[typeof variables[number], typeof variables[number]]> = [
    ["MASTER_DB_SECRET_ARN", "DB_SECRET_ARN"],
    ["MASTER_DB_SECRET_ARN", "MIGRATION_DB_SECRET_ARN"],
    ["DB_SECRET_ARN", "MIGRATION_DB_SECRET_ARN"],
  ];
  for (const [left, right] of pairs) {
    const equal = invalidEnv();
    const equalArn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:equal-name-a1b2c3";
    equal[left] = equalArn;
    equal[right] = equalArn;
    await assertRejectedBeforeCalls(equal, `${left}, ${right}`);

    const suffixCollision = invalidEnv();
    suffixCollision[left] = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:shared-name-abcdef";
    suffixCollision[right] = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:shared-name-abcdef-ghijkl";
    await assertRejectedBeforeCalls(suffixCollision, `${left}, ${right}`);

    const differentSuffixes = invalidEnv();
    differentSuffixes[left] = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:shared-name-abcdef";
    differentSuffixes[right] = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:shared-name-ghijkl";
    await assertRejectedBeforeCalls(differentSuffixes, `${left}, ${right}`);
  }

  const otherAccount = invalidEnv();
  otherAccount["MASTER_DB_SECRET_ARN"] = MASTER_ARN.replace("123456789012", "210987654321");
  await assertRejectedBeforeCalls(otherAccount, "MASTER_DB_SECRET_ARN");
  const otherRegion = invalidEnv();
  otherRegion["MASTER_DB_SECRET_ARN"] = MASTER_ARN.replace("eu-west-1", "us-east-1");
  await assertRejectedBeforeCalls(otherRegion, "MASTER_DB_SECRET_ARN");
  const otherPartition = invalidEnv();
  otherPartition["MASTER_DB_SECRET_ARN"] = MASTER_ARN.replace("arn:aws:", "arn:aws-cn:");
  await assertRejectedBeforeCalls(otherPartition, "MASTER_DB_SECRET_ARN");
  const govPartition = invalidEnv();
  govPartition["DB_SECRET_ARN"] = APP_ARN.replace("arn:aws:", "arn:aws-us-gov:");
  await assertRejectedBeforeCalls(govPartition, "DB_SECRET_ARN");
  const wrongAppRegion = invalidEnv();
  wrongAppRegion["APP_REGION"] = "us-east-1";
  await assertRejectedBeforeCalls(wrongAppRegion, "APP_REGION");

  for (const variable of ["DB_SECRET_ARN", "MIGRATION_DB_SECRET_ARN"] as const) {
    const env = invalidEnv();
    env[variable] = env[variable]?.replace(/secret:[^:]+$/, "secret:rds!managed-db-a1b2c3");
    await assertRejectedBeforeCalls(env, variable);
  }
});

test("a valid managed master ARN passes settings and is fetched as the sole destination", async () => {
  const fetchCalls: string[] = [];
  const writerCalls: string[] = [];
  await assert.rejects(
    provisionRoles({
      env: { ...invalidEnv(), DB_HOST: "127.0.0.1", DB_PORT: "1", DB_CA_FILE: "/dev/null" },
      fetchSecret: async (arn) => {
        fetchCalls.push(arn);
        return JSON.stringify({ username: "bootstrap_user", password: "bootstrap-value" });
      },
      putSecret: async (arn) => { writerCalls.push(arn); },
    }),
    (error: unknown) => error instanceof ProvisionRolesError && error.step === "database connection",
  );
  assert.deepEqual(fetchCalls, [MASTER_ARN]);
  assert.deepEqual(writerCalls, []);
});

test("secret writer guard permits only the configured application and migration identifiers", async () => {
  const configured = { masterArn: MASTER_ARN, appArn: APP_ARN, migrationArn: MIGRATION_ARN };
  const calls: string[] = [];
  const writer = async (arn: string) => { calls.push(arn); };
  for (const target of [MASTER_ARN, MASTER_ARN.replace(/-[A-Za-z0-9]{6}$/, ""), `${MASTER_ARN}-abcdef`,
    "arn:aws:secretsmanager:eu-west-1:123456789012:secret:unrelated-db-a1b2c3"]) {
    await assert.rejects(writeProvisionSecret(target, "value", configured, writer),
      (error: unknown) => error instanceof ProvisionRolesError && error.step === "secret write guard");
  }
  assert.deepEqual(calls, []);
  await writeProvisionSecret(APP_ARN, "value", configured, writer);
  await writeProvisionSecret(MIGRATION_ARN, "value", configured, writer);
  assert.deepEqual(calls, [APP_ARN, MIGRATION_ARN]);
});

test("role names are checked before secret retrieval", async () => {
  const env = { APP_DB_ROLE: "same", MIGRATION_DB_ROLE: "same" } as NodeJS.ProcessEnv;
  await assert.rejects(
    provisionRoles({ env, fetchSecret: async () => { throw new Error("must not fetch"); }, putSecret: async () => {} }),
    (error: unknown) => error instanceof ProvisionRolesError && error.step === "configuration",
  );
});

test("integration: least-privilege logins, ledger access and safe logs", { skip: !live }, async () => {
  await withFixture(async (f) => {
    await f.run();
    assert.deepEqual(f.fetchCalls, [MASTER_ARN]);
    assert.deepEqual(f.writerCalls, [APP_ARN, MIGRATION_ARN]);
    const appCred = credentials(f.secrets.get(APP_ARN));
    const migrationCred = credentials(f.secrets.get(MIGRATION_ARN));
    const app = await f.openAs(f.app, appCred.password);
    const migration = await f.openAs(f.migration, migrationCred.password);
    await migration.query("CREATE TABLE provisioned_data (value integer)");
    await migration.query("INSERT INTO provisioned_data VALUES (1)");
    await app.query("SELECT * FROM provisioned_data");
    await app.query("INSERT INTO provisioned_data VALUES (2)");
    await app.query(`SELECT * FROM ${LEDGER_TABLE}`);
    await assert.rejects(app.query(`INSERT INTO ${LEDGER_TABLE} (number,name,sha256) VALUES (88,'x','y')`));
    await assert.rejects(app.query("CREATE TABLE app_forbidden (value integer)"));
    const roles = await migration.query(
      "SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = ANY($1)",
      [[f.app, f.migration]],
    );
    assert.equal(roles.rows.length, 2);
    for (const role of roles.rows as Array<Record<string, unknown>>) {
      for (const attribute of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls"]) assert.equal(role[attribute], false);
      assert.equal(role["rolinherit"], false);
    }
    const memberships = await migration.query(
      "SELECT member_role.rolname AS member, granted_role.rolname AS granted, m.admin_option, m.set_option, m.inherit_option FROM pg_auth_members m JOIN pg_roles member_role ON member_role.oid=m.member JOIN pg_roles granted_role ON granted_role.oid=m.roleid WHERE m.roleid IN (SELECT oid FROM pg_roles WHERE rolname=ANY($1))",
      [[f.app, f.migration]],
    );
    assert.equal(memberships.rows.length, 2, "only creator grants on provisioned roles remain");
    for (const membership of memberships.rows as Array<Record<string, unknown>>) {
      assert.equal(membership["member"], f.bootstrap);
      assert.ok([f.app, f.migration].includes(membership["granted"] as string));
      assert.equal(membership["set_option"], false);
      assert.equal(membership["inherit_option"], false);
      assert.equal(membership["admin_option"], true);
    }
    const bootstrap = await f.openAs(f.bootstrap, f.bootstrapPassword);
    const effectiveMembership = await bootstrap.query(
      "SELECT pg_has_role($1, 'SET') AS can_set, pg_has_role($1, 'USAGE') AS can_use",
      [f.migration],
    );
    assert.equal(effectiveMembership.rows[0]?.["can_set"], false);
    assert.equal(effectiveMembership.rows[0]?.["can_use"], false);
    await assert.rejects(bootstrap.query(`SET ROLE ${quote(f.migration)}`));
    for (const secret of f.secrets.values()) assert.ok(!f.logs.join("\n").includes(credentials(secret).password));
    assert.ok(!f.logs.join("\n").includes("SCRAM-SHA-256$"));
  });
});

test("integration: unrelated bootstrap memberships do not invalidate provisioned roles", { skip: !live }, async () => {
  const unrelated = randomName("acp_unrelated");
  try {
    await withFixture(async (f) => {
      const admin = await connect(value("DATABASE"));
      try {
        await admin.query(`CREATE ROLE ${quote(unrelated)}`);
        await admin.query(`GRANT ${quote(unrelated)} TO ${quote(f.bootstrap)}`);
      } finally { await admin.end(); }
      await f.run();
      const bootstrap = await f.openAs(f.bootstrap, f.bootstrapPassword);
      const result = await bootstrap.query(
        "SELECT pg_has_role($1, 'SET') AS can_set, pg_has_role($1, 'USAGE') AS can_use",
        [f.migration],
      );
      assert.equal(result.rows[0]?.["can_set"], false);
      assert.equal(result.rows[0]?.["can_use"], false);
      await assert.rejects(bootstrap.query(`SET ROLE ${quote(f.migration)}`));
    });
  } finally {
    const admin = await connect(value("DATABASE"));
    await admin.query(`DROP ROLE IF EXISTS ${quote(unrelated)}`).catch(() => {});
    await admin.end();
  }
});

test("integration: unexpected memberships on provisioned roles are rejected", { skip: !live }, async () => {
  for (const usable of [false, true]) {
    const unrelated = randomName("acp_delegate");
    try {
      await withFixture(async (f) => {
        await f.run();
        const admin = await connect(value("DATABASE"));
        try {
          await admin.query(`CREATE ROLE ${quote(unrelated)}`);
          if (usable) await admin.query(`GRANT ${quote(f.app)} TO ${quote(unrelated)}`);
          else await admin.query(`GRANT ${quote(f.app)} TO ${quote(unrelated)} WITH ADMIN OPTION, SET FALSE, INHERIT FALSE`);
        } finally { await admin.end(); }
        await assert.rejects(f.run(), /unexpected residual membership/);
      });
    } finally {
      const admin = await connect(value("DATABASE"));
      await admin.query(`DROP ROLE IF EXISTS ${quote(unrelated)}`).catch(() => {});
      await admin.end();
    }
  }
});

test("integration: rerun preserves roles and secrets, rotation invalidates old passwords", { skip: !live }, async () => {
  await withFixture(async (f) => {
    await f.run();
    const first = new Map(f.secrets);
    await f.run();
    assert.deepEqual(f.secrets, first);
    const oldApp = credentials(first.get(APP_ARN));
    const oldMigration = credentials(first.get(MIGRATION_ARN));
    await f.run({ ROTATE_DB_CREDENTIALS: "true" });
    const newApp = credentials(f.secrets.get(APP_ARN));
    const newMigration = credentials(f.secrets.get(MIGRATION_ARN));
    assert.notEqual(newApp.password, oldApp.password);
    assert.notEqual(newMigration.password, oldMigration.password);
    await assert.rejects(connect(f.database, f.app, oldApp.password));
    await assert.rejects(connect(f.database, f.migration, oldMigration.password));
    await (await f.openAs(f.app, newApp.password)).query("SELECT 1");
  });
});

test("integration: invalid and equal names, privileged roles and foreign ownership are refused", { skip: !live }, async () => {
  await withFixture(async (f) => {
    await assert.rejects(f.run({ APP_DB_ROLE: "BadName" }), /role names/);
    await assert.rejects(f.run({ MIGRATION_DB_ROLE: f.app }), /roles must differ/);
  });
  await withFixture(async (f) => {
    const admin = await connect(value("DATABASE"));
    try {
      await admin.query(`CREATE ROLE ${quote(f.app)} LOGIN CREATEROLE`);
      await assert.rejects(f.run(), /incompatible role/);
    } finally {
      await admin.query(`DROP ROLE IF EXISTS ${quote(f.app)}`).catch(() => {});
      await admin.end();
    }
  });
  const foreign = randomName("acp_foreign");
  try {
    await withFixture(async (f) => {
      await assert.rejects(f.run(), /foreign-owned object/);
      assert.equal(f.secrets.size, 0);
    }, async (admin, db) => {
      await admin.query(`CREATE ROLE ${quote(foreign)} LOGIN`);
      const owner = await connect(db);
      try {
        await owner.query("CREATE TABLE public.foreign_data (value integer)");
        await owner.query(`ALTER TABLE public.foreign_data OWNER TO ${quote(foreign)}`);
      } finally { await owner.end(); }
    });
  } finally {
    const admin = await connect(value("DATABASE"));
    await admin.query(`DROP ROLE IF EXISTS ${quote(foreign)}`).catch(() => {});
    await admin.end();
  }
});

test("integration: failed secret write reports committed rotation recovery", { skip: !live }, async () => {
  await withFixture(async (f) => {
    let persisted: string | undefined;
    await assert.rejects(f.run({}, async (_arn, data) => { persisted = data; throw new Error("write failed"); }), /rerun with rotation is required/);
    assert.ok(persisted);
    const password = credentials(persisted).password;
    const login = await f.openAs(f.app, password);
    await login.query("SELECT 1");
  });
});
