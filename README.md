# mavis-food-ordering

A lightweight, mobile-friendly ordering and order-management website for a small food business in London.

This repository contains the application and its deployment foundation. Terraform under `infra/terraform/` provisions AWS App Runner, private Amazon RDS for PostgreSQL, image storage and delivery, private network connectivity, and deliberate one-off ECS runs for database role provisioning and migrations. The initial core data model is documented below.

> **Deployment status.** The approved architecture uses AWS in `eu-west-2` by default, App Runner, RDS for PostgreSQL 16, S3, CloudFront, ECS Fargate, and Terraform. Review residency, cost, backup retention, capacity, and availability settings for the target environment before applying infrastructure. Use the staged workflow and approval controls in the [provisioning and rollback runbook](infra/terraform/RUNBOOK.md).

## Core data model (database schema)

The schema targets PostgreSQL, the engine configured for the database in `infra/terraform/`. The migrations and application runtime are separate concerns; migrations are applied deliberately, not by HTTP start-up.

| File | Purpose |
| --- | --- |
| `db/migrations/001_core_data_model.sql` | Numbered SQL migration creating `categories`, `menu_items`, `orders`, `order_lines`, `settings` and `admin_users`. |
| `db/migrations/002_protect_settings_singleton.sql` | Append-only migration that refuses `DELETE` and `TRUNCATE` on `settings` and adds the fail-closed `ordering_status` view. |
| `db/tests/core_data_model_test.sql` | Standalone SQL test script checking constraints, uniqueness, delete protection, order-line snapshots, settings protection and the fail-closed ordering contract. |

Migrations are append-only: an applied migration is never edited, and later changes are added as new numbered files that are applied in order.

Design notes:

- **Money is stored as integer pence** (`price_pence`, `unit_price_pence`, `total_pence`). All application code and integrations use the same convention. No payment fields, delivery pricing or customer accounts are modelled.
- **Orders** have a unique `order_number` (uniqueness only; generation belongs to the application), a status limited to `Pending Acceptance` (the default), `Confirmed`, `Preparing`, `Ready`, `Completed` and `Declined`, customer name, phone, optional email, `fulfilment_method` (`collection` or `delivery`), instructions, total and timestamps. Delivery orders require address line, town/city and postcode; collection orders must leave all three empty.
- **Order lines** store a snapshot of the item name, unit price and quantity at submission. They reference `menu_items` with `ON DELETE RESTRICT`, so an item used by an order cannot be hard-deleted; availability is a separate flag (`is_available`). Editing a menu item or making it unavailable never changes existing order lines.
- **Categories** are flat (name and sort order). A menu item may have no category in the schema (`category_id` is nullable); the admin menu interface requires a category when creating or saving an item. Categories are not deleted by that interface.
- **Settings** is a singleton row holding the `ordering_enabled` flag. Migration 002 refuses `DELETE` and `TRUNCATE` on `settings` (SQLSTATE `23001`, `restrict_violation`); `UPDATE` is still allowed. **Admin users** hold a unique (case-insensitive) email, a password hash and an `is_active` flag.
- Customer contact details are stored for fulfilment; retention and privacy requirements (e.g. UK GDPR) need to be confirmed separately.

### Ordering flag contract: fail closed

If the settings row is missing, or cannot be read for any reason, **ordering is disabled, never enabled**. Consumers should read through `ordering_status`, which always returns exactly one row and yields `false` when the settings row is absent. Any read error must be treated as "ordering disabled". Consumers must not interpret an empty result from `settings` as enabled. The triggers guard ordinary delete/truncate statements but can be disabled by sufficiently privileged database roles, so they do not replace access control.

### Validating on a scratch database

On a clean scratch PostgreSQL database, apply the migrations in order and run the SQL tests. The test script runs in a transaction and rolls back its changes; the role should own the tables because one test temporarily disables a trigger.

```sh
psql -v ON_ERROR_STOP=1 -f db/migrations/001_core_data_model.sql "$DATABASE_URL"
psql -v ON_ERROR_STOP=1 -f db/migrations/002_protect_settings_singleton.sql "$DATABASE_URL"
psql -v ON_ERROR_STOP=1 -f db/tests/core_data_model_test.sql "$DATABASE_URL"
```

## Architecture

| Concern | Implementation |
| --- | --- |
| Application hosting and HTTPS | One AWS App Runner service running the caller-supplied Node.js and TypeScript image. |
| Database | Amazon RDS for PostgreSQL 16 in private subnets, encrypted, with automated backups. |
| Database access | App Runner uses a VPC connector. The database security group accepts traffic only from the application and one-off execution groups. |
| Database credentials | RDS manages the master credential. Separate provisioning creates application and migration roles and secrets. App Runner reads only the application secret at runtime. |
| Database transport | The application and one-off runs use `DB_CA_FILE` and TLS with server certificate verification. |
| Private connectivity | Private endpoints provide Secrets Manager, ECR, CloudWatch Logs and S3 connectivity. |
| Image storage and delivery | Private, encrypted, versioned S3 storage and CloudFront image delivery with origin access control. |
| Deliberate database operations | ECS Fargate one-off runs provision roles and apply migrations inside the VPC, outside App Runner. |

## Prerequisites

