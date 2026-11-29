# mavis-food-ordering

A lightweight, mobile-friendly ordering and order-management website for a small food business in London.

This repository currently contains the **deployment foundation**: Terraform under `infra/terraform/` that provisions the environment on which the application runs. It also contains the initial **core data model** as plain PostgreSQL SQL migrations with standalone database tests (see below). The application itself, and its container image, are not part of this change.

> **Proposal status.** The approved architecture (A17) requires a single HTTPS application, a managed relational database with automated backups, a separate image store with caching, and configuration/secrets supplied through the environment. It does not choose a provider or region. AWS, `eu-west-2` (London), App Runner, RDS for PostgreSQL, S3, CloudFront and Terraform are **proposals** that need review (including data residency, cost, backup retention and availability expectations) before anything is deployed.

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
| Application hosting and HTTPS | One AWS App Runner service running a caller-supplied container image. The managed `*.awsapprunner.com` endpoint is HTTPS. |
| Database | Amazon RDS for PostgreSQL in private subnets, encrypted, not publicly accessible, automated backups enabled (`db_backup_retention_days`, default 7). |
| Database access | An App Runner VPC connector places outbound traffic in the VPC. The database security group only accepts PostgreSQL traffic from the application security group. |
| Database credentials | RDS-managed master credentials stored in AWS Secrets Manager. They are not injected into the service and never appear in source code. The service receives only the secret's ARN (`DB_SECRET_ARN`); the application reads the secret from Secrets Manager at runtime (see below). |
| Image storage | A private S3 bucket (all public access blocked, encrypted, versioned), separate from the application. |
| Image delivery and caching | CloudFront distribution with an origin access control and the managed `CachingOptimized` cache policy. Viewers are redirected to HTTPS. |
| Application permissions | An App Runner instance role limited to object operations on the image bucket and `GetSecretValue` on the database secret (and any extra secrets you list). |

Out of scope: application features, building the container image, payments, native apps, custom domains and DNS or certificates for custom domains.

## Prerequisites

- Terraform `>= 1.5` and AWS credentials available to Terraform through the standard AWS environment/profile mechanisms (do not commit credentials).
- A container image already available in a registry App Runner supports: Amazon ECR (private) or ECR Public. The image must listen on `app_port` and read the environment values below.
- An application that works with PostgreSQL and the S3/CloudFront image workflow.

### Unmet deployment prerequisite: runtime database-secret retrieval

This repository contains no application code, so nothing here reads `DB_SECRET_ARN`. Before deployment, the **application** must implement runtime retrieval of the secret named by `DB_SECRET_ARN` and use it to connect to PostgreSQL. This belongs to the application work and is not delivered by this change. Until it exists, the service cannot authenticate to the database.

The application must also have a network path to AWS Secrets Manager. The service's outbound traffic goes through the VPC connector and the private subnets have no internet route (only an S3 gateway endpoint is provisioned), so a NAT gateway or a Secrets Manager VPC interface endpoint will be needed. Neither is provisioned here; adding one is separate infrastructure work.

## Inputs

All inputs are non-secret. See `infra/terraform/variables.tf` for defaults and descriptions.

| Variable | Purpose |
| --- | --- |
| `aws_region` | AWS region (default `eu-west-2`). |
| `project_name`, `environment` | Naming and tagging. |
| `app_image_identifier` | **Required.** Full image reference, including tag. |
| `app_image_repository_type` | `ECR` (private) or `ECR_PUBLIC`. |
| `app_port`, `app_cpu`, `app_memory`, `health_check_path` | Service sizing and health check. |
| `app_min_instances`, `app_max_instances` | Auto scaling bounds. |
| `app_environment` | Extra non-secret environment variables for the application. |
| `app_secret_arns` | Map of environment variable name to the full ARN (no suffix) of an existing Secrets Manager secret, for application secrets such as a session key. Create these secrets outside Terraform so values stay out of state and code. |
| `vpc_cidr` | VPC range. |
| `db_name`, `db_username`, `db_engine_version`, `db_instance_class`, `db_allocated_storage` | Database settings. |
| `db_backup_retention_days`, `db_multi_az`, `db_deletion_protection`, `db_skip_final_snapshot` | Backup and resilience settings. |

