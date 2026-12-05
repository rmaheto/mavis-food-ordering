# Provisioning and rollback runbook

## 1. Purpose, scope, and reversibility

This runbook provisions the Terraform environment in `infra/terraform`, creates the PostgreSQL roles and credentials, applies database migrations, and enables the TypeScript application on AWS App Runner. It covers controlled stages, evidence, and recovery. It does not authorize an infrastructure change; obtain approval for every plan and apply. Terraform state, image tags, and secret values must remain protected. Operators never read a secret value.

| Step | Reversibility | Notes |
| --- | --- | --- |
| Review plan, initialize Terraform, build and push a uniquely tagged image | Reversible | A pushed immutable image remains in the registry; stop using it rather than overwrite it. |
| Stage one Terraform apply with App Runner disabled | Reversible with care | Resources can be changed or removed, except the database has destruction safeguards and secret deletion has a recovery window. |
| Provision database roles and credentials | Reversible with care | Safe to rerun. A committed credential rotation cannot be undone; rotate again to recover. |
| Apply migration files | Irreversible | The migration ledger is append only. Use a new forward migration to correct a change. |
| Enable App Runner and verify service health | Reversible | A later approved plan can disable or update the service; existing database changes remain. |
| Delete secrets or destroy the database | Irreversible in operational effect | Secret recovery is time limited; database destruction is blocked by safeguards unless deliberately changed and separately approved. |

## 2. Prerequisites and operator permissions

