// Migration logic and its separate command entry point (node src/migration.ts).
// Importing this module runs nothing; it never starts a listener and the HTTP
// start-up never runs it.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import type { Client as PgClient } from "pg";
import { ConfigError, loadConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { secretsManagerFetcher } from "./database.ts";
import type { SecretFetcher } from "./database.ts";
import { LEDGER_TABLE } from "./schema-readiness.ts";

const { Client } = pg;

export const LOCK_KEY = 5201701;
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../db/migrations/", import.meta.url));

const FILE_PATTERN = /^(\d{3})_([a-z0-9_]+)\.sql$/;
const SECRET_TIMEOUT_MS = 5000;
const CONNECTION_TIMEOUT_MS = 10000;

export type MigrationErrorCode =
  | "bad_file_name"
  | "duplicate_number"
  | "skipped_number"
  | "secret_unavailable"
  | "credentials_invalid"
  | "connection_failed"
  | "lock_held"
  | "unfinished_row"
  | "ledger_gap"
  | "missing_file"
  | "changed_file"
  | "file_failed";

// Messages carry a fixed code and at most a migration file name or number.
export class MigrationError extends Error {
  readonly code: MigrationErrorCode;
  constructor(code: MigrationErrorCode, detail = "") {
    super(`Migration refused: ${code}${detail}`);
    this.name = "MigrationError";
    this.code = code;
  }
}

export interface MigrationFile {
  readonly number: number;
  readonly name: string;
  readonly sha256: string;
  readonly sql: string;
}

export interface LedgerRow {
  readonly number: number;
  readonly name: string;
  readonly sha256: string;
  readonly applied: boolean;
}

export interface MigrateOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly fetchSecret?: SecretFetcher;
  readonly migrationsDir?: string;
}

// Reads NNN_name.sql files in numeric order; refuses bad names, duplicates and gaps.
export function readMigrationFiles(dir: string): MigrationFile[] {
  const files: MigrationFile[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const match = FILE_PATTERN.exec(entry);
    if (match === null) {
      if (entry.endsWith(".sql")) throw new MigrationError("bad_file_name", `: ${entry}`);
      continue;
    }
    const bytes = readFileSync(join(dir, entry));
    files.push({
      number: Number(match[1]),
      name: entry,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sql: bytes.toString("utf8"),
    });
  }
  files.sort((a, b) => a.number - b.number);
  files.forEach((file, index) => {
    if (index > 0 && files[index - 1]?.number === file.number) {
      throw new MigrationError("duplicate_number", `: ${file.number}`);
    }
    if (file.number !== index + 1) throw new MigrationError("skipped_number", `: ${index + 1}`);
  });
  return files;
}

// Validates the ledger against the files and returns the files still to apply.
export function planMigrations(
  files: readonly MigrationFile[],
  ledger: readonly LedgerRow[],
): MigrationFile[] {
  const rows = [...ledger].sort((a, b) => a.number - b.number);
  for (const row of rows) {
    if (!row.applied) throw new MigrationError("unfinished_row", `: ${row.number}`);
  }
  rows.forEach((row, index) => {
    if (row.number !== index + 1) throw new MigrationError("ledger_gap", `: ${index + 1}`);
    const file = files[index];
    if (file === undefined) throw new MigrationError("missing_file", `: ${row.name}`);
    if (file.name !== row.name || file.sha256 !== row.sha256) {
      throw new MigrationError("changed_file", `: ${row.name}`);
    }
  });
  return files.slice(rows.length);
}

// MIGRATION_DB_SECRET_ARN takes the place of DB_SECRET_ARN, validated the same way.
export function loadMigrationConfig(env: NodeJS.ProcessEnv): Config {
  try {
    return loadConfig({ ...env, DB_SECRET_ARN: env["MIGRATION_DB_SECRET_ARN"], PORT: undefined });
  } catch (error) {
    if (error instanceof ConfigError && error.variable === "DB_SECRET_ARN") {
      throw new ConfigError(
        "MIGRATION_DB_SECRET_ARN",
        error.message.endsWith("missing") ? "missing" : "malformed",
      );
    }
    throw error;
  }
}

