import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Client as PgClient } from "pg";
import { Database } from "./database.ts";
import type { SecretFetcher } from "./database.ts";
import {
  DEFAULT_MIGRATIONS_DIR,
  LOCK_KEY,
  MigrationError,
  migrate,
  planMigrations,
  readMigrationFiles,
} from "./migration.ts";
import type { LedgerRow } from "./migration.ts";
import { schemaReady } from "./schema-readiness.ts";

const env = process.env;
const live = ["HOST", "DATABASE", "USER", "PASSWORD", "CA"].every((suffix) => {
  const value = env[`ACP_TEST_PG${suffix}`];
  return value !== undefined && value !== "";
});
const pgEnv = (suffix: string): string => env[`ACP_TEST_PG${suffix}`] as string;
const ARN = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:example/migrate-AbCdEf";

const liveSecret: SecretFetcher = async () =>
  JSON.stringify({ username: pgEnv("USER"), password: pgEnv("PASSWORD") });

function migrateEnv(name: string): NodeJS.ProcessEnv {
  return {
    DB_HOST: pgEnv("HOST"),
    DB_PORT: env["ACP_TEST_PGPORT"] ?? "5432",
    DB_NAME: name,
    MIGRATION_DB_SECRET_ARN: ARN,
    DB_CA_FILE: pgEnv("CA"),
    APP_REGION: "eu-west-1",
  };
}

async function connect(database: string): Promise<PgClient> {
  const client = new pg.Client({
    host: pgEnv("HOST"),
    port: Number(env["ACP_TEST_PGPORT"] ?? "5432"),
    database,
    user: pgEnv("USER"),
    password: pgEnv("PASSWORD"),
    ssl: { ca: readFileSync(pgEnv("CA"), "utf8"), rejectUnauthorized: true },
  });
  client.on("error", () => {});
  await client.connect();
  return client;
}

interface Scratch {
  readonly name: string;
  readonly env: NodeJS.ProcessEnv;
  open(): Promise<PgClient>;
}

// Each test creates and drops its own database.
async function withDatabase(run: (scratch: Scratch) => Promise<void>): Promise<void> {
  const name = `acp_mig_${randomBytes(6).toString("hex")}`;
  const admin = await connect(pgEnv("DATABASE"));
  const opened: PgClient[] = [];
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    await run({
      name,
      env: migrateEnv(name),
      open: async () => {
        const client = await connect(name);
        opened.push(client);
        return client;
      },
    });
  } finally {
    for (const client of opened) await client.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  }
}

const run = (e: NodeJS.ProcessEnv, migrationsDir?: string) =>
  migrate({ env: e, fetchSecret: liveSecret, migrationsDir });

async function ledger(client: PgClient) {
  const result = await client.query(
    "SELECT number, name, sha256, started_at, applied_at FROM schema_migrations ORDER BY number",
  );
  return result.rows as Record<string, unknown>[];
}

function tempDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "acp-mig-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const OK_1 = "BEGIN;\nCREATE TABLE t1 (id integer);\nCOMMIT;\n";
const OK_2 = "BEGIN;\nCREATE TABLE t2 (id integer);\nCOMMIT;\n";
const BAD_2 = "BEGIN;\nCREATE TABLE t2 (id integer);\nSELECT 1/0;\nCOMMIT;\n";

function refused(code: string) {
  return (error: unknown) => error instanceof MigrationError && error.code === code;
}

test("migration files are read in numeric order and bad sequences are refused", () => {
  const real = readMigrationFiles(DEFAULT_MIGRATIONS_DIR);
  assert.deepEqual(
    real.map((file) => file.number),
    real.map((_, index) => index + 1),
  );
  assert.ok(real.length >= 2);
  const duplicate = tempDir({ "001_a.sql": OK_1, "001_b.sql": OK_2 });
  const skipped = tempDir({ "001_a.sql": OK_1, "003_c.sql": OK_2 });
  const badName = tempDir({ "001_a.sql": OK_1, "2_b.sql": OK_2 });
  try {
    assert.throws(() => readMigrationFiles(duplicate), refused("duplicate_number"));
    assert.throws(() => readMigrationFiles(skipped), refused("skipped_number"));
    assert.throws(() => readMigrationFiles(badName), refused("bad_file_name"));
  } finally {
    for (const dir of [duplicate, skipped, badName]) rmSync(dir, { recursive: true });
  }
});