## Environment provided to the application

Set by Terraform at runtime (these override same-named keys in `app_environment`):

- `DB_HOST`, `DB_PORT`, `DB_NAME` (plain environment values)
- `DB_SECRET_ARN` (plain environment value: the full ARN of the RDS-managed Secrets Manager secret)
- `IMAGE_BUCKET`, `IMAGE_BASE_URL` (S3 bucket name and CloudFront URL), `APP_REGION`
- Anything listed in `app_secret_arns`, injected as App Runner runtime secrets (full secret ARN)

`DB_USERNAME` and `DB_PASSWORD` are **not** provided. App Runner runtime secrets accept only a full secret ARN or a Parameter Store parameter, so JSON keys of the RDS-managed secret cannot be selected there.

### Database credential flow

1. RDS creates and manages the master credentials in Secrets Manager, stored as JSON containing `username` and `password`.
2. Terraform passes the secret's ARN to the application as the plain environment variable `DB_SECRET_ARN`.
3. At runtime the application calls Secrets Manager `GetSecretValue` for `DB_SECRET_ARN` using the App Runner instance role, which is permitted that action only on the database secret and the ARNs in `app_secret_arns`.
4. The application parses the JSON, reads `username` and `password`, and connects to PostgreSQL at `DB_HOST`:`DB_PORT`, database `DB_NAME`.

Because the application retrieves the secret itself, it can obtain rotated credentials; App Runner resolves injected secrets only at deployment, so injection would not follow rotation. Handling rotation (refreshing the secret and reconnecting) is application behavior.

The database uses TLS-capable PostgreSQL; the application should connect with TLS.

## Terraform workflow

```sh
cd infra/terraform
terraform init
terraform fmt -check
terraform validate
terraform plan -var 'app_image_identifier=public.ecr.aws/example/app:1.0.0' -var 'app_image_repository_type=ECR_PUBLIC' -out tfplan
# review the plan, then:
terraform apply tfplan
terraform output
```

Review the plan for: one App Runner service, a private database with backups enabled, a private bucket with the CloudFront distribution, narrowly scoped IAM, and no hard-coded secrets.

## Outputs

- `service_url` – HTTPS URL of the application.
- `image_delivery_url` – HTTPS CloudFront URL for images.
- `image_bucket_name`, `database_endpoint`, `database_port`, `database_name`, `database_secret_arn`, `app_instance_role_arn`, `vpc_id` – non-secret configuration references. The database password is never output.

## State and secret handling

- Terraform state can contain sensitive values and infrastructure detail. **Never commit state files** (`*.tfstate`, `tfplan`) or `*.tfvars` containing sensitive values.
- For shared or production use, configure a secured remote backend (for example an encrypted, access-controlled S3 bucket with locking) before applying.
- Database master credentials are managed by RDS in Secrets Manager. Application secrets are referenced by ARN only.
- The database secret is not configured with a customer-managed KMS key in this configuration, so no `kms:Decrypt` permission is granted. If a customer-managed key is later used for the secret, grant `kms:Decrypt` on that key only.

## Operational notes and risks

- The application must implement runtime retrieval of the secret named by `DB_SECRET_ARN` and connect to PostgreSQL with it; this is an unmet deployment prerequisite that belongs to the application work (see Prerequisites).
- The VPC connector routes all of the service's outbound traffic through the VPC. The private subnets have no internet route; an S3 gateway endpoint is included. Reaching Secrets Manager at runtime, or any other outbound internet access, needs a NAT gateway or suitable VPC endpoints and routes (extra cost) after reviewing needs.
- Costs, capacity, backup retention, recovery objectives and availability (e.g. `db_multi_az`) are unspecified and need confirmation before deployment.
- Data retention and privacy requirements (e.g. UK GDPR) need to be confirmed separately.
