// Start-up configuration: read and validated once, never connects to anything.
// Errors name the offending variable and never its value.

export interface Config {
  readonly port: number;
  readonly region: string;
  readonly db: {
    readonly host: string;
    readonly port: number;
    readonly name: string;
    readonly secretArn: string;
  };
}

export class ConfigError extends Error {
  readonly variable: string;
  constructor(variable: string, problem: "missing" | "malformed") {
    super(`Invalid configuration: ${variable} is ${problem}`);
    this.name = "ConfigError";
    this.variable = variable;
  }
}

const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const DB_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const SECRET_ARN =
  /^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const PORT = /^\d{1,5}$/;

export const DEFAULT_PORT = 8080;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new ConfigError(name, "missing");
  return value;
}

function matching(env: NodeJS.ProcessEnv, name: string, pattern: RegExp, max = 255): string {
  const value = required(env, name);
  if (value.length > max || !pattern.test(value)) throw new ConfigError(name, "malformed");
  return value;
}

function parsePort(name: string, value: string): number {
  const port = PORT.test(value) ? Number(value) : 0;
  if (port < 1 || port > 65535) throw new ConfigError(name, "malformed");
  return port;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const host = matching(env, "DB_HOST", HOST, 253);
  const dbPort = parsePort("DB_PORT", required(env, "DB_PORT"));
  const name = matching(env, "DB_NAME", DB_NAME, 63);
  const secretArn = matching(env, "DB_SECRET_ARN", SECRET_ARN, 2048);
  const region = matching(env, "APP_REGION", REGION, 32);
  const rawPort = env["PORT"];
  const port = rawPort === undefined ? DEFAULT_PORT : parsePort("PORT", rawPort);
  return { port, region, db: { host, port: dbPort, name, secretArn } };
}
