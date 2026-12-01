import test from "node:test";
import assert from "node:assert/strict";
import { ConfigError, loadConfig } from "./config.ts";

const valid: Record<string, string> = {
  DB_HOST: "db.example.internal",
  DB_PORT: "5432",
  DB_NAME: "mavis",
  DB_SECRET_ARN: "arn:aws:secretsmanager:eu-west-1:123456789012:secret:example/db-AbCdEf",
  APP_REGION: "eu-west-1",
  PORT: "3000",
};

const malformed: Record<string, string> = {
  DB_HOST: "bad host!",
  DB_PORT: "70000x",
  DB_NAME: "1 bad name",
  DB_SECRET_ARN: "not-an-arn-value",
  APP_REGION: "Mars North",
  PORT: "99999",
};

function failure(env: Record<string, string>, name: string, value?: string): Error {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.variable, name);
    assert.ok(error.message.includes(name));
    if (value !== undefined) assert.ok(!error.message.includes(value));
    return error;
  }
  assert.fail(`expected ${name} to be rejected`);
}

test("accepts valid configuration", () => {
  const config = loadConfig(valid);
  assert.equal(config.port, 3000);
  assert.equal(config.db.host, "db.example.internal");
  assert.equal(config.db.port, 5432);
  assert.equal(config.db.name, "mavis");
  assert.equal(config.region, "eu-west-1");
});

test("PORT defaults to 8080", () => {
  const env = { ...valid };
  delete env["PORT"];
  assert.equal(loadConfig(env).port, 8080);
});

for (const name of Object.keys(valid)) {
  test(`${name}: missing is refused naming the variable`, () => {
    const env = { ...valid };
    delete env[name];
    if (name === "PORT") {
      assert.equal(loadConfig(env).port, 8080);
      return;
    }
    failure(env, name);
    failure({ ...env, [name]: "" }, name);
  });

  test(`${name}: malformed is refused without echoing the value`, () => {
    const value = malformed[name] as string;
    failure({ ...valid, [name]: value }, name, value);
  });
}

test("port zero and out-of-range values are malformed", () => {
  failure({ ...valid, DB_PORT: "0" }, "DB_PORT");
  failure({ ...valid, PORT: "-1" }, "PORT");
  failure({ ...valid, PORT: "" }, "PORT");
});
