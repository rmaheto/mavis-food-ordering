# mavis-food-ordering

A lightweight, mobile-friendly ordering and order-management website for a small food business in London.

This repository contains the application and its deployment foundation. Terraform under `infra/terraform/` provisions AWS App Runner, private Amazon RDS for PostgreSQL, image storage and delivery, private network connectivity, and deliberate one-off ECS runs for database role provisioning and migrations. The initial core data model is documented below.

> **Deployment status.** The approved architecture uses AWS in `eu-west-2` by default, App Runner, RDS for PostgreSQL 16, S3, CloudFront, ECS Fargate, and Terraform. Review residency, cost, backup retention, capacity, and availability settings for the target environment before applying infrastructure. Use the staged workflow and approval controls in the [provisioning and rollback runbook](infra/terraform/RUNBOOK.md).

## Core data model (database schema)

The schema targets PostgreSQL, the engine configured for the database in `infra/terraform/`. It is a schema artifact only: it does not include application runtime code, a migration runner, or any deployment. The migrations are not applied to any database by this repository; applying them to a live or managed database is separate work.

| File | Purpose |
| --- | --- |
| `db/migrations/001_core_data_model.sql` | Numbered, plain SQL migration creating `categories`, `menu_items`, `orders`, `order_lines`, `settings` and `admin_users`. |
| `db/migrations/002_protect_settings_singleton.sql` | Append-only migration that refuses `DELETE` and `TRUNCATE` on `settings` and adds the fail-closed `ordering_status` view. |
| `db/tests/core_data_model_test.sql` | Standalone SQL test script checking constraints, uniqueness, delete protection, order-line snapshots, settings protection and the fail-closed ordering contract. |

Migrations are append-only: an applied migration is never edited, and later changes are added as new numbered files that are applied in order.

Design notes:

- **Money is stored as integer pence** (`price_pence`, `unit_price_pence`, `total_pence`). All future application code and integrations must use the same convention. No payment fields, delivery pricing or customer accounts are modelled.
- **Orders** have a unique `order_number` (uniqueness only; the generation strategy belongs to the application), a `status` limited to `Pending Acceptance` (the default), `Confirmed`, `Preparing`, `Ready`, `Completed` and `Declined`, customer name, phone, optional email, `fulfilment_method` (`collection` or `delivery`), instructions, total and timestamps. Delivery orders require address line, town/city and postcode; collection orders must leave all three empty.
- **Order lines** store a snapshot of the item name, unit price and quantity at submission. They reference `menu_items` with `ON DELETE RESTRICT`, so a menu item used by any order cannot be hard-deleted; availability is a separate flag (`is_available`). Editing a menu item or making it unavailable never changes existing order lines.
- **Categories** are flat (name and sort order). A menu item may have no category (`category_id` is nullable); whether every item must have one is left to the application. Deleting a category leaves its items uncategorised.
- **Settings** is a singleton row holding the `ordering_enabled` flag. Migration 002 refuses `DELETE` and `TRUNCATE` on `settings` (SQLSTATE `23001`, `restrict_violation`); `UPDATE` is still allowed, so the flag stays manageable. **Admin users** hold a unique (case-insensitive) email, a password hash and an `is_active` flag; hashing and sign-in are application behavior.
- Customer contact details are stored for fulfilment; retention and privacy requirements (e.g. UK GDPR) need to be confirmed separately.

### Ordering flag contract: fail closed

If the settings row is missing, or cannot be read for any reason, **ordering is disabled, never enabled**. There is no application code in this repository yet, so the contract is stated here and expressed in the database:

- Consumers should read the flag through the view `ordering_status`, which always returns exactly one row. Its `ordering_enabled` column is the value from the settings row, or `false` when no settings row exists.
- Any error while reading the flag (connection failure, permission error, timeout, missing relation, unexpected result) must be treated by the application as "ordering disabled".
- Consumers must not read `settings` directly and treat an empty result as enabled, and must not default to enabled.
- The triggers on `settings` guard ordinary `DELETE` and `TRUNCATE` statements. They can be disabled by sufficiently privileged database roles (for example the table owner or a superuser), so they do not replace access control, and the view remains the fail-closed fallback.
- The SQL tests verify the absent-row behavior of the database only. Handling of unreadable settings is an application responsibility that cannot be tested here.

### Validating on a scratch database

On a clean scratch PostgreSQL database, apply the migrations in order and then run the tests (the test script runs in a transaction and rolls back its changes). The role used should own the tables, because the absent-row test temporarily disables a trigger on `settings`.

