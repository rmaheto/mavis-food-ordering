import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import net from "node:net";
import { rootCertificates } from "node:tls";
import { Database, DatabaseError } from "./database.ts";
import type { DatabaseSettings, PoolLike, PoolOptions, SecretFetcher } from "./database.ts";

const CA = rootCertificates[0] as string;

const base: DatabaseSettings = {
  host: "db.example.internal",
  port: 5432,
  name: "appdb",
  ca: CA,
  secretArn: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:example/db-AbCdEf",
  region: "eu-west-1",
};

// Test double for Secrets Manager: the stored value can change between calls.
function store(initial: string) {
  const state = { current: initial, fetches: 0 };
  const fetchSecret: SecretFetcher = async () => {
    state.fetches += 1;
    return JSON.stringify({ username: "app_user", password: state.current });
  };
  return { state, fetchSecret };
}

// Test double for the pool: rejects with an authentication error unless the
// connecting credential equals the one the fake server currently accepts.
function fakePools(accepted: { value: string }) {
  const created: { options: PoolOptions; ended: boolean }[] = [];
  const createPool = (options: PoolOptions): PoolLike => {
    const entry = { options, ended: false };
    created.push(entry);
    return {
      query: async () => {
        if (options.password !== accepted.value) {
          throw Object.assign(new Error("rejected"), { code: "28P01" });
        }
        return {};
      },
      end: async () => {
        entry.ended = true;
      },
    };
  };
  return { created, createPool };
}

function codeOf(code: string) {
  return (error: unknown) => error instanceof DatabaseError && error.code === code;
}

test("the pool and the secret are created lazily and shared", async () => {
  const secrets = store("first-value");
  const pools = fakePools({ value: "first-value" });
  const db = new Database(base, { fetchSecret: secrets.fetchSecret, createPool: pools.createPool });
  assert.equal(secrets.state.fetches, 0);
  assert.equal(pools.created.length, 0);
  await Promise.all([db.query("SELECT 1"), db.query("SELECT 1")]);
  await db.query("SELECT 1");
  assert.equal(secrets.state.fetches, 1);
  assert.equal(pools.created.length, 1);
  await db.close();
});

test("the pool uses the stored username, verified TLS with only the configured CA, and timeouts", async () => {
  const secrets = store("first-value");
  const pools = fakePools({ value: "first-value" });
  const db = new Database(base, { fetchSecret: secrets.fetchSecret, createPool: pools.createPool });
  assert.equal(await db.ready(), true);
  const options = pools.created[0]?.options as PoolOptions;
  assert.equal(options.user, "app_user");
  assert.equal(options.password, "first-value");
  assert.equal(options.host, base.host);
  assert.equal(options.database, base.name);
  assert.deepEqual(options.ssl, { ca: CA, rejectUnauthorized: true });
  assert.ok((options.connectionTimeoutMillis ?? 0) > 0);
  assert.ok((options.query_timeout ?? 0) > 0);
  await db.close();
});

test("after the stored password changes the next use succeeds without a restart", async () => {
  const secrets = store("first-value");
  const accepted = { value: "first-value" };
  const pools = fakePools(accepted);
  const db = new Database(base, { fetchSecret: secrets.fetchSecret, createPool: pools.createPool });
  await db.query("SELECT 1");
  secrets.state.current = "second-value";
  accepted.value = "second-value";
  await db.query("SELECT 1");
  assert.equal(secrets.state.fetches, 2);
  assert.equal(pools.created.length, 2);
  assert.equal(pools.created[0]?.ended, true);
  assert.equal(pools.created[1]?.options.password, "second-value");
  await db.query("SELECT 1");
  assert.equal(pools.created.length, 2);
  await db.close();
});

test("repeated authentication failures stop after the bounded number of attempts", async () => {
  const secrets = store("first-value");
  const pools = fakePools({ value: "other-value" });
  const db = new Database(base, {
    fetchSecret: secrets.fetchSecret,
    createPool: pools.createPool,
    maxAttempts: 3,
  });
  await assert.rejects(db.query("SELECT 1"), codeOf("authentication_failed"));
  assert.equal(secrets.state.fetches, 3);
  assert.equal(pools.created.length, 3);
  assert.equal(await db.ready(), false);
  await db.close();
});

