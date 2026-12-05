// One lazily created, shared PostgreSQL pool. Every connection uses TLS with
// certificate verification against the single configured CA. Credentials are
// read from AWS Secrets Manager at runtime and are never logged or returned.

import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import pg from "pg";
import type { PoolConfig } from "pg";

const { Pool } = pg;

export type PoolOptions = PoolConfig;

export interface PoolClientLike {
  query(text: string, values?: readonly unknown[]): Promise<unknown>;
  release(): void;
}

export interface PoolLike {
  query(text: string, values?: readonly unknown[]): Promise<unknown>;
  connect?: () => Promise<PoolClientLike>;
  end(): Promise<void>;
}

export interface TransactionConnection {
  query(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}

// Returns the raw secret string for the given identifier.
export type SecretFetcher = (secretArn: string) => Promise<string | undefined>;

export interface DatabaseSettings {
  readonly host: string;
  readonly port: number;
  readonly name: string;
  readonly ca: string;
  readonly secretArn: string;
  readonly region: string;
}

export interface DatabaseTuning {
  readonly connectionTimeoutMs?: number;
  readonly queryTimeoutMs?: number;
  readonly secretTimeoutMs?: number;
  // Total query attempts: the first plus refreshed-credential retries.
  readonly maxAttempts?: number;
  readonly fetchSecret?: SecretFetcher;
  readonly createPool?: (options: PoolOptions) => PoolLike;
}

export type DatabaseErrorCode =
  | "closed"
  | "timeout"
  | "secret_unavailable"
  | "credentials_invalid"
  | "authentication_failed"
  | "query_failed";

// Carries only a fixed code, never a cause, so nothing sensitive can leak.
export class DatabaseError extends Error {
  readonly code: DatabaseErrorCode;
  constructor(code: DatabaseErrorCode) {
    super(`Database error: ${code}`);
    this.name = "DatabaseError";
    this.code = code;
  }
}

interface Credentials {
  readonly username: string;
  readonly password: string;
}

const DEFAULT_CONNECTION_TIMEOUT_MS = 3000;
const DEFAULT_QUERY_TIMEOUT_MS = 3000;
const DEFAULT_SECRET_TIMEOUT_MS = 3000;
const DEFAULT_MAX_ATTEMPTS = 2;
const CLOSE_TIMEOUT_MS = 5000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DatabaseError("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function secretsManagerFetcher(region: string, timeoutMs: number): SecretFetcher {
  let client: SecretsManagerClient | undefined;
  return async (secretArn) => {
    client ??= new SecretsManagerClient({ region, maxAttempts: 2 });
    const output = await client.send(new GetSecretValueCommand({ SecretId: secretArn }), {
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    return output.SecretString;
  };
}

function parseCredentials(raw: string | undefined): Credentials {
  let data: unknown;
  try {
    data = JSON.parse(raw ?? "");
  } catch {
    throw new DatabaseError("credentials_invalid");
  }
  if (typeof data !== "object" || data === null) throw new DatabaseError("credentials_invalid");
  const { username, password } = data as Record<string, unknown>;
  if (typeof username !== "string" || username === "") {
    throw new DatabaseError("credentials_invalid");
  }
  if (typeof password !== "string" || password === "") {
    throw new DatabaseError("credentials_invalid");
  }
  return { username, password };
}

function isAuthFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === "28P01" || error.code === "28000";
}

function safeQueryError(error: unknown): DatabaseError {
  if (error instanceof DatabaseError) return error;
  return new DatabaseError(isAuthFailure(error) ? "authentication_failed" : "query_failed");
}

function resultRows(result: unknown): unknown[] {
  if (typeof result !== "object" || result === null) throw new DatabaseError("query_failed");
  const rows: unknown = (result as { rows?: unknown }).rows;
  if (!Array.isArray(rows)) throw new DatabaseError("query_failed");
  return rows;
}

function defaultCreatePool(options: PoolOptions): PoolLike {
  const pool = new Pool(options);
  // Idle-client errors must never crash the process.
  pool.on("error", () => {});
  return {
    query: (text, values) => pool.query(text, values === undefined ? undefined : [...values]),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (text, values) => client.query(text, values === undefined ? undefined : [...values]),
        release: () => client.release(),
      };
    },
    end: () => pool.end(),
  };
}

export class Database {
  readonly #settings: DatabaseSettings;
  readonly #connectionTimeoutMs: number;
  readonly #queryTimeoutMs: number;
  readonly #secretTimeoutMs: number;
  readonly #maxAttempts: number;
  readonly #fetchSecret: SecretFetcher;
  readonly #createPool: (options: PoolOptions) => PoolLike;
  #pool: PoolLike | undefined;
  #pending: Promise<PoolLike> | undefined;
  #closed = false;

