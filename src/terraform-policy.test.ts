import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

interface HclBlock {
  readonly body: string;
  readonly text: string;
}

const terraformDirectory = new URL("../infra/terraform/", import.meta.url);
function terraformSourceFiles(directory: URL): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = new URL(entry.name, directory);
    if (entry.isDirectory()) return terraformSourceFiles(new URL(`${entry.name}/`, directory));
    return entry.isFile() && entry.name.endsWith(".tf") ? [readFileSync(path, "utf8")] : [];
  });
}
const terraformFiles = terraformSourceFiles(terraformDirectory);
const terraformText = terraformFiles.join("\n");
const ecsText = readFileSync(new URL("../infra/terraform/ecs.tf", import.meta.url), "utf8");
const dockerText = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
const provisionSource = readFileSync(new URL("./provision-roles.ts", import.meta.url), "utf8");

function matchingBrace(text: string, open: number): number {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = open; index < text.length; index++) {
    const character = text[index] as string;
    const next = text[index + 1];
    if (lineComment) {
      if (character === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === "*" && next === "/") {
        blockComment = false;
        index++;
      }
      continue;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === "#") lineComment = true;
    else if (character === "/" && next === "/") {
      lineComment = true;
      index++;
    } else if (character === "/" && next === "*") {
      blockComment = true;
      index++;
    } else if (character === "{") depth++;
    else if (character === "}" && --depth === 0) return index;
  }
  throw new Error("Terraform block has an unmatched opening brace");
}

function blockPattern(pattern: string): RegExp {
  return new RegExp(`(?:^|\\n)\\s*${pattern}\\s*\\{`, "g");
}

function blocks(text: string, pattern: string): HclBlock[] {
  const found: HclBlock[] = [];
  for (const match of text.matchAll(blockPattern(pattern))) {
    const start = (match.index ?? 0) + match[0].lastIndexOf("{");
    const end = matchingBrace(text, start);
    found.push({ body: text.slice(start + 1, end), text: text.slice(match.index ?? 0, end + 1) });
  }
  return found;
}

function header(kind: string, ...labels: string[]): string {
  return [kind, ...labels.map((label) => `"${label}"`)].join("\\s+");
}

function requiredBlock(text: string, kind: string, ...labels: string[]): HclBlock {
  const found = blocks(text, header(kind, ...labels));
  assert.equal(found.length, 1, `Expected one ${kind} block for ${labels.join(" ")}`);
  return found[0] as HclBlock;
}

function childBlocks(body: string, name: string): HclBlock[] {
  return blocks(body, name);
}