test("an unreachable Secrets Manager gives a bounded failure", async () => {
  const pools = fakePools({ value: "first-value" });
  const db = new Database(base, {
    fetchSecret: () => new Promise<string>(() => {}),
    createPool: pools.createPool,
    secretTimeoutMs: 50,
  });
  const started = Date.now();
  await assert.rejects(db.query("SELECT 1"), codeOf("secret_unavailable"));
  assert.ok(Date.now() - started < 2000);
  assert.equal(await db.ready(), false);
  assert.equal(pools.created.length, 0);
  await db.close();
});

test("errors never carry secret contents or fetch failure details", async () => {
  const marker = "MARKER_VALUE_12345";
  const failing = new Database(base, {
    fetchSecret: async () => {
      throw new Error(marker);
    },
  });
  await assert.rejects(failing.query("SELECT 1"), (error: unknown) => {
    assert.ok(error instanceof DatabaseError);
    assert.ok(!error.message.includes(marker));
    assert.equal(error.cause, undefined);
    return error.code === "secret_unavailable";
  });
  const malformed = new Database(base, { fetchSecret: async () => `not json ${marker}` });
  await assert.rejects(malformed.query("SELECT 1"), (error: unknown) => {
    assert.ok(error instanceof DatabaseError);
    assert.ok(!error.message.includes(marker));
    return error.code === "credentials_invalid";
  });
  const incomplete = new Database(base, {
    fetchSecret: async () => JSON.stringify({ username: "app_user" }),
  });
  await assert.rejects(incomplete.query("SELECT 1"), codeOf("credentials_invalid"));
});

test("close ends the pool and later use is refused", async () => {
  const secrets = store("first-value");
  const pools = fakePools({ value: "first-value" });
  const db = new Database(base, { fetchSecret: secrets.fetchSecret, createPool: pools.createPool });
  await db.query("SELECT 1");
  await db.close();
  assert.equal(pools.created[0]?.ended, true);
  await assert.rejects(db.query("SELECT 1"), codeOf("closed"));
  assert.equal(await db.ready(), false);
});