  constructor(settings: DatabaseSettings, tuning: DatabaseTuning = {}) {
    this.#settings = settings;
    this.#connectionTimeoutMs = tuning.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS;
    this.#queryTimeoutMs = tuning.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
    this.#secretTimeoutMs = tuning.secretTimeoutMs ?? DEFAULT_SECRET_TIMEOUT_MS;
    this.#maxAttempts = Math.max(1, tuning.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.#fetchSecret =
      tuning.fetchSecret ?? secretsManagerFetcher(settings.region, this.#secretTimeoutMs);
    this.#createPool = tuning.createPool ?? defaultCreatePool;
  }

  async #open(): Promise<PoolLike> {
    let raw: string | undefined;
    try {
      raw = await withTimeout(this.#fetchSecret(this.#settings.secretArn), this.#secretTimeoutMs);
    } catch {
      throw new DatabaseError("secret_unavailable");
    }
    const credentials = parseCredentials(raw);
    const pool = this.#createPool({
      host: this.#settings.host,
      port: this.#settings.port,
      database: this.#settings.name,
      user: credentials.username,
      password: credentials.password,
      ssl: { ca: this.#settings.ca, rejectUnauthorized: true },
      max: 5,
      connectionTimeoutMillis: this.#connectionTimeoutMs,
      idleTimeoutMillis: 10_000,
      query_timeout: this.#queryTimeoutMs,
      statement_timeout: this.#queryTimeoutMs,
    });
    if (this.#closed) {
      void pool.end().catch(() => {});
      throw new DatabaseError("closed");
    }
    this.#pool = pool;
    return pool;
  }

  async #acquire(): Promise<PoolLike> {
    if (this.#closed) throw new DatabaseError("closed");
    if (this.#pool !== undefined) return this.#pool;
    this.#pending ??= this.#open().finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  }

  #discard(pool: PoolLike): void {
    if (this.#pool === pool) this.#pool = undefined;
    void pool.end().catch(() => {});
  }

  // Runs a query over the shared pool. After an authentication failure the
  // secret is fetched again and a new pool is used, up to maxAttempts in total.
  async query(text: string, values?: readonly unknown[]): Promise<unknown> {
    const backstopMs = this.#connectionTimeoutMs + this.#queryTimeoutMs + 500;
    for (let attempt = 1; ; attempt += 1) {
      const pool = await this.#acquire();
      try {
        return await withTimeout(pool.query(text, values), backstopMs);
      } catch (error) {
        if (!isAuthFailure(error)) throw new DatabaseError("query_failed");
        this.#discard(pool);
        if (attempt >= this.#maxAttempts) throw new DatabaseError("authentication_failed");
      }
    }
  }

  // Runs a parameterized statement and returns its rows.
  async queryRows(text: string, values: readonly unknown[] = []): Promise<unknown[]> {
    return resultRows(await this.query(text, values));
  }

  // Runs the callback on one connection and keeps callback failures unchanged.
  async transaction<T>(
    callback: (connection: TransactionConnection) => Promise<T> | T,
  ): Promise<T> {
    const pool = await this.#acquire();
    if (pool.connect === undefined) throw new DatabaseError("query_failed");

    let client: PoolClientLike;
    try {
      client = await pool.connect();
    } catch (error) {
      throw safeQueryError(error);
    }

    const run = async (text: string, values?: readonly unknown[]): Promise<unknown> => {
      try {
        return await withTimeout(
          client.query(text, values),
          this.#connectionTimeoutMs + this.#queryTimeoutMs + 500,
        );
      } catch (error) {
        throw safeQueryError(error);
      }
    };

    try {
      await run("BEGIN");
      let output: T;
      try {
        output = await callback({
          query: async (text, values = []) => resultRows(await run(text, values)),
        });
      } catch (error) {
        try {
          await run("ROLLBACK");
        } catch {
          // Preserve the callback failure.
        }
        throw error;
      }
      await run("COMMIT");
      return output;
    } finally {
      try {
        client.release();
      } catch {
        // Do not replace a transaction result with a cleanup failure.
      }
    }
  }

  // True only when a query over the pool succeeds; never throws.
  async ready(): Promise<boolean> {
    try {
      await this.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  // Closes the pool; never throws and never waits longer than a fixed bound.
  async close(): Promise<void> {
    this.#closed = true;
    const pool = this.#pool;
    this.#pool = undefined;
    if (pool === undefined) return;
    try {
      await withTimeout(pool.end(), CLOSE_TIMEOUT_MS);
    } catch {
      // Shutting down regardless.
    }
  }
}
