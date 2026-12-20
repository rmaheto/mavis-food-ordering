import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.ts";
import { Database, secretsManagerFetcher } from "./database.ts";
import type { SecretFetcher, TransactionConnection } from "./database.ts";
import { createPasswordHash } from "./admin-auth.ts";

const LOCK_KEY = 73190517;
const SECRET_TIMEOUT_MS = 5000;
type Environment = NodeJS.ProcessEnv;

export interface AdminProvisioningDatabase {
  transaction<T>(callback: (connection: TransactionConnection) => Promise<T> | T): Promise<T>;
  close?(): Promise<void>;
}

export interface CreateAdminOptions {
  readonly env: Environment;
  readonly fetchSecret?: SecretFetcher;
  readonly database?: AdminProvisioningDatabase;
  readonly output?: { log(message: string): void; error(message: string): void };
}

export class CreateAdminError extends Error {
  readonly step: string;
  constructor(step: string) {
    super(`Administrator provisioning failed at ${step}`);
    this.name = "CreateAdminError";
    this.step = step;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function required(env: Environment, name: string, step: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") throw new CreateAdminError(step);
  return value;
}

function parsePassword(raw: string | undefined): string {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? "");
  } catch {
    throw new CreateAdminError("password secret");
  }
  const password = record(value)?.["password"];
  if (typeof password !== "string") throw new CreateAdminError("password secret");
  if (password.length < 12 || password.length > 1024) throw new CreateAdminError("password validation");
  return password;
}

export async function createFirstAdmin(options: CreateAdminOptions): Promise<number> {
  const output = options.output ?? console;
  let ownedDatabase: Database | undefined;
  try {
    const emailInput = required(options.env, "ADMIN_EMAIL", "email validation");
    if (!emailInput.includes("@")) throw new CreateAdminError("email validation");
    const email = emailInput.trim().toLowerCase();
    const secretArn = required(options.env, "ADMIN_PASSWORD_SECRET_ARN", "password secret identifier");

    let config: ReturnType<typeof loadConfig> | undefined;
    if (options.database === undefined || options.fetchSecret === undefined) {
      try {
        config = loadConfig(options.env);
      } catch {
        throw new CreateAdminError("configuration");
      }
    }
    const fetchSecret = options.fetchSecret ?? secretsManagerFetcher((config as ReturnType<typeof loadConfig>).region, SECRET_TIMEOUT_MS);
    let database = options.database;
    if (database === undefined) {
      const settings = (config as ReturnType<typeof loadConfig>).db;
      ownedDatabase = new Database({
        host: settings.host,
        port: settings.port,
        name: settings.name,
        ca: settings.ca,
        secretArn: settings.secretArn,
        region: (config as ReturnType<typeof loadConfig>).region,
      });
      database = ownedDatabase;
    }

    let raw: string | undefined;
    try {
      raw = await fetchSecret(secretArn);
    } catch {
      throw new CreateAdminError("password secret");
    }
    const password = parsePassword(raw);

    let result: "created" | "already" | "other";
    try {
      result = await database.transaction(async (connection) => {
        await connection.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
        const matching = await connection.query(
          "SELECT id FROM admin_users WHERE lower(email) = $1 LIMIT 1",
          [email],
        );
        if (matching.length > 0) return "already";
        const existing = await connection.query("SELECT id FROM admin_users LIMIT 1");
        if (existing.length > 0) return "other";
        const passwordHash = await createPasswordHash(password);
        await connection.query(
          "INSERT INTO admin_users (email, password_hash) VALUES ($1, $2)",
          [email, passwordHash],
        );
        return "created";
      });
    } catch {
      throw new CreateAdminError("database transaction");
    }

    if (result === "created") {
      output.log("First administrator provisioned");
      return 0;
    }
    if (result === "already") {
      output.log("Administrator is already provisioned");
      return 0;
    }
    output.error("Further administrators are created by a signed-in administrator");
    return 1;
  } catch (error) {
    output.error(error instanceof CreateAdminError ? error.message : "Administrator provisioning failed");
    return 1;
  } finally {
    await ownedDatabase?.close();
  }
}

async function main(): Promise<void> {
  process.exitCode = await createFirstAdmin({ env: process.env });
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isEntryPoint()) void main();