test("a server without TLS is never used in plaintext", async () => {
  const received: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      received.push(chunk);
      socket.write("N");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const secrets = store("first-value");
  const db = new Database(
    { ...base, host: "127.0.0.1", port },
    { fetchSecret: secrets.fetchSecret, connectionTimeoutMs: 2000, queryTimeoutMs: 2000 },
  );
  try {
    await assert.rejects(db.query("SELECT 1"), codeOf("query_failed"));
    // Only the 8-byte TLS request was ever sent: no start-up message, no credential.
    assert.equal(Buffer.concat(received).length, 8);
  } finally {
    await db.close();
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("bound statements return rows without changing quote characters", async () => {
  const value = "Riley's value";
  const calls: { text: string; values?: readonly unknown[] }[] = [];
  const db = new Database(base, {
    fetchSecret: async () => JSON.stringify({ username: "app_user", password: "secret" }),
    createPool: () => ({
      query: async (text, values) => {
        calls.push({ text, values });
        return { rows: [{ value: values?.[0] }] };
      },
      end: async () => {},
    }),
  });
  assert.deepEqual(await db.queryRows("SELECT $1 AS value", [value]), [{ value }]);
  assert.equal(calls[0]?.text, "SELECT $1 AS value");
  assert.deepEqual(calls[0]?.values, [value]);
  await db.close();
});

test("statement errors do not disclose text or values", async () => {
  const marker = "PRIVATE_VALUE";
  const db = new Database(base, {
    fetchSecret: async () => JSON.stringify({ username: "app_user", password: "secret" }),
    createPool: () => ({
      query: async () => {
        throw new Error(marker);
      },
      end: async () => {},
    }),
  });
  await assert.rejects(db.queryRows(`SELECT '${marker}'`, [marker]), (error: unknown) => {
    assert.ok(error instanceof DatabaseError);
    assert.equal(error.code, "query_failed");
    assert.ok(!error.message.includes(marker));
    return true;
  });
  await db.close();
});

test("transactions commit and release their connection", async () => {
  const statements: string[] = [];
  let releases = 0;
  const db = new Database(base, {
    fetchSecret: async () => JSON.stringify({ username: "app_user", password: "secret" }),
    createPool: () => ({
      query: async () => ({ rows: [] }),
      connect: async () => ({
        query: async (text) => {
          statements.push(text);
          return { rows: [{ value: "saved" }] };
        },
        release: () => {
          releases += 1;
        },
      }),
      end: async () => {},
    }),
  });
  const result = await db.transaction(async (connection) => {
    const rows = await connection.query("INSERT INTO values_table(value) VALUES ($1) RETURNING value", ["saved"]);
    return rows[0];
  });
  assert.deepEqual(result, { value: "saved" });
  assert.deepEqual(statements, ["BEGIN", "INSERT INTO values_table(value) VALUES ($1) RETURNING value", "COMMIT"]);
  assert.equal(releases, 1);
  await db.close();
});

test("transactions roll back, release, and rethrow the callback error", async () => {
  const marker = "callback marker";
  const statements: string[] = [];
  let releases = 0;
  const db = new Database(base, {
    fetchSecret: async () => JSON.stringify({ username: "app_user", password: "secret" }),
    createPool: () => ({
      query: async () => ({ rows: [] }),
      connect: async () => ({
        query: async (text) => {
          statements.push(text);
          return { rows: [] };
        },
        release: () => {
          releases += 1;
        },
      }),
      end: async () => {},
    }),
  });
  const failure = new Error(marker);
  await assert.rejects(db.transaction(async () => {
    throw failure;
  }), (error: unknown) => error === failure);
  assert.deepEqual(statements, ["BEGIN", "ROLLBACK"]);
  assert.equal(releases, 1);
  await db.close();
});

// Integration tests against the validation environment's scratch PostgreSQL.
const env = process.env;
const live = ["HOST", "DATABASE", "USER", "PASSWORD", "CA"].every((suffix) => {
  const value = env[`ACP_TEST_PG${suffix}`];
  return value !== undefined && value !== "";
});

function liveSettings(ca: string): DatabaseSettings {
  return {
    ...base,
    host: env["ACP_TEST_PGHOST"] as string,
    port: Number(env["ACP_TEST_PGPORT"] ?? "5432"),
    name: env["ACP_TEST_PGDATABASE"] as string,
    ca,
  };
}

const liveSecret: SecretFetcher = async () =>
  JSON.stringify({ username: env["ACP_TEST_PGUSER"], password: env["ACP_TEST_PGPASSWORD"] });

test("integration: a connection with the configured CA succeeds", { skip: !live }, async () => {
  const ca = readFileSync(env["ACP_TEST_PGCA"] as string, "utf8");
  const db = new Database(liveSettings(ca), { fetchSecret: liveSecret });
  try {
    await db.query("SELECT 1");
    assert.equal(await db.ready(), true);
  } finally {
    await db.close();
  }
});

test("integration: bound values preserve quote characters", { skip: !live }, async () => {
  const ca = readFileSync(env["ACP_TEST_PGCA"] as string, "utf8");
  const db = new Database(liveSettings(ca), { fetchSecret: liveSecret });
  const value = "Riley's value";
  try {
    await db.query("CREATE TEMP TABLE bound_values (value text)");
    await db.query("INSERT INTO bound_values(value) VALUES ($1)", [value]);
    assert.deepEqual(await db.queryRows("SELECT value FROM bound_values"), [{ value }]);
  } finally {
    await db.close();
  }
});

test("integration: a CA that does not verify the server fails", { skip: !live }, async () => {
  const db = new Database(liveSettings(CA), { fetchSecret: liveSecret });
  try {
    await assert.rejects(db.query("SELECT 1"), codeOf("query_failed"));
    assert.equal(await db.ready(), false);
  } finally {
    await db.close();
  }
});