// One dedicated connection (not a pool); TLS with verification, never plaintext.
async function connectClient(config: Config, fetchSecret: SecretFetcher): Promise<PgClient> {
  let raw: string | undefined;
  try {
    raw = await fetchSecret(config.db.secretArn);
  } catch {
    throw new MigrationError("secret_unavailable");
  }
  let data: unknown;
  try {
    data = JSON.parse(raw ?? "");
  } catch {
    throw new MigrationError("credentials_invalid");
  }
  const { username, password } = (typeof data === "object" && data !== null ? data : {}) as Record<
    string,
    unknown
  >;
  if (typeof username !== "string" || username === "") {
    throw new MigrationError("credentials_invalid");
  }
  if (typeof password !== "string" || password === "") {
    throw new MigrationError("credentials_invalid");
  }
  const client = new Client({
    host: config.db.host,
    port: config.db.port,
    database: config.db.name,
    user: username,
    password,
    ssl: { ca: config.db.ca, rejectUnauthorized: true },
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  });
  client.on("error", () => {});
  try {
    await client.connect();
  } catch {
    void client.end().catch(() => {});
    throw new MigrationError("connection_failed");
  }
  return client;
}

// The file carries its own BEGIN and COMMIT and is sent unchanged as one simple query.
async function applyFile(client: PgClient, file: MigrationFile): Promise<void> {
  await client.query(`INSERT INTO ${LEDGER_TABLE} (number, name, sha256) VALUES ($1, $2, $3)`, [
    file.number,
    file.name,
    file.sha256,
  ]);
  try {
    await client.query(file.sql);
  } catch {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection is closed next regardless.
    }
    throw new MigrationError("file_failed", `: ${file.name}`);
  }
  await client.query(`UPDATE ${LEDGER_TABLE} SET applied_at = now() WHERE number = $1`, [
    file.number,
  ]);
}

// Applies pending migrations; resolves with the names applied in this run.
export async function migrate(options: MigrateOptions): Promise<string[]> {
  const config = loadMigrationConfig(options.env);
  const files = readMigrationFiles(options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR);
  const fetchSecret = options.fetchSecret ?? secretsManagerFetcher(config.region, SECRET_TIMEOUT_MS);
  const client = await connectClient(config, fetchSecret);
  let locked = false;
  try {
    const result = await client.query(`SELECT pg_try_advisory_lock(${LOCK_KEY}) AS locked`);
    locked = result.rows[0]?.locked === true;
    if (!locked) throw new MigrationError("lock_held");
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (` +
        "number integer PRIMARY KEY, name text NOT NULL, sha256 text NOT NULL, " +
        "started_at timestamptz NOT NULL DEFAULT now(), applied_at timestamptz)",
    );
    const ledger = await client.query(
      `SELECT number, name, sha256, applied_at IS NOT NULL AS applied FROM ${LEDGER_TABLE} ORDER BY number`,
    );
    const pending = planMigrations(files, ledger.rows as LedgerRow[]);
    const applied: string[] = [];
    for (const file of pending) {
      await applyFile(client, file);
      applied.push(file.name);
    }
    return applied;
  } finally {
    if (locked) {
      try {
        await client.query(`SELECT pg_advisory_unlock(${LOCK_KEY})`);
      } catch {
        // Ending the session releases the lock.
      }
    }
    try {
      await client.end();
    } catch {
      // Nothing more to release.
    }
  }
}

async function main(): Promise<void> {
  try {
    const applied = await migrate({ env: process.env });
    console.log(`Migrations complete: ${applied.length} applied`);
  } catch (error) {
    const known = error instanceof MigrationError || error instanceof ConfigError;
    console.error(known ? error.message : "Migration failed");
    process.exitCode = 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isEntryPoint()) {
  void main();
}
