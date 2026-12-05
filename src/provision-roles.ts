import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import pg from "pg";
import type { Client as PgClient } from "pg";
import { LEDGER_DDL } from "./ledger.ts";
import { LEDGER_TABLE } from "./schema-readiness.ts";

const { Client } = pg;
const TIMEOUT_MS = 10_000;
type Environment = NodeJS.ProcessEnv;
export interface ProvisionSecretFetchResult { readonly arn?: string; readonly secretString?: string }
export interface ProvisionSecretWriteResult { readonly arn?: string }
export type ProvisionSecretFetcher = (arn: string) => Promise<string | undefined | ProvisionSecretFetchResult>;
export type ProvisionSecretWriter = (arn: string, value: string) => Promise<void | ProvisionSecretWriteResult>;
export interface ProvisionRolesOptions {
  readonly env: Environment;
  readonly fetchSecret?: ProvisionSecretFetcher;
  readonly putSecret?: ProvisionSecretWriter;
}
export class ProvisionRolesError extends Error {
  readonly step: string;
  constructor(step: string, detail = "failed") {
    super(`Role provisioning ${step}: ${detail}`);
    this.name = "ProvisionRolesError";
    this.step = step;
  }
}
interface Settings {
  host: string; port: number; database: string; ca: string; region: string;
  masterArn: string; appArn: string; migrationArn: string; appRole: string;
  migrationRole: string; rotate: boolean;
}
interface Credentials { username: string; password: string }
interface ParsedSecretArn { partition: string; region: string; account: string; name: string }
const REQUIRED = ["DB_HOST", "DB_PORT", "DB_NAME", "DB_CA_FILE", "APP_REGION", "MASTER_DB_SECRET_ARN", "DB_SECRET_ARN", "MIGRATION_DB_SECRET_ARN", "APP_DB_ROLE", "MIGRATION_DB_ROLE"] as const;
const SECRET_VARIABLES = ["MASTER_DB_SECRET_ARN", "DB_SECRET_ARN", "MIGRATION_DB_SECRET_ARN"] as const;

export function secretArnMatches(configuredArn: string, returnedArn: string | undefined): boolean {
  return returnedArn !== undefined && returnedArn === configuredArn;
}

function parseSecretArn(arn: string, variable: typeof SECRET_VARIABLES[number]): ParsedSecretArn | undefined {
  if (arn.length > 2048 || arn.split("").some((character) => character.trim() === "")) return undefined;
  const match = /^arn:(aws(?:-cn|-us-gov)?):secretsmanager:([a-z0-9-]+):([0-9]{12}):secret:([A-Za-z0-9/_+=.@!-]+)$/.exec(arn);
  if (!match) return undefined;
  const name = match[4] as string;
  if (variable !== "MASTER_DB_SECRET_ARN" && name.includes("!")) return undefined;
  if (!/^.+-[A-Za-z0-9]{6}$/.test(name)) return undefined;
  return { partition: match[1] as string, region: match[2] as string, account: match[3] as string, name };
}

function withoutGeneratedSuffix(arn: string): string {
  return arn.replace(/-[A-Za-z0-9]{6}$/, "");
}
function sameSecretIdentity(left: string, right: string): boolean {
  return left === right || withoutGeneratedSuffix(left) === right || left === withoutGeneratedSuffix(right) ||
    withoutGeneratedSuffix(left) === withoutGeneratedSuffix(right);
}

