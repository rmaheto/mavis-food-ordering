// Start-up configuration: read and validated once, never connects to anything.
// Errors name the offending variable and never its value.

import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseStoreProfile, type StoreProfile } from "./store-profile.ts";

export interface Config {
  readonly port: number;
  readonly region: string;
  readonly imageBaseUrl?: string;
  readonly imageBucket?: string;
  readonly storeProfile: StoreProfile;
  readonly db: {
    readonly host: string;
    readonly port: number;
    readonly name: string;
    readonly secretArn: string;
    readonly caFile: string;
    readonly ca: string;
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

const DNS_LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const DB_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
export const SECRET_ARN =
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

// A DNS name: at most 253 characters, dot-separated labels of 1 to 63 letters,
// digits and hyphens, none starting or ending with a hyphen, none empty.
function hostname(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  if (value.length > 253 || !value.split(".").every((label) => DNS_LABEL.test(label))) {
    throw new ConfigError(name, "malformed");
  }
  return value;
}

// The CA file must be readable and parse as a certificate.
function certificateAuthority(env: NodeJS.ProcessEnv, name: string): { caFile: string; ca: string } {
  const caFile = required(env, name);
  try {
    const ca = readFileSync(caFile, "utf8");
    new X509Certificate(ca);
    return { caFile, ca };
  } catch {
    throw new ConfigError(name, "malformed");
  }
}

function parsePort(name: string, value: string): number {
  const port = PORT.test(value) ? Number(value) : 0;
  if (port < 1 || port > 65535) throw new ConfigError(name, "malformed");
  return port;
}

function optionalImageBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const value = env["IMAGE_BASE_URL"];
  if (value === undefined) return undefined;
  if (/[\s\u0000-\u001f\u007f]/.test(value) || value.endsWith("?") || value.endsWith("#")) {
    throw new ConfigError("IMAGE_BASE_URL", "malformed");
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname === "" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      throw new Error("invalid URL");
    }
    return value;
  } catch {
    throw new ConfigError("IMAGE_BASE_URL", "malformed");
  }
}

function optionalImageBucket(env: NodeJS.ProcessEnv): string | undefined {
  const value = env["IMAGE_BUCKET"];
  if (value === undefined) return undefined;
  if (value.length < 3 || value.length > 63 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/.test(value)
    || value.includes("..") || /^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    throw new ConfigError("IMAGE_BUCKET", "malformed");
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const host = hostname(env, "DB_HOST");
  const dbPort = parsePort("DB_PORT", required(env, "DB_PORT"));
  const name = matching(env, "DB_NAME", DB_NAME, 63);
  const secretArn = matching(env, "DB_SECRET_ARN", SECRET_ARN, 2048);
  const { caFile, ca } = certificateAuthority(env, "DB_CA_FILE");
  const region = matching(env, "APP_REGION", REGION, 32);
  const rawPort = env["PORT"];
  const port = rawPort === undefined ? DEFAULT_PORT : parsePort("PORT", rawPort);
  const imageBaseUrl = optionalImageBaseUrl(env);
  const imageBucket = optionalImageBucket(env);
  let storeProfile: StoreProfile;
  try {
    storeProfile = parseStoreProfile(env["STORE_PROFILE_JSON"]);
  } catch {
    throw new ConfigError("STORE_PROFILE_JSON", "malformed");
  }
  return { port, region, ...(imageBaseUrl === undefined ? {} : { imageBaseUrl }), ...(imageBucket === undefined ? {} : { imageBucket }), storeProfile, db: { host, port: dbPort, name, secretArn, caFile, ca } };
}