test("planning skips matching applied files and fails closed otherwise", () => {
  const dir = tempDir({ "001_a.sql": OK_1, "002_b.sql": OK_2 });
  try {
    const files = readMigrationFiles(dir);
    const [one, two] = files;
    assert.ok(one && two);
    const row = (f: typeof one, applied = true): LedgerRow => ({ ...f, applied });
    assert.deepEqual(planMigrations(files, []), files);
    assert.deepEqual(planMigrations(files, [row(one)]), [two]);
    assert.deepEqual(planMigrations(files, [row(one), row(two)]), []);
    assert.throws(() => planMigrations(files, [row(one, false)]), refused("unfinished_row"));
    assert.throws(
      () => planMigrations(files, [{ ...row(one), sha256: "0" }]),
      refused("changed_file"),
    );
    assert.throws(() => planMigrations([one], [row(one), row(two)]), refused("missing_file"));
    assert.throws(() => planMigrations(files, [row(two)]), refused("ledger_gap"));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("the migration entry point refuses missing configuration and starts no server", () => {
  const entry = fileURLToPath(new URL("./migration.ts", import.meta.url));
  const result = spawnSync(process.execPath, [entry], {
    env: { PATH: env["PATH"] ?? "" },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid configuration/);
  assert.ok(!result.stdout.includes("Listening"));
});

test("integration: 001 and 002 apply once in order, a second run changes nothing", { skip: !live }, async () => {
  await withDatabase(async (scratch) => {
    const files = readMigrationFiles(DEFAULT_MIGRATIONS_DIR);
    const names = files.map((file) => file.name);
    assert.deepEqual(await run(scratch.env), names);
    const check = await scratch.open();
    const rows = await ledger(check);
    assert.deepEqual(
      rows.map((r) => r["number"]),
      files.map((file) => file.number),
    );
    rows.forEach((r, index) => {
      const bytes = readFileSync(join(DEFAULT_MIGRATIONS_DIR, names[index] as string));
      assert.equal(r["name"], names[index]);
      assert.equal(r["sha256"], createHash("sha256").update(bytes).digest("hex"));
      assert.ok(r["applied_at"] instanceof Date && r["applied_at"] >= (r["started_at"] as Date));
    });
    const table = await check.query("SELECT to_regclass('settings') AS t");
    assert.notEqual(table.rows[0].t, null);
    const before = JSON.stringify(rows);
    assert.deepEqual(await run(scratch.env), []);
    assert.equal(JSON.stringify(await ledger(check)), before);
  });
});

test("integration: a changed applied file is refused and nothing further is applied", { skip: !live }, async () => {
  const first = tempDir({ "001_a.sql": OK_1 });
  const second = tempDir({ "001_a.sql": OK_1 + "-- edited\n", "002_b.sql": OK_2 });
  try {
    await withDatabase(async (scratch) => {
      await run(scratch.env, first);
      await assert.rejects(run(scratch.env, second), refused("changed_file"));
      const check = await scratch.open();
      assert.equal((await ledger(check)).length, 1);
      const table = await check.query("SELECT to_regclass('t2') AS t");
      assert.equal(table.rows[0].t, null);
    });
  } finally {
    rmSync(first, { recursive: true });
    rmSync(second, { recursive: true });
  }
});

test("integration: a held advisory lock is refused", { skip: !live }, async () => {
  await withDatabase(async (scratch) => {
    const holder = await scratch.open();
    await holder.query(`SELECT pg_advisory_lock(${LOCK_KEY})`);
    await assert.rejects(run(scratch.env), refused("lock_held"));
    const table = await holder.query("SELECT to_regclass('schema_migrations') AS t");
    assert.equal(table.rows[0].t, null);
    await holder.query(`SELECT pg_advisory_unlock(${LOCK_KEY})`);
    assert.equal((await run(scratch.env)).length, readMigrationFiles(DEFAULT_MIGRATIONS_DIR).length);
  });
});

test("integration: a failing file leaves an unfinished row and releases lock and connection", { skip: !live }, async () => {
  const dir = tempDir({ "001_a.sql": OK_1, "002_b.sql": BAD_2, "003_c.sql": "SELECT 1;\n" });
  try {
    await withDatabase(async (scratch) => {
      await assert.rejects(run(scratch.env, dir), refused("file_failed"));
      const check = await scratch.open();
      const rows = await ledger(check);
      assert.deepEqual(
        rows.map((r) => [r["number"], r["applied_at"] !== null]),
        [
          [1, true],
          [2, false],
        ],
      );
      const lock = await check.query(`SELECT pg_try_advisory_lock(${LOCK_KEY}) AS got`);
      assert.equal(lock.rows[0].got, true);
      const unlock = await check.query(`SELECT pg_advisory_unlock(${LOCK_KEY}) AS released`);
      assert.equal(unlock.rows[0].released, true);
      let others = 1;
      for (let attempt = 0; attempt < 40 && others > 0; attempt += 1) {
        const result = await check.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
          [scratch.name],
        );
        others = result.rows[0].n;
        if (others > 0) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(others, 0);
      await assert.rejects(run(scratch.env, dir), refused("unfinished_row"));
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("integration: running the command opens no listener", { skip: !live }, async () => {
  const original = net.Server.prototype.listen;
  let calls = 0;
  net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
    calls += 1;
    return (original as (...a: unknown[]) => net.Server).apply(this, args);
  } as never;
  try {
    await withDatabase(async (scratch) => {
      await run(scratch.env);
    });
  } finally {
    net.Server.prototype.listen = original;
  }
  assert.equal(calls, 0);
});

test("integration: readiness needs the highest shipped version applied and no unfinished row, and never migrates", { skip: !live }, async () => {
  await withDatabase(async (scratch) => {
    const highestShippedVersion = readMigrationFiles(DEFAULT_MIGRATIONS_DIR).at(-1)?.number;
    assert.ok(highestShippedVersion !== undefined);
    const check = await scratch.open();
    const db = new Database(
      {
        host: pgEnv("HOST"),
        port: Number(env["ACP_TEST_PGPORT"] ?? "5432"),
        name: scratch.name,
        ca: readFileSync(pgEnv("CA"), "utf8"),
        secretArn: ARN,
        region: "eu-west-1",
      },
      { fetchSecret: liveSecret },
    );
    try {
      assert.equal(await schemaReady(db), false);
      const missing = await check.query("SELECT to_regclass('schema_migrations') AS t");
      assert.equal(missing.rows[0].t, null);
      await run(scratch.env);
      assert.equal(await schemaReady(db), true);
      assert.equal(await db.ready(), true);
      await check.query("UPDATE schema_migrations SET applied_at = NULL WHERE number = $1", [highestShippedVersion]);
      assert.equal(await schemaReady(db), false);
      await check.query("DELETE FROM schema_migrations WHERE number = $1", [highestShippedVersion]);
      assert.equal(await schemaReady(db), false);
      await check.query(
        "INSERT INTO schema_migrations (number, name, sha256, applied_at) VALUES ($1, 'x', 'y', now())",
        [highestShippedVersion],
      );
      assert.equal(await schemaReady(db), true);
      await check.query("INSERT INTO schema_migrations (number, name, sha256) VALUES ($1, 'z', 'y')", [highestShippedVersion + 1]);
      assert.equal(await schemaReady(db), false);
    } finally {
      await db.close();
    }
  });
});

test("the Dockerfile pins the base, runs as node and defaults to the HTTP entry point", () => {
  const text = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  const lines = text.split("\n").map((line) => line.trim());
  const base =
    "FROM docker.io/library/node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530";
  assert.deepEqual(
    lines.filter((line) => line.startsWith("FROM ")),
    [base],
  );
  assert.deepEqual(
    lines.filter((line) => line.startsWith("USER ")),
    ["USER node"],
  );
  assert.deepEqual(
    lines.filter((line) => line.startsWith("CMD ")),
    ['CMD ["node", "src/main.ts"]'],
  );
  assert.ok(lines.includes("EXPOSE 8080"));
  assert.ok(lines.includes("RUN npm ci --omit=dev && npm cache clean --force"));
  assert.ok(lines.includes("RUN find src -name '*.test.ts' -delete"));
  assert.ok(!lines.some((line) => line.startsWith("ENTRYPOINT") || line.startsWith("ENV ")));
  const copies = lines.filter((line) => line.startsWith("COPY "));
  assert.deepEqual(copies, [
    "COPY package.json package-lock.json ./",
    "COPY src ./src",
    "COPY db/migrations ./db/migrations",
  ]);
});