function validateSecretSettings(vars: Map<string, string>): void {
  const parsed = new Map<typeof SECRET_VARIABLES[number], ParsedSecretArn>();
  const invalid: string[] = [];
  for (const variable of SECRET_VARIABLES) {
    const arn = vars.get(variable);
    const result = arn === undefined ? undefined : parseSecretArn(arn, variable);
    if (result === undefined) invalid.push(variable);
    else parsed.set(variable, result);
  }
  if (invalid.length > 0) throw new ProvisionRolesError("configuration", `invalid ${invalid.join(", ")}`);

  const arns = SECRET_VARIABLES.map((variable) => vars.get(variable) as string);
  const collisions: string[] = [];
  for (let left = 0; left < SECRET_VARIABLES.length; left++) {
    for (let right = left + 1; right < SECRET_VARIABLES.length; right++) {
      if (sameSecretIdentity(arns[left] as string, arns[right] as string)) {
        collisions.push(`${SECRET_VARIABLES[left]}, ${SECRET_VARIABLES[right]}`);
      }
    }
  }
  if (collisions.length > 0) throw new ProvisionRolesError("configuration", `duplicate ${collisions.join("; ")}`);

  const mismatches: string[] = [];
  const firstVariable = SECRET_VARIABLES[0];
  const first = parsed.get(firstVariable) as ParsedSecretArn;
  for (const variable of SECRET_VARIABLES.slice(1)) {
    const item = parsed.get(variable) as ParsedSecretArn;
    if (item.partition !== first.partition || item.account !== first.account || item.region !== first.region) {
      mismatches.push(`${firstVariable}, ${variable}`);
    }
  }
  for (const variable of SECRET_VARIABLES) {
    if ((parsed.get(variable) as ParsedSecretArn).region !== vars.get("APP_REGION")) mismatches.push(variable, "APP_REGION");
  }
  if (mismatches.length > 0) throw new ProvisionRolesError("configuration", `inconsistent ${[...new Set(mismatches)].join(", ")}`);
}