```sh
psql -v ON_ERROR_STOP=1 -f db/migrations/001_core_data_model.sql "$DATABASE_URL"
psql -v ON_ERROR_STOP=1 -f db/migrations/002_protect_settings_singleton.sql "$DATABASE_URL"
psql -v ON_ERROR_STOP=1 -f db/tests/core_data_model_test.sql "$DATABASE_URL"
```

The test script prints a notice on success and raises an error on the first failed check.

## Architecture

| Concern | Implementation |
| --- | --- |
| Application hosting and HTTPS | One AWS App Runner service running the caller-supplied Node.js and TypeScript image. The managed endpoint uses HTTPS. |
| Database | Amazon RDS for PostgreSQL 16 in private subnets, encrypted, not publicly accessible, with automated backups. |
| Database access | App Runner uses a VPC connector. The database security group accepts PostgreSQL traffic only from the application and one-off execution security groups. |
| Database credentials | RDS manages the master credential and its Secrets Manager secret. A separate provisioning run creates application and migration roles and their secrets. App Runner reads only the application secret at runtime; the migration run reads only the migration secret. |
| Database transport | The application and one-off runs use `DB_CA_FILE` and TLS with server certificate verification. RDS forces SSL through its parameter group. |
| Private connectivity | Four private interface endpoints provide Secrets Manager, ECR API, ECR registry, and CloudWatch Logs connectivity. An S3 gateway endpoint serves the private route table. |
| Image storage and delivery | Private, encrypted, versioned S3 storage and CloudFront image delivery with origin access control. |
| Application permissions | The App Runner instance role reads the application database secret and approved `app_secret_arns`; explicit denials protect the master and migration secrets. |
| Deliberate database operations | ECS Fargate one-off runs provision roles and apply migrations inside the VPC, outside the App Runner service. |

## Prerequisites

- Terraform `>= 1.5` and AWS credentials available to Terraform through the standard AWS environment or profile mechanisms. Never commit credentials.
- A reviewed Terraform backend, protected state and locking for shared use, an approved region, and non-secret environment values.
- An application image available in ECR or ECR Public. The image listens on `app_port`, supports the runtime configuration below, includes the RDS CA bundle at `db_ca_file`, and passes the `/ready` health check.
- Permissions for Terraform plan and apply, pushing the one-off image, starting deliberate ECS runs, and inspecting run status and logs. Operators do not read secret values.
- A second-person review and approval of every plan before apply.

## Inputs

All Terraform inputs are non-secret. See `infra/terraform/variables.tf` for defaults and descriptions.

| Variable | Purpose |
| --- | --- |
| `aws_region` | AWS region; default `eu-west-2`. |
| `project_name`, `environment` | Resource naming and tags. |
| `app_image_identifier` | Required full image reference including tag. |
| `app_image_repository_type` | `ECR` or `ECR_PUBLIC`. |
| `enable_app_runner` | Defaults to false; enable the service only after roles and migrations succeed. |
| `app_port`, `app_cpu`, `app_memory`, `app_min_instances`, `app_max_instances`, `health_check_path` | App Runner port, sizing, scaling and health check settings. |
| `app_environment` | Additional non-secret application environment values. Never put secrets here. |
| `app_secret_arns` | Map of application environment variable names to existing Secrets Manager ARNs. Values remain in Secrets Manager. |
| `db_ca_file`, `db_ca_cert_identifier`, `db_parameter_group_family` | CA bundle path and RDS PostgreSQL TLS settings. |
| `app_db_role`, `migration_db_role` | Database role names created by the role provisioning run. |
| `vpc_cidr` | VPC range. |
| `db_name`, `db_username`, `db_engine_version`, `db_instance_class`, `db_allocated_storage` | Database role, bootstrap username, engine version and capacity. The bootstrap password is managed by RDS. |
| `db_backup_retention_days`, `db_multi_az`, `db_deletion_protection`, `db_skip_final_snapshot` | Backup and resilience controls. Deletion protection defaults to enabled and final snapshots are retained by default. |

## Environment provided to the application

Terraform provides these runtime values. The application reads secret values using its instance role; it does not receive a database password in the environment.

- `DB_HOST`, `DB_PORT`, `DB_NAME`, and `APP_REGION` are non-secret configuration.
- `DB_SECRET_ARN` is the application database secret ARN, not the RDS master secret ARN.
- `DB_CA_FILE` identifies the RDS CA bundle path, default `/etc/ssl/rds/global-bundle.pem`.
- `IMAGE_BUCKET` and `IMAGE_BASE_URL` identify the private image bucket and CloudFront URL.
- `app_secret_arns` entries are injected as App Runner runtime secrets using their configured ARNs.