function expression(body: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\n)\\s*${name}\\s*=\\s*`);
  const match = pattern.exec(body);
  if (match === null) return undefined;
  const start = match.index + match[0].length;
  let square = 0;
  let round = 0;
  let curly = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < body.length; index++) {
    const character = body[index] as string;
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === "[") square++;
    else if (character === "]") square--;
    else if (character === "(") round++;
    else if (character === ")") round--;
    else if (character === "{") curly++;
    else if (character === "}") curly--;
    else if (character === "\n" && square === 0 && round === 0 && curly === 0) {
      return body.slice(start, index).trim();
    }
  }
  return body.slice(start).trim();
}

function compact(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, "");
}

function strings(value: string | undefined): string[] {
  if (value === undefined) return [];
  return [...value.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((match) => match[1] as string);
}

function securityGroupReferences(value: string | undefined): string[] {
  if (value === undefined) return [];
  return [...value.matchAll(/aws_security_group\.[A-Za-z0-9_]+\.id/g)].map((match) => match[0]);
}

function references(value: string | undefined): string[] {
  if (value === undefined) return [];
  return [...value.matchAll(/\b(?:local|aws_secretsmanager_secret)\.[A-Za-z0-9_.]+/g)].map((match) => match[0]);
}

function policyStatements(name: string): HclBlock[] {
  return childBlocks(requiredBlock(terraformText, "data", "aws_iam_policy_document", name).body, "statement");
}

function statementActions(statement: HclBlock): string[] {
  return strings(expression(statement.body, "actions"));
}

function statementEffect(statement: HclBlock): string {
  return strings(expression(statement.body, "effect"))[0] ?? "Allow";
}

function statementResources(statement: HclBlock): string {
  return expression(statement.body, "resources") ?? "";
}

function isWildcard(value: string): boolean {
  return value.includes("*");
}

const migrationSecret = "aws_secretsmanager_secret.migration.arn";
const appSecret = "aws_secretsmanager_secret.app.arn";
const masterSecret = "local.db_secret_arn";

const masterMutationActions = [
  "secretsmanager:PutSecretValue",
  "secretsmanager:UpdateSecret",
  "secretsmanager:UpdateSecretVersionStage",
  "secretsmanager:DeleteSecret",
  "secretsmanager:RestoreSecret",
  "secretsmanager:RotateSecret",
  "secretsmanager:CancelRotateSecret",
  "secretsmanager:PutResourcePolicy",
  "secretsmanager:DeleteResourcePolicy",
  "secretsmanager:TagResource",
  "secretsmanager:UntagResource",
  "secretsmanager:ReplicateSecretToRegions",
  "secretsmanager:RemoveRegionsFromReplication",
  "secretsmanager:StopReplicationToReplica",
];

test("provisioning secret permissions are limited and master mutations are denied", () => {
  const statements = policyStatements("provision_task");
  const get = statements.filter((item) => statementActions(item).includes("secretsmanager:GetSecretValue") && statementEffect(item) === "Allow");
  const put = statements.filter((item) => statementActions(item).includes("secretsmanager:PutSecretValue") && statementEffect(item) === "Allow");
  assert.equal(get.length, 1, "Provisioning must have one master secret read permission");
  assert.deepEqual(statementActions(get[0] as HclBlock), ["secretsmanager:GetSecretValue"], "Master secret permission must only retrieve its value");
  assert.deepEqual(references(statementResources(get[0] as HclBlock)), [masterSecret], "Master retrieval must target only the RDS master secret");
  assert.equal(put.length, 1, "Provisioning must have one credential write permission");
  assert.deepEqual(statementActions(put[0] as HclBlock), ["secretsmanager:PutSecretValue"], "Credential write permission must only write secret values");
  assert.deepEqual(references(statementResources(put[0] as HclBlock)), [appSecret, migrationSecret], "Credential writes must target only application and migration secrets");
  const allowedSecretActions = statements
    .filter((item) => statementEffect(item) === "Allow")
    .flatMap(statementActions)
    .filter((action) => action.startsWith("secretsmanager:"));
  assert.deepEqual(allowedSecretActions.sort(), ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"], "Provisioning may only read the master secret and write provisioned secrets");
  const deny = statements.find((item) => statementEffect(item) === "Deny" && statementResources(item).includes(masterSecret));
  assert.ok(deny, "Provisioning must deny mutations to the RDS master secret");
  for (const action of masterMutationActions) {
    assert.ok(statementActions(deny as HclBlock).includes(action), `Master secret denial must include ${action}`);
  }
});

test("provisioning and migration policies contain no wildcard action or resource", () => {
  for (const name of ["provision_task", "migration_task"]) {
    for (const statement of policyStatements(name)) {
      assert.ok(statementActions(statement).every((action) => !isWildcard(action)), `${name} policy must not use wildcard actions`);
      assert.ok(!isWildcard(statementResources(statement)), `${name} policy must not use wildcard resources`);
    }
  }
});

test("migration policy allows only retrieval of its migration secret", () => {
  const statements = policyStatements("migration_task");
  const allowed = statements.filter((item) => statementEffect(item) === "Allow");
  assert.equal(allowed.length, 1, "Migration policy must have one allowed statement");
  assert.deepEqual(statementActions(allowed[0] as HclBlock), ["secretsmanager:GetSecretValue"], "Migration policy must allow only secret retrieval");
  assert.deepEqual(references(statementResources(allowed[0] as HclBlock)), [migrationSecret], "Migration retrieval must target only the migration secret");
});

test("application policy denies protected secrets and only allows secret retrieval", () => {
  const statements = policyStatements("app_instance");
  const allowedSecretActions = statements
    .filter((item) => statementEffect(item) === "Allow")
    .flatMap(statementActions)
    .filter((action) => action.startsWith("secretsmanager:"));
  assert.deepEqual(allowedSecretActions, ["secretsmanager:GetSecretValue"], "Application policy may only allow Secrets Manager retrieval");
  const deny = statements.find((item) => statementEffect(item) === "Deny" && statementActions(item).includes("secretsmanager:*"));
  assert.ok(deny, "Application policy must deny every Secrets Manager action on protected secrets");
  assert.ok(statementResources(deny as HclBlock).includes(masterSecret), "Application denial must include the RDS master secret");
  assert.ok(statementResources(deny as HclBlock).includes(migrationSecret), "Application denial must include the migration secret");
});

test("application secret ARN precondition and check reject protected secrets", () => {
  const appSecretResource = requiredBlock(terraformText, "resource", "aws_secretsmanager_secret", "app");
  const preconditions = childBlocks(appSecretResource.body, "precondition");
  assert.equal(preconditions.length, 1, "Application secret resource must have its protected ARN precondition");
  const condition = expression(preconditions[0]?.body ?? "", "condition") ?? "";
  assert.ok(condition.includes("var.app_secret_arns") && condition.includes(masterSecret) && condition.includes(migrationSecret) && condition.includes("!startswith"), "Precondition must reject master and migration secrets in app_secret_arns");
  const check = requiredBlock(terraformText, "check", "app_secret_arns_are_unprotected");
  const assertion = requiredBlock(check.body, "assert");
  const checkCondition = expression(assertion.body, "condition") ?? "";
  assert.ok(checkCondition.includes("var.app_secret_arns") && checkCondition.includes(masterSecret) && checkCondition.includes(migrationSecret) && checkCondition.includes("!startswith"), "Check must reject master and migration secrets in app_secret_arns");
});

test("App Runner is disabled by default and all three resources depend on its setting", () => {
  const setting = requiredBlock(terraformText, "variable", "enable_app_runner");
  assert.equal(compact(expression(setting.body, "default")), "false", "App Runner must default to disabled");
  const resources: Array<[string, string]> = [
    ["aws_apprunner_service", "app"],
    ["aws_apprunner_vpc_connector", "main"],
    ["aws_apprunner_auto_scaling_configuration_version", "main"],
  ];
  for (const [kind, label] of resources) {
    const resource = requiredBlock(terraformText, "resource", kind, label);
    assert.ok(compact(expression(resource.body, "count")).includes("var.enable_app_runner"), `${kind} ${label} count must depend on enable_app_runner`);
  }
});

test("database lifecycle protections exist and no managed secret version is declared", () => {
  const database = requiredBlock(terraformText, "resource", "aws_db_instance", "main");
  assert.equal(compact(expression(database.body, "manage_master_user_password")), "true", "RDS must manage its master password");
  const lifecycle = childBlocks(database.body, "lifecycle");
  assert.equal(lifecycle.length, 1, "RDS must retain its lifecycle protection");
  assert.equal(compact(expression(lifecycle[0]?.body ?? "", "prevent_destroy")), "true", "RDS must prevent destruction");
  const secretVersionResources = blocks(terraformText, 'resource\\s+"aws_secretsmanager_secret_version"\\s+"[^\\"]+"');
  assert.equal(secretVersionResources.length, 0, "No Secrets Manager secret version resource may exist");
});

test("role provisioning command and environment names match its required source list", () => {
  const definition = requiredBlock(ecsText, "resource", "aws_ecs_task_definition", "provision_roles");
  assert.match(definition.text, /command\s*=\s*\[\s*"node"\s*,\s*"src\/provision-roles\.ts"\s*\]/, "Role provisioning command must run node src/provision-roles.ts");
  assert.ok(provisionSource.includes("export async function provisionRoles"), "Role provisioning source file must exist");
  const requiredMatch = /const REQUIRED = \[([\s\S]*?)\] as const;/.exec(provisionSource);
  assert.ok(requiredMatch, "Role provisioning source must expose its REQUIRED environment list");
  const requiredNames = strings(requiredMatch?.[1]);
  const locals = requiredBlock(ecsText, "locals");
  const commonEnvironment = expression(locals.body, "common_task_environment") ?? "";
  const environmentNames = [commonEnvironment, definition.text]
    .flatMap((value) => [...value.matchAll(/\bname\s*=\s*"([A-Z][A-Z0-9_]*)"/g)].map((match) => match[1] as string));
  assert.deepEqual([...new Set(environmentNames)].sort(), [...requiredNames].sort(), "Provisioning environment variable names must equal REQUIRED");
});

test("one-off ECS security group has only the requested restricted TCP egress", () => {
  const securityGroup = requiredBlock(ecsText, "resource", "aws_security_group", "task");
  const egress = childBlocks(securityGroup.body, "egress");
  assert.equal(egress.length, 2, "One-off ECS security group must have exactly two egress rules");
  assert.ok(egress.every((rule) => compact(expression(rule.body, "protocol")) === '"tcp"'), "One-off ECS egress must not allow protocol -1");
  assert.ok(egress.every((rule) => !expression(rule.body, "cidr_blocks")?.includes("0.0.0.0/0")), "One-off ECS egress must not target 0.0.0.0/0");
  const actual = egress.map((rule) => ({
    from: compact(expression(rule.body, "from_port")),
    to: compact(expression(rule.body, "to_port")),
    protocol: compact(expression(rule.body, "protocol")),
    cidrs: compact(expression(rule.body, "cidr_blocks")),
    prefixLists: compact(expression(rule.body, "prefix_list_ids")),
  })).sort((left, right) => left.from.localeCompare(right.from));
  assert.deepEqual(actual, [
    { from: "443", to: "443", protocol: '"tcp"', cidrs: "[var.vpc_cidr]", prefixLists: "[aws_vpc_endpoint.s3.prefix_list_id]" },
    { from: "5432", to: "5432", protocol: '"tcp"', cidrs: "[var.vpc_cidr]", prefixLists: "" },
  ], "One-off ECS egress must be HTTPS and PostgreSQL only, with the S3 endpoint prefix list");
});

test("database CA path matches the bundle installed in the Docker image", () => {
  const variable = requiredBlock(terraformText, "variable", "db_ca_file");
  const configuredPath = strings(expression(variable.body, "default"))[0];
  const addLine = dockerText.split("\n").map((line) => line.trim()).find((line) => line.startsWith("ADD "));
  const installedPath = addLine?.split(/\s+/)[4];
  assert.ok(installedPath, "Dockerfile must install the database CA bundle");
  assert.equal(configuredPath, installedPath, "db_ca_file must equal the Dockerfile CA bundle path");
});

test("application security group has no inline ingress or egress", () => {
  const app = requiredBlock(terraformText, "resource", "aws_security_group", "app");
  assert.equal(childBlocks(app.body, "ingress").length, 0, "Application security group must not define inline ingress rules");
  assert.equal(childBlocks(app.body, "egress").length, 0, "Application security group must not define inline egress rules");
});

test("application security group has exactly its two narrow standalone egress rules", () => {
  const rules = blocks(terraformText, 'resource\\s+"aws_vpc_security_group_egress_rule"\\s+"[^\\"]+"')
    .filter((rule) => compact(expression(rule.body, "security_group_id")) === "aws_security_group.app.id");
  assert.equal(rules.length, 2, "Application egress must contain exactly two rules");
  const actual = rules.map((rule) => {
    assert.ok(strings(expression(rule.body, "description"))[0]?.length, "Each application egress rule must have a description");
    assert.equal(expression(rule.body, "cidr_ipv4"), undefined, "Application egress must not use an IPv4 CIDR destination");
    assert.equal(expression(rule.body, "cidr_ipv6"), undefined, "Application egress must not use an IPv6 CIDR destination");
    assert.equal(expression(rule.body, "prefix_list_id"), undefined, "Application egress must not use a prefix list destination");
    return {
      from: compact(expression(rule.body, "from_port")),
      to: compact(expression(rule.body, "to_port")),
      protocol: compact(expression(rule.body, "ip_protocol")),
      destination: compact(expression(rule.body, "referenced_security_group_id")),
    };
  }).sort((left, right) => left.from.localeCompare(right.from));
  assert.deepEqual(actual, [
    { from: "443", to: "443", protocol: '"tcp"', destination: "aws_security_group.endpoints.id" },
    { from: "5432", to: "5432", protocol: '"tcp"', destination: "aws_security_group.db.id" },
  ], "Application egress must be TCP 443 to endpoints and TCP 5432 to the database only");
});

test("Terraform security group rules do not allow all protocols or broad egress destinations", () => {
  const groups = blocks(terraformText, 'resource\\s+"aws_security_group"\\s+"[^\\"]+"');
  for (const group of groups) {
    for (const direction of ["ingress", "egress"]) {
      for (const rule of childBlocks(group.body, direction)) {
        assert.notEqual(compact(expression(rule.body, "protocol")), '"-1"', "No security group rule may allow all protocols");
        if (direction === "egress") {
          for (const attribute of ["cidr_blocks", "ipv6_cidr_blocks"]) {
            assert.ok(!strings(expression(rule.body, attribute)).some((cidr) => cidr === "0.0.0.0/0" || cidr === "::/0"), "No security group egress may target the internet");
          }
        }
      }
    }
  }
  const egressRules = blocks(terraformText, 'resource\\s+"aws_vpc_security_group_egress_rule"\\s+"[^\\"]+"');
  for (const rule of egressRules) {
    assert.notEqual(compact(expression(rule.body, "ip_protocol")), '"-1"', "No standalone security group rule may allow all protocols");
    for (const attribute of ["cidr_ipv4", "cidr_ipv6"]) {
      const destination = strings(expression(rule.body, attribute));
      assert.ok(!destination.includes("0.0.0.0/0") && !destination.includes("::/0"), "No standalone egress rule may target the internet");
    }
  }
  const ingressRules = blocks(terraformText, 'resource\\s+"aws_vpc_security_group_ingress_rule"\\s+"[^\\"]+"');
  for (const rule of ingressRules) {
    assert.notEqual(compact(expression(rule.body, "ip_protocol")), '"-1"', "No standalone security group rule may allow all protocols");
  }
  const legacyRules = blocks(terraformText, 'resource\\s+"aws_security_group_rule"\\s+"[^\\"]+"');
  for (const rule of legacyRules) {
    assert.notEqual(compact(expression(rule.body, "protocol")), '"-1"', "No security group rule may allow all protocols");
    if (strings(expression(rule.body, "type")).includes("egress")) {
      for (const attribute of ["cidr_blocks", "ipv6_cidr_blocks"]) {
        assert.ok(!strings(expression(rule.body, attribute)).some((cidr) => cidr === "0.0.0.0/0" || cidr === "::/0"), "No security group egress rule may target the internet");
      }
    }
  }
});

test("no ingress rule resource attaches to the application security group", () => {
  const ingressRules = [
    ...blocks(terraformText, 'resource\\s+"aws_vpc_security_group_ingress_rule"\\s+"[^\\"]+"'),
    ...blocks(terraformText, 'resource\\s+"aws_security_group_rule"\\s+"[^\\"]+"'),
  ];
  for (const rule of ingressRules) {
    const attached = expression(rule.body, "security_group_id") ?? expression(rule.body, "group_id");
    assert.notEqual(compact(attached), "aws_security_group.app.id", "No ingress rule resource may attach to the application security group");
  }
});

test("database and endpoint ingress remain limited to application and one-off groups", () => {
  const database = requiredBlock(terraformText, "resource", "aws_security_group", "db");
  const databaseIngress = childBlocks(database.body, "ingress");
  assert.equal(databaseIngress.length, 1, "Database security group must have one ingress rule");
  assert.deepEqual(databaseIngress.map((rule) => ({
    from: compact(expression(rule.body, "from_port")),
    to: compact(expression(rule.body, "to_port")),
    protocol: compact(expression(rule.body, "protocol")),
    groups: securityGroupReferences(expression(rule.body, "security_groups")),
    cidrs: strings(expression(rule.body, "cidr_blocks")),
  })), [{
    from: "5432",
    to: "5432",
    protocol: '"tcp"',
    groups: ["aws_security_group.app.id", "aws_security_group.task.id"],
    cidrs: [],
  }], "Database ingress must allow TCP 5432 only from application and one-off groups");

  const endpoints = requiredBlock(terraformText, "resource", "aws_security_group", "endpoints");
  const endpointIngress = childBlocks(endpoints.body, "ingress");
  assert.equal(endpointIngress.length, 2, "Endpoint security group must have two ingress rules");
  const actualEndpointIngress = endpointIngress.map((rule) => ({
    from: compact(expression(rule.body, "from_port")),
    to: compact(expression(rule.body, "to_port")),
    protocol: compact(expression(rule.body, "protocol")),
    groups: securityGroupReferences(expression(rule.body, "security_groups")),
    cidrs: strings(expression(rule.body, "cidr_blocks")),
  })).sort((left, right) => (left.groups[0] ?? "").localeCompare(right.groups[0] ?? ""));
  assert.deepEqual(actualEndpointIngress, [{
    from: "443",
    to: "443",
    protocol: '"tcp"',
    groups: ["aws_security_group.app.id"],
    cidrs: [],
  }, {
    from: "443",
    to: "443",
    protocol: '"tcp"',
    groups: ["aws_security_group.task.id"],
    cidrs: [],
  }], "Endpoint ingress must allow TCP 443 only from application and one-off groups");
});