- Terraform `>= 1.5` and AWS credentials available to Terraform through standard environment or profile mechanisms. Never commit credentials.
- A reviewed Terraform backend, protected state and locking, approved region, and non-secret environment values.
- An application image available in ECR or ECR Public. It listens on `app_port`, includes the RDS CA bundle, and passes the `/ready` health check.
- Permissions for Terraform plan/apply, pushing the one-off image, starting deliberate ECS runs, and inspecting run status and logs. Operators do not read secret values.
- A second-person review and approval of every plan.

## Inputs and runtime configuration

Terraform inputs are non-secret; see `infra/terraform/variables.tf`. Important inputs include `aws_region`, `project_name`, `environment`, `app_image_identifier`, `enable_app_runner`, resource sizing, `app_environment`, `app_secret_arns`, `db_ca_file`, database sizing, and backup and deletion-protection controls.

Terraform supplies `DB_HOST`, `DB_PORT`, `DB_NAME`, `APP_REGION`, `DB_SECRET_ARN`, and `DB_CA_FILE`. `IMAGE_BUCKET` and `IMAGE_BASE_URL` identify image storage/delivery. Secret values are retrieved at runtime from Secrets Manager using the instance role; passwords do not belong in environment variables. App Runner cannot read the master or migration secret.

## Terraform and staged deployment

Follow the full [provisioning and rollback runbook](infra/terraform/RUNBOOK.md) for approvals, image publishing, ECS JSON examples, verification, failure recovery and rollback. The staged workflow is:

1. Initialize, format-check, validate and plan from `infra/terraform` with `enable_app_runner` false. Have a second person review the plan; apply only the approved plan.
2. Build and push the role-provisioning and migration image with a unique immutable tag.
3. Start the role-provisioning Fargate run in private subnets; verify completion and logs without reading secret values.
4. Start the migration run and confirm completion.
5. Enable App Runner, review its plan independently, and apply after approval.

The migration command is `node src/migration.ts`; migrations apply deliberately, never during HTTP start-up. Migration reruns validate checksums and apply pending migrations only. Applied migrations are not rolled back by Terraform.

## Outputs, state and safeguards

`service_url` is the HTTPS App Runner URL when enabled. Other outputs identify image delivery, database/network resources, secret ARNs, application role and one-off task resources. The master secret ARN is a reference only; do not retrieve its value.

Terraform state is stored in a separate encrypted S3 bucket/key for each environment with native locking. Restrict state access; no secret values belong in state. Use immutable image tags and reviewed plans. RDS deletion protection, `prevent_destroy`, secret recovery windows, automated backups and a recovery plan are safeguards, not substitutes for operational review. Never disable safeguards or destroy resources without an approved recovery plan.

The VPC connector sends App Runner outbound traffic through private subnets. Check required interface and S3 endpoints before diagnosing connectivity. `/ready` confirms a database response and `/` is a liveness response. Cost, capacity, backup retention, recovery objectives, residency and privacy requirements require environment-specific review.

## Administrator authentication

Administrator sign-in is `POST /admin/api/sign-in`; sign-out is `POST /admin/api/sign-out`, and an authenticated administrator can create another administrator with `POST /admin/api/admins`. Requests and responses use JSON. There is no default administrator or public registration route; the first administrator is provisioned through a separately authorized operational process.

Passwords are stored as salted scrypt hashes. Sessions use opaque random cookie tokens; only SHA-256 token hashes are stored in PostgreSQL. The cookie is scoped to `/admin` and uses `HttpOnly`, `Secure`, and `SameSite=Strict`. State-changing admin requests require the `x-csrf-token` returned by sign-in. The sole unauthenticated page exception is `GET /admin`, which serves a static sign-in shell; menu data and all other admin paths remain authenticated.

Failed sign-ins are keyed by normalized email. Five failures trigger a 15-minute lock. On failed sign-in, attempts older than 24 hours are removed only if no lock remains active; successful sign-in removes expired sessions. Apply `db/migrations/003_admin_auth.sql` after the existing migrations and run `db/tests/admin_auth_test.sql` against a scratch PostgreSQL database.

## Admin menu and categories

Open **`GET /admin`** to reach the Mavis-facing menu management page. The sign-in shell is available before authentication and contains no menu data. After signing in with an administrator account, the page lets Mavis:

- Create and edit food items with a name, description, ingredients, GBP price, required category, and availability.
- Create categories, rename them, and change their order using move-up and move-down controls. Categories are a flat list.
- Mark an item available or unavailable independently of its order history.

Menu data is served only through authenticated `/admin/api/menu` routes. Changes use parameterized database queries and are protected by the session and CSRF token. The interface does not support category or item deletion, category hierarchy, images, or stock tracking. Making an item unavailable or editing its current details updates only the `menu_items` record; historical order-line name and price snapshots are not changed.

## First administrator

Run deliberately from the application image with `node src/create-admin.ts`. It creates the first administrator only; it does not start an HTTP listener, and the application does not run it at startup.

Set `ADMIN_EMAIL` to the administrator's email. Create a Secrets Manager secret beforehand whose value is a JSON object with a `password` field, then set `ADMIN_PASSWORD_SECRET_ARN` to its ARN. The password must contain 12 to 1024 characters. Do not place it in environment variables or command-line arguments. The command reads the secret at runtime, uses the application database secret and verified PostgreSQL TLS connection, and never writes to Secrets Manager.

Running the command requires migrations to be applied and the application database role to have permission to create administrator records. An existing administrator with the same normalized email is reported as already provisioned; further administrators can be created through the signed-in admin interface. A deployed ECS run definition, IAM permission to read the administrator password secret, and runbook steps for running this command in AWS remain operational prerequisites.