Before starting, confirm the reviewed environment, region, Terraform workspace and backend, non-secret variable values, image source, database recovery expectations, and an approved maintenance window. Terraform must meet the version requirement in `versions.tf` and use the configured AWS provider. Configure remote state protection and locking before a shared or production apply. See [section 16](#16-terraform-remote-state) for the bootstrap and recovery procedure.

Operators require permissions to run Terraform plan and apply for the approved resources; build and push the container image to the private ECR repository; start a deliberate ECS Fargate run; inspect ECS status and CloudWatch logs; and read non-sensitive Terraform outputs. A second person must review and approve each plan. Use separate least-privilege identities where available. Operators never read, copy, print, or place a secret value in a terminal, variable file, log, ticket, or deployment record. No human handles a database password.

## 3. Secret identities and credential custody

| Credential | Readers | Writers and custody |
| --- | --- | --- |
| RDS managed master secret, identified by `database_secret_arn` | RDS and the role provisioning task role only. The provisioning role has `GetSecretValue` for this secret. | RDS manages the value and its rotation. The provisioning role explicitly denies secret mutation actions against it. App Runner and the migration task have no access. No human reads it. |
| Application database secret, identified by `app_database_secret_arn` | The App Runner instance role at runtime. The provisioning task can read the master credential but does not need to read this application value. | The role provisioning task writes it after creating or rotating the application role. Humans do not write or read its value. |
| Migration database secret, identified by `migration_database_secret_arn` | The migration task role. The role provisioning task writes it; App Runner is explicitly denied access. | The role provisioning task writes it after creating or rotating the migration role. Humans do not write or read its value. |

The provisioning task also has a specific permission to write values only to the application and migration secrets. The migration task role is limited to reading its secret. The application instance role reads the application secret and any approved ARNs in `app_secret_arns`, and has explicit denial for the master and migration secrets. Outputs expose secret ARNs, not secret values.

## 4. Terraform plan review and approval

For stage one, set `enable_app_runner` to false in the protected variables file. Supply `app_image_identifier` as a valid reference even though the service is disabled. Review non-secret values for `aws_region`, `project_name`, `environment`, `db_name`, `db_username`, database size and resilience, `db_deletion_protection`, `db_skip_final_snapshot`, `db_ca_cert_identifier`, `db_ca_file`, `app_db_role`, `migration_db_role`, and application configuration. Keep credentials out of Terraform variables.

Run initialization, formatting check, validation, and plan from `infra/terraform`; save the plan in a protected location. Before apply, a second person checks all of the following:

- No replacement or destruction of `aws_db_instance.main`; `prevent_destroy` is present and deletion protection remains enabled.
- No `aws_secretsmanager_secret_version` or other Terraform resource containing a secret value appears. The secret resources contain metadata only.
- IAM statements have the intended read and write scope, including the explicit master secret mutation denial and app role denials.
- The four interface endpoints are `secretsmanager`, `ecr.api`, `ecr.dkr`, and `logs`; the S3 gateway endpoint is present.
- The app group may reach only the database group on TCP 5432 and the endpoint group on TCP 443; the one-off group may reach TCP 5432 and TCP 443 inside the VPC CIDR and TCP 443 to the S3 gateway prefix list. No group allows all protocols or an internet destination.
- After the stage one apply, list the application security group egress rules and confirm there are exactly two: TCP 5432 to the database group and TCP 443 to the endpoint group, with no allow all rule. Stop if any other rule exists.
- The VPC and private subnets have no public address assignment or internet route. The App Runner service, connector, and scaling configuration remain absent while disabled.
- Image, database, backups, TLS CA, secret ARN, and output changes match the approved request. There are no unexplained IAM, network, or database changes.

Record reviewer approval and apply only the exact approved plan. If the plan is stale, changed, or unclear, stop and obtain a fresh review.

## 5. Build and push the one-off image

The one-off image repository is immutable and has push scanning enabled. Build the repository image from the checked out, reviewed source; the Dockerfile includes the RDS CA bundle at the default `db_ca_file` path. Use a unique immutable tag that identifies the reviewed revision, and do not reuse a tag. Authenticate to the ECR registry using the approved image-push identity, then push the image to the `task_repository_url` output with that tag. Set `app_image_identifier` in the variables file to this full image reference for the Terraform task definitions and later App Runner plan. Verify the push completed and the tag resolves before running ECS.

## 6. Network connectivity and diagnosis

The RDS instance, ECS runs, App Runner VPC connector and four interface endpoints use the private subnets. App Runner egress uses `aws_security_group.app`; deliberate ECS runs use `aws_security_group.task`. The app group may reach only the database group on TCP 5432 and the endpoint group on TCP 443. The one-off group may reach TCP 5432 and TCP 443 inside the VPC CIDR, and TCP 443 to the S3 gateway prefix list. No group allows all protocols or an internet destination. Adding S3 or any external destination for the application requires a separately approved change. `aws_security_group.endpoints` accepts HTTPS from those groups. `aws_security_group.db` accepts PostgreSQL port 5432 from those groups. The private route table has the S3 gateway endpoint and no internet route. Interface endpoint private DNS is enabled.

If ECS cannot pull its image, check the image reference and immutable tag, task execution role permissions for ECR authorization and image layers, ECR API and registry endpoints, endpoint DNS and HTTPS ingress, and the task subnet route association. If Secrets Manager is unreachable, check its interface endpoint, private DNS, endpoint group ingress, task group egress, task role permissions, region and secret ARN identity. Never diagnose by printing a value. If the database is unreachable, verify the private database endpoint and port, subnet placement, database status, the security group source, `DB_NAME`, `DB_CA_FILE` file availability, and TLS certificate verification. For a blocked application connection, check it against the two application egress rules: TCP 5432 to the database group or TCP 443 to the endpoint group. Check ECS stop reason and CloudWatch logs for safe error messages. Do not open public access as a troubleshooting shortcut.

## 7. Safe provisioning order

Follow this order and do not enable App Runner early:

1. Review and apply stage one with `enable_app_runner` false.
2. Build and push the immutable image and set its reference in the variables file.
3. Run role provisioning and verify its completion.
4. Run the migration and verify its completion.
5. Set `enable_app_runner` to true only after preparing and reviewing a fresh Terraform plan, then apply that approved plan.

A failure stops progression. Resolve it and rerun the relevant safe operation before continuing.

## 8. One-off ECS Fargate role provisioning run

Read non-sensitive outputs such as `task_cluster_name`, `role_provisioning_task_definition_arn`, `private_subnet_ids`, and `task_security_group_id`. Build a JSON input file locally from those outputs. The following is a template; replace each angle bracket placeholder with the corresponding non-secret output. Do not add credentials or secret values.

```json
{
  "cluster": "<TASK_CLUSTER_NAME>",
  "taskDefinition": "<ROLE_PROVISIONING_TASK_DEFINITION_ARN>",
  "launchType": "FARGATE",
  "count": 1,
  "networkConfiguration": {
    "awsvpcConfiguration": {
      "subnets": ["<PRIVATE_SUBNET_ID_1>", "<PRIVATE_SUBNET_ID_2>"],
      "securityGroups": ["<TASK_SECURITY_GROUP_ID>"],
      "assignPublicIp": "DISABLED"
    }
  }
}
```

Use the approved AWS identity and pass operation parameters through the JSON file, not individual CLI parameters:

```sh
aws ecs run-task --cli-input-json file://<role-provisioning-input.json>
```

Record the returned run identifier without recording sensitive data. Wait until ECS reports the run stopped, then inspect its container exit code and the `/mavis-food-ordering-production/one-off` log group, using the actual project and environment name if different. The expected successful lines include <code>created role&#61;&lt;role&gt; object&#61;role</code> for newly created roles, or <code>validated role&#61;&lt;role&gt; object&#61;role</code> for existing roles; <code>applied role&#61;mavis_migrator object&#61;schema_migrations</code>; grants and membership revocation lines; `updated credentials` and `wrote secret` lines when credentials are created or rotated; and `Role provisioning complete`. Exact lines depend on whether roles already exist. Never copy secret values from output; the program does not log them. A nonzero exit or missing completion line means stop and inspect the redacted failure message and logs before rerunning.

## 9. Verify application and migration roles

Confirm provisioning exited successfully and verify role metadata through an approved database audit query or administrative review without retrieving credentials. The application role is `mavis_app` by default and the migration role is `mavis_migrator`; the variables `app_db_role` and `migration_db_role` can change these names. Both are distinct login roles with no superuser, database creation, role creation, replication, or row security bypass privileges, and both have `NOINHERIT`. The application role has database connection, schema usage, and ordinary table and sequence access, but no schema creation. The migration role has schema creation and owns migration-created objects. Provisioning checks existing roles for these properties and refuses incompatible roles. Confirm the migration role owns public objects and the application role has read-only access to the migration ledger. Do not use a query or console action that reveals a password.

## 10. PostgreSQL 16 creator membership

On PostgreSQL 16, the bootstrap user retains a creator membership in each of the two provisioned roles with the admin option. Those memberships have set and inherit disabled. Provisioning checks for unexpected residual memberships and expects the bootstrap creator membership to retain those properties. This preserves the required role ownership and provisioning behavior without granting the application or migration role membership in other roles.

## 11. Migration run

After successful role provisioning, create a second ECS input file using `task_cluster_name`, `migration_task_definition_arn`, the same private subnet outputs, and `task_security_group_id`, with public IP disabled. Use the JSON input file with `aws ecs run-task --cli-input-json file://<migration-input.json>`. Wait for stop, inspect exit code and the one-off log stream, and require `Migrations complete: <count> applied` with exit code zero. The migration command is `node src/migration.ts`; it retrieves only the migration credential and uses verified TLS.

Migrations run in numeric order and are tracked by `schema_migrations`, with checksums and an advisory lock. A successful rerun skips already applied, unchanged migrations. It refuses gaps, changed files, unfinished ledger rows, or concurrent lock acquisition. Do not edit an applied migration or delete ledger rows to retry. Investigate a failure and use an approved new forward migration when correction is required. Applied schema changes are not rolled back by repeating Terraform or a migration run.

## 12. Enable application and check health

Once provisioning and migration both succeed, set `enable_app_runner` to true in the variables file and review a new plan. Check that the plan creates the App Runner VPC connector, scaling configuration and service, uses the reviewed immutable image reference, retains the instance role restrictions, configures the expected port and `/ready` health path, and introduces no unrelated changes. Apply only after independent approval.

Check the `service_url` output and call its HTTPS root and `/ready` paths. Root is a liveness response; `/ready` returns success only when the database answers and otherwise returns a generic unavailable response. The App Runner health check uses `health_check_path`, default `/ready`. Confirm service status is running and health checks pass. If it fails to start, inspect App Runner deployment events and logs, then check image availability, container port, startup configuration, `DB_SECRET_ARN`, application role permission, private Secrets Manager connectivity, `DB_CA_FILE`, verified TLS, and database security group access. Correct the source of failure, push a new immutable image if needed, and use an approved plan. Do not place values in logs or diagnostic records.

## 13. Credential rotation and recovery

To rotate application and migration credentials, run the role provisioning task again with a container override setting `ROTATE_DB_CREDENTIALS` to `true`. Add an override like this to the JSON input file under its `overrides` object, then use the file with `--cli-input-json`:

```json
{
  "containerOverrides": [
    {
      "name": "provision-roles",
      "environment": [
        { "name": "ROTATE_DB_CREDENTIALS", "value": "true" }
      ]
    }
  ]
}
```

Include the same cluster, task definition, launch type and private network configuration used for the provisioning run in that input file. The task uses the master credential only to update the two database roles, commits the database changes, then writes the new application and migration secret values. Do not rotate the RDS master credential with this task; only RDS managed rotation changes that credential.

The running App Runner instances are not proactively replaced when these secrets change. Existing connections can continue using their established sessions; new connections retrieve credentials at runtime. On authentication failure the application refreshes the secret and retries. Check service health and connection behavior after rotation. If the database role change committed but a secret write failed or returned an unexpected identity, the program reports that a rerun with rotation is required. Rerun with rotation enabled so the role password and secret value are brought back into agreement. Do not attempt to print, hand-edit, or recover a value from logs. A committed rotation is not reversed; another successful rotation is the recovery.

## 14. Failure handling and rollback by step

Stop at the first failed step and preserve the failed run identifier, exit code, plan, and redacted logs. Reruns of role provisioning are safe: existing roles are validated, grants and ledger setup are reapplied, and credentials are written only on first creation or explicit rotation. Migration reruns validate the ledger and apply only pending files. Never blindly repeat an unclear or partially completed action.

- Plan review or stage one apply: do not apply a rejected or stale plan. Correct configuration and obtain another review. If a reversible resource is wrong, prepare a reviewed corrective plan. Do not remove database deletion safeguards to make a plan pass.
- Image build or push: retain the failed build evidence, fix the cause, and publish a new immutable tag. Do not overwrite an existing image.
- Role provisioning: inspect exit status and safe logs. A transaction failure before commit rolls back database changes. A post-commit secret write error needs the rotation recovery in section 13. Rerun only after confirming the cause is addressed.
- Migration: inspect the coded error and ledger state without changing applied files or rows. Correct forward with a new migration; an applied migration is irreversible.
- App Runner enablement or startup: an approved plan can disable or update the service. This does not revert migrations or credentials. Diagnose service events, logs and connectivity before retrying.
- Credential rotation: if committed, rerun with rotation to establish matching values. Existing connections are not proactively replaced.
- Secret deletion: deletion has a seven day recovery window in the Terraform secret resources, but recovery is not guaranteed after the window. Treat deletion as irreversible and require separate approval.
- Database destruction: `aws_db_instance.main` has Terraform `prevent_destroy`; RDS deletion protection is enabled by default through `db_deletion_protection`. These safeguards block ordinary accidental destruction. Destruction is irreversible operationally; do not change safeguards or destroy a database without a separate recovery plan, explicit approval and verified backups. `db_skip_final_snapshot` defaults to false.

## 15. Audit evidence and post-deployment checklist

Retain the reviewed plan and approval, apply result, non-secret Terraform outputs, image revision and immutable tag, ECS run identifiers and exit codes, redacted log locations, migration count, App Runner deployment events, health check results, and database backup status in the approved audit system. Do not retain secret values or include real credentials in this runbook. Use angle bracket placeholders for environment-specific identifiers in copied examples.

- [ ] Terraform workspace, backend, region, and variable file reviewed; `enable_app_runner` stage recorded.
- [ ] Independent plan review confirms no database replacement, secret value resource, or unexpected IAM, endpoint, or security group change.
- [ ] Stage one apply succeeded with App Runner disabled; database backups and deletion protection are enabled.
- [ ] After the stage one apply, the application security group egress rules were listed and confirmed to be exactly two: TCP 5432 to the database group and TCP 443 to the endpoint group, with no allow all rule; stop if any other rule exists.
- [ ] Immutable image is available at `task_repository_url`; its reference is recorded without credentials.
- [ ] Role provisioning exited zero; both roles and expected grants were verified without reading secrets.
- [ ] Migration exited zero; ledger and applied migration count were checked.
- [ ] App Runner plan was independently approved and applied; service status is healthy.
- [ ] HTTPS root and `/ready` checks succeeded; image delivery endpoint and application functions were checked.
- [ ] TLS verification, private network paths, secret custody, log access, and backup status were validated.
- [ ] Audit evidence is stored securely, and no secret value appears in terminal history, logs, plan artifacts, or records.
- [ ] Remote state uses separate environment keys, protected versioned storage, native locking, and the documented recovery process.

## 16. Terraform remote state

Use one protected state bucket and one state key for each environment. Never share a key between environments, and do not use Terraform workspaces for environment separation. State includes resource details and ARNs, even when no secret values are present. Limit state readers to operators who need it for infrastructure work; do not grant broad or routine access.

### Bootstrap and initialization

For each environment and account, apply `infra/terraform/bootstrap` first with local state. Protect the resulting small local state file in approved protected storage; it contains resource details and must not be committed. Read the bootstrap outputs for the bucket name, key alias, and region, then create the real backend configuration file locally using those values and the environment's state key. Never commit that real file. From the main Terraform root, run initialization with the backend configuration file, for example `terraform init -backend-config=backend.hcl`. Keep the bootstrap state and main state separate.

### Locking and concurrent applies

The S3 backend uses its native lock file. Terraform obtains that lock before changing shared state. If a second apply starts while the lock is held, it cannot proceed and reports that state is locked; wait for the first apply to finish. Do not bypass the lock. Release a stale lock only after two people independently confirm that no apply is running and that the lock belongs to an abandoned operation. Record the confirmation and lock identifier, then use Terraform's force unlock procedure.

### Recovery, retention, and access

Bucket versioning retains earlier state object versions and provides recovery from an accidental or damaged state update. Identify the correct earlier object version and restore that state version before continuing. Run a fresh Terraform plan after restoration; it must show no unexpected change. Stop and investigate if the plan differs unexpectedly. Versioning and the lifecycle rule retain the newest ten noncurrent versions and expire older noncurrent versions after the configured retention days; incomplete multipart uploads are also removed. Preserve the protected bootstrap state file separately. State can reveal resource details and ARNs, but it must not contain secret values; only authorized infrastructure operators may read it.