The application instance role retrieves the application credential from Secrets Manager at runtime and connects to PostgreSQL using TLS with CA verification. The role has no permission to read the master or migration secret. The separate migration run uses `MIGRATION_DB_SECRET_ARN` and its dedicated task role. The role provisioning run alone reads the RDS managed master credential and writes the application and migration credentials. No human handles a database password.

## Terraform and staged deployment

Use the complete [provisioning and rollback runbook](infra/terraform/RUNBOOK.md) for plan review, image publishing, ECS JSON input examples, verification, failure recovery and rollback. The workflow is deliberately staged:

1. Initialize, format-check, validate and plan from `infra/terraform`. Set `enable_app_runner` to false in the variables file. Have a second person review the plan for database replacements, secret value resources, IAM scope, endpoints and security groups. Apply only the approved plan.
2. Build and push the role provisioning and migration image to the `task_repository_url` output using a unique immutable tag. Set `app_image_identifier` to the reviewed image reference.
3. Start the role provisioning Fargate run in the private subnets using `role_provisioning_task_definition_arn`, `task_cluster_name` and `task_security_group_id`. Wait for completion and verify its exit code and logs without reading secret values.
4. Start the migration run using `migration_task_definition_arn` and the same private network outputs. Confirm migration completion before proceeding.
5. Set `enable_app_runner` to true in the variables file. Review the new plan independently, confirm its App Runner service and VPC connector changes, and apply only after approval.

The migration container command is `node src/migration.ts`; the application starts with the Dockerfile command. Migration reruns validate checksums and apply pending migrations only. Applied migrations are not rolled back by Terraform. Use immutable image tags and reviewed plans for subsequent releases as well.

## Outputs

- `service_url` is the HTTPS service URL when App Runner is enabled, otherwise null.
- `image_delivery_url` and `image_bucket_name` identify image delivery resources.
- `database_endpoint`, `database_port`, `database_name`, and `vpc_id` are non-secret connection and network references.
- `database_secret_arn` identifies the RDS managed master secret. Do not retrieve its value; only the provisioning task role may read it.
- `app_database_secret_arn` and `migration_database_secret_arn` identify the dedicated role credentials.
- `app_instance_role_arn` identifies the App Runner instance role.
- `task_repository_url`, `task_cluster_name`, `role_provisioning_task_definition_arn`, `migration_task_definition_arn`, `private_subnet_ids`, and `task_security_group_id` support deliberate one-off runs.

## State and secret handling