function readSettings(env: Environment): Settings {
  const vars = new Map<string, string>();
  for (const name of REQUIRED) {
    const value = env[name];
    if (value === undefined || value.trim() === "") throw new ProvisionRolesError("configuration", `missing ${name}`);
    vars.set(name, value);
  }
  validateSecretSettings(vars);
  const port = Number(vars.get("DB_PORT"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProvisionRolesError("configuration", "invalid DB_PORT");
  const appRole = vars.get("APP_DB_ROLE") as string;
  const migrationRole = vars.get("MIGRATION_DB_ROLE") as string;
  const valid = (name: string) => /^[a-z_][a-z0-9_]{0,62}$/.test(name) && !name.startsWith("pg_") && !name.startsWith("rds");
  if (!valid(appRole) || !valid(migrationRole)) throw new ProvisionRolesError("role names", "invalid or reserved role name");
  if (appRole === migrationRole) throw new ProvisionRolesError("role names", "roles must differ");
  let ca: string;
  try { ca = readFileSync(vars.get("DB_CA_FILE") as string, "utf8"); }
  catch { throw new ProvisionRolesError("configuration", "CA file unavailable"); }
  return {
    host: vars.get("DB_HOST") as string, port, database: vars.get("DB_NAME") as string, ca,
    region: vars.get("APP_REGION") as string, masterArn: vars.get("MASTER_DB_SECRET_ARN") as string,
    appArn: vars.get("DB_SECRET_ARN") as string, migrationArn: vars.get("MIGRATION_DB_SECRET_ARN") as string,
    appRole, migrationRole, rotate: env["ROTATE_DB_CREDENTIALS"] === "true",
  };
}

export async function writeProvisionSecret(
  arn: string,
  value: string,
  configured: Pick<Settings, "masterArn" | "appArn" | "migrationArn">,
  writer: ProvisionSecretWriter,
): Promise<void> {
  if (sameSecretIdentity(arn, configured.masterArn) || (arn !== configured.appArn && arn !== configured.migrationArn)) {
    throw new ProvisionRolesError("secret write guard");
  }
  const result = await writer(arn, value);
  // A void result preserves the legacy injected writer contract. Runtime AWS responses always provide identity.
  const returnedArn = result === undefined ? arn : result.arn;
  if (!secretArnMatches(arn, returnedArn)) {
    throw new ProvisionRolesError("secret write", "failed; a rerun with rotation is required");
  }
}

const ident = (value: string) => `"${value.replaceAll('"', '""')}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

function awsFunctions(region: string) {
  const client = new SecretsManagerClient({ region, maxAttempts: 2 });
  return {
    fetch: async (arn: string): Promise<ProvisionSecretFetchResult> => {
      const out = await client.send(new GetSecretValueCommand({ SecretId: arn }), { abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
      return { arn: out.ARN, secretString: out.SecretString };
    },
    put: async (arn: string, value: string): Promise<ProvisionSecretWriteResult> => {
      const out = await client.send(new PutSecretValueCommand({ SecretId: arn, SecretString: value }), { abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
      return { arn: out.ARN };
    },
  };
}
function parseCredentials(raw: string | undefined): Credentials {
  let data: unknown;
  try { data = JSON.parse(raw ?? ""); } catch { throw new ProvisionRolesError("master secret", "invalid credential JSON"); }
  if (typeof data !== "object" || data === null) throw new ProvisionRolesError("master secret", "invalid credentials");
  const record = data as Record<string, unknown>;
  if (typeof record["username"] !== "string" || record["username"] === "" || typeof record["password"] !== "string" || record["password"] === "") {
    throw new ProvisionRolesError("master secret", "invalid credentials");
  }
  return { username: record["username"], password: record["password"] };
}
function verifier(clear: string): string {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(clear, salt, 4096, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const stored = createHash("sha256").update(clientKey).digest();
  const server = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored.toString("base64")}:${server.toString("base64")}`;
}
function log(action: string, role: string, object: string): void { console.log(`${action} role=${role} object=${object}`); }
async function connect(config: Settings, credentials: Credentials): Promise<PgClient> {
  const client = new Client({ host: config.host, port: config.port, database: config.database, user: credentials.username,
    password: credentials.password, ssl: { ca: config.ca, rejectUnauthorized: true }, connectionTimeoutMillis: TIMEOUT_MS });
  client.on("error", () => {});
  try { await client.connect(); } catch { await client.end().catch(() => {}); throw new ProvisionRolesError("database connection"); }
  return client;
}
async function existingRole(client: PgClient, role: string): Promise<boolean> {
  const result = await client.query("SELECT rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname=$1", [role]);
  if (result.rows.length === 0) return false;
  const a = result.rows[0] as Record<string, boolean>;
  const members = await client.query("SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=$1) LIMIT 1", [role]);
  if (a["rolcanlogin"] !== true || a["rolinherit"] !== false || a["rolsuper"] !== false || a["rolcreatedb"] !== false ||
      a["rolcreaterole"] !== false || a["rolreplication"] !== false || a["rolbypassrls"] !== false || members.rowCount !== 0) {
    throw new ProvisionRolesError("role validation", `incompatible role ${role}`);
  }
  return true;
}

export async function provisionRoles(options: ProvisionRolesOptions): Promise<void> {
  const config = readSettings(options.env);
  const aws = options.fetchSecret === undefined || options.putSecret === undefined ? awsFunctions(config.region) : undefined;
  const fetch = options.fetchSecret ?? aws!.fetch;
  const put = options.putSecret ?? aws!.put;
  let fetched: string | undefined;
  try {
    const result = await fetch(config.masterArn);
    if (typeof result === "string" || result === undefined) {
      // Preserve existing string callbacks while treating the configured request as their identity.
      fetched = result;
    } else {
      if (!secretArnMatches(config.masterArn, result.arn)) throw new ProvisionRolesError("master secret");
      fetched = result.secretString;
    }
  } catch (error) {
    if (error instanceof ProvisionRolesError && error.step === "master secret") throw error;
    throw new ProvisionRolesError("master secret");
  }
  const bootstrap = parseCredentials(fetched);
  if (bootstrap.username === config.appRole || bootstrap.username === config.migrationRole) throw new ProvisionRolesError("role names", "target role matches bootstrap user");
  const client = await connect(config, bootstrap);
  const created = new Set<string>();
  let committed = false;
  let action = "begin transaction";
  try {
    await client.query("BEGIN");
    for (const role of [config.appRole, config.migrationRole]) {
      action = `validate role ${role}`;
      if (await existingRole(client, role)) log("validated", role, "role");
      else {
        await client.query(`CREATE ROLE ${ident(role)} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
        created.add(role);
        log("created", role, "role");
      }
    }
    action = "validate public ownership";
    const ownership = await client.query(
      "SELECT 1 FROM (SELECT c.relowner oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','S','v','m','f') UNION ALL SELECT p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') x JOIN pg_roles r ON r.oid=x.oid WHERE r.rolname<>$1 LIMIT 1",
      [config.migrationRole],
    );
    if (ownership.rowCount !== 0) throw new ProvisionRolesError(action, "foreign-owned object");
    log("validated", config.migrationRole, "public objects");

    action = "database and schema grants";
    await client.query(`REVOKE ALL ON DATABASE ${ident(config.database)} FROM PUBLIC`);
    await client.query(`GRANT CONNECT ON DATABASE ${ident(config.database)} TO ${ident(config.appRole)}, ${ident(config.migrationRole)}`);
    await client.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
    await client.query(`GRANT USAGE ON SCHEMA public TO ${ident(config.appRole)}`);
    await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${ident(config.migrationRole)}`);
    log("granted", `${config.appRole},${config.migrationRole}`, "database and public schema");

    action = "temporary migration membership";
    await client.query(`GRANT ${ident(config.migrationRole)} TO ${ident(bootstrap.username)}`);
    action = "set migration role";
    await client.query(`SET ROLE ${ident(config.migrationRole)}`);
    action = "ledger DDL";
    await client.query(LEDGER_DDL);
    log("applied", config.migrationRole, LEDGER_TABLE);
    action = "default privileges";
    await client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(config.migrationRole)} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${ident(config.appRole)}`);
    await client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(config.migrationRole)} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${ident(config.appRole)}`);
    action = "existing object grants";
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ident(config.appRole)}`);
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${ident(config.appRole)}`);
    action = "ledger access";
    await client.query(`REVOKE ALL ON TABLE ${LEDGER_TABLE} FROM ${ident(config.appRole)}`);
    await client.query(`GRANT SELECT ON TABLE ${LEDGER_TABLE} TO ${ident(config.appRole)}`);
    log("granted", config.appRole, `${LEDGER_TABLE} SELECT`);
    action = "reset migration role";
    await client.query("RESET ROLE");
    action = "revoke temporary membership";
    await client.query(`REVOKE ${ident(config.migrationRole)} FROM ${ident(bootstrap.username)}`);

    const residualMemberships = await client.query(
      "SELECT member_role.rolname AS member, granted_role.rolname AS granted FROM pg_auth_members m JOIN pg_roles member_role ON member_role.oid=m.member JOIN pg_roles granted_role ON granted_role.oid=m.roleid WHERE m.roleid IN (SELECT oid FROM pg_roles WHERE rolname=ANY($1)) AND NOT (m.member=(SELECT oid FROM pg_roles WHERE rolname=$2) AND m.admin_option IS TRUE AND m.set_option IS FALSE AND m.inherit_option IS FALSE) LIMIT 1",
      [[config.appRole, config.migrationRole], bootstrap.username],
    );
    if (residualMemberships.rowCount !== 0) throw new ProvisionRolesError(action, "unexpected residual membership remains");
    log("revoked", bootstrap.username, config.migrationRole);

    const writes: Array<{ role: string; arn: string; password: string }> = [];
    for (const [role, arn] of [[config.appRole, config.appArn], [config.migrationRole, config.migrationArn]] as const) {
      if (!created.has(role) && !config.rotate) continue;
      action = `credential update ${role}`;
      const clear = randomBytes(32).toString("base64url");
      await client.query(`ALTER ROLE ${ident(role)} PASSWORD ${literal(verifier(clear))}`);
      writes.push({ role, arn, password: clear });
      log("updated credentials", role, "role");
    }
    action = "commit";
    await client.query("COMMIT");
    committed = true;
    for (const item of writes) {
      try {
        await writeProvisionSecret(item.arn, JSON.stringify({ username: item.role, password: item.password }), config, put);
        log("wrote secret", item.role, "credential");
      } catch (error) {
        if (error instanceof ProvisionRolesError && error.step === "secret write guard") throw error;
        throw new ProvisionRolesError("secret write", `failed for ${item.role}; a rerun with rotation is required`);
      }
    }
  } catch (error) {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => {});
      if (error instanceof ProvisionRolesError) throw error;
      throw new ProvisionRolesError(action);
    }
    if (error instanceof ProvisionRolesError) throw error;
    throw new ProvisionRolesError("post-commit secret write", "failed; a rerun with rotation is required");
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  try { await provisionRoles({ env: process.env }); console.log("Role provisioning complete"); }
  catch (error) { console.error(error instanceof ProvisionRolesError ? error.message : "Role provisioning failed"); process.exitCode = 1; }
}
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
}
if (isEntryPoint()) void main();