- Terraform state is stored in a separate S3 bucket and key for each environment, encrypted with the bootstrap KMS key and protected by native lock files. Never share keys or use workspaces; follow [runbook section 16](infra/terraform/RUNBOOK.md#16-terraform-remote-state).
- Apply the separate bootstrap with local state first, protect that small state file, then create a local real backend configuration from its outputs and initialize the main root. Never commit the real backend file.
- S3 versioning provides state history and recovery. Restore the required earlier object version, then require a reviewed plan with no unexpected change; see [runbook section 16](infra/terraform/RUNBOOK.md#16-terraform-remote-state).
- State reveals resource details and ARNs. Restrict read access to authorized infrastructure operators; no secret values belong in state.
- RDS manages the master credential in Secrets Manager. Terraform exposes only its ARN. Application and migration secret values are written by the role provisioning run and are not stored as Terraform values.
- Operators do not read or copy secret values. Keep logs, plan artifacts, and audit records free of credentials.

## Operations and safeguards

The database uses `prevent_destroy` and RDS deletion protection. Secret resources have a seven day recovery window. Neither safeguard replaces backup and recovery planning. Applied migrations and committed credential rotations are not reversible; follow the runbook to recover safely. Do not disable safeguards or destroy resources without a separately approved recovery plan.

The VPC connector routes App Runner outbound traffic through private subnets. Check the Secrets Manager, ECR API, ECR registry and CloudWatch Logs interface endpoints and the S3 gateway endpoint before diagnosing connectivity. The `/ready` endpoint confirms a database response, while `/` is a liveness response. Cost, capacity, backup retention, recovery objectives, and availability settings such as `db_multi_az` require environment-specific review.

Data retention and privacy requirements (e.g. UK GDPR) need to be confirmed separately.

## Administrator authentication

Administrator sign-in is available at `POST /admin/api/sign-in`; sign-out is `POST /admin/api/sign-out`, and an authenticated administrator can create another administrator with `POST /admin/api/admins`. Requests and responses use JSON. There is no default administrator and no public registration route, so the first administrator must be provisioned through a separately authorized operational process.

Passwords are stored as salted scrypt hashes. Sessions use opaque random cookie tokens; only SHA-256 token hashes are stored in PostgreSQL. The cookie is scoped to `/admin` and uses `HttpOnly`, `Secure`, and `SameSite=Strict`. State-changing admin requests require the `x-csrf-token` returned by sign-in. All `/admin` paths except the sign-in endpoint are authenticated before route dispatch.

Failed sign-ins are keyed by normalized email only. Five failures trigger a 15-minute lock. On failed sign-in the application removes attempts older than 24 hours only when no lock remains active; successful sign-in removes expired sessions. Apply `db/migrations/003_admin_auth.sql` after the existing migrations and run `db/tests/admin_auth_test.sql` against a scratch PostgreSQL database.

## First administrator

Run the command deliberately from the application image with `node src/create-admin.ts`. It creates the first administrator only; it does not start an HTTP listener, and the application does not run it at startup.

Set `ADMIN_EMAIL` to the administrator's email address. Create a Secrets Manager secret beforehand whose value is a JSON object with a `password` field, then set `ADMIN_PASSWORD_SECRET_ARN` to that secret's ARN. The password must contain 12 to 1024 characters. Do not put the password in environment variables or command-line arguments. The command reads the secret at runtime, uses the application database secret and verified PostgreSQL TLS connection, and never writes to Secrets Manager.

Running the command requires the database migrations to be applied and the application database role to have permission to create administrator records. An existing administrator with the same normalized email is reported as already provisioned; if another administrator exists, sign in and create any further administrators through the administrator interface.

Before this command can run in a deployed environment, an ECS run definition, IAM permission to read the administrator password secret, and runbook steps for running the command in AWS are still required.

## Admin menu and categories

Open **`GET /admin`** to reach the Mavis-facing menu management page. The sign-in shell is available before authentication and contains no menu data. After signing in with an administrator account, the page lets Mavis:

- Create and edit food items with a name, description, ingredients, GBP price, required category, and availability.
- Create categories, rename them, and change their order using move-up and move-down controls. Categories are a flat list.
- Mark an item available or unavailable independently of its order history.

Menu data is served only through authenticated `/admin/api/menu` routes. Changes use parameterized database queries and are protected by the session and CSRF token. The interface does not support category or item deletion, category hierarchy, images, or stock tracking. Making an item unavailable or editing its current details updates only the `menu_items` record; historical order-line name and price snapshots are not changed.

## Order status lookup

Customers can check an order using `POST /api/orders/status` with a JSON object containing exactly `orderNumber` and `telephoneNumber`. The endpoint requires `application/json` and returns only the current status when both values match. Unknown order numbers and telephone mismatches receive the same generic not-found response.

Status checks are throttled per order using a SHA-256 digest of the trimmed order number. Five attempts within a 15-minute window trigger a fixed 15-minute lock; requests made during an active lock are rejected without looking up the order. A successful match clears that order's throttle record. The lookup table stores only the digest and attempt timestamps/count, not the order number or telephone number. Apply `db/migrations/004_order_lookup_limits.sql` after migrations 001–003. Run `db/tests/order_lookup_limits_test.sql` on scratch PostgreSQL; request bodies larger than 8192 bytes are rejected and the connection is closed without draining the remaining body.

## Public menu page

Customers can view the public menu without signing in at `GET /menu`. Items are grouped by category, with uncategorised items shown last; the page shows item names, prices, availability and thumbnails without exposing descriptions or ingredients. Unavailable items remain visible but have no ordering controls.

Set the optional `IMAGE_BASE_URL` configuration to the base URL where menu images are delivered. A thumbnail is rendered only when its stored reference is a safe relative path; absolute URLs, parent-directory traversal, backslashes, encoded references and other unsafe values show the image-unavailable fallback instead. Without a configured image base URL, all thumbnails use that fallback.

## Image uploads and thumbnails

Mavis can choose a JPEG, PNG or WebP image while creating or editing a menu item. The server verifies the file content, rejects invalid or oversized submissions, re-encodes accepted images as JPEG and generates a thumbnail automatically. Both outputs are stored under generated object names and their paired references are saved with the menu item. Choosing another image replaces the current one; no visual-content moderation is performed.

Configure the optional `IMAGE_BUCKET` setting with the name of the already provisioned private image bucket. `IMAGE_BASE_URL` remains the HTTPS delivery address used to display thumbnails. When `IMAGE_BUCKET` is not set, the application still starts and the administrator upload endpoint reports that image uploads are unavailable.

Apply `db/migrations/005_menu_item_images.sql` after the earlier migrations. The constraint requires the original and thumbnail references to be both absent or both present. Run `db/tests/menu_item_images_test.sql` on a scratch PostgreSQL database with every migration applied.
