# mavis-food-ordering

A lightweight, mobile-friendly ordering and order-management website for a small food business in London.

This repository currently contains the **deployment foundation**: Terraform under `infra/terraform/` that provisions the environment on which the application runs. The application itself, and its container image, are not part of this change.

> **Proposal status.** The approved architecture (A17) requires a single HTTPS application, a managed relational database with automated backups, a separate image store with caching, and configuration/secrets supplied through the environment. It does not choose a provider or region. AWS, `eu-west-2` (London), App Runner, RDS for PostgreSQL, S3, CloudFront and Terraform are **proposals** that need review (including data residency, cost, backup retention and availability expectations) before anything is deployed.

## Architecture

| Concern | Implementation |
| --- | --- |
| Application hosting and HTTPS | One AWS App Runner service running a caller-supplied container image. The managed `*.awsapprunner.com` endpoint is HTTPS. |
| Database | Amazon RDS for PostgreSQL in private subnets, encrypted, not publicly accessible, automated backups enabled (`db_backup_retention_days`, default 7). |
| Database access | An App Runner VPC connector places outbound traffic in the VPC. The database security group only accepts PostgreSQL traffic from the application security group. |
| Database credentials | RDS-managed master credentials stored in AWS Secrets Manager. They are injected into the service as runtime secrets and never appear in source code. |
| Image storage | A private S3 bucket (all public access blocked, encrypted, versioned), separate from the application. |
| Image delivery and caching | CloudFront distribution with an origin access control and the managed `CachingOptimized` cache policy. Viewers are redirected to HTTPS. |
| Application permissions | An App Runner instance role limited to object operations on the image bucket and `GetSecretValue` on the database secret (and any extra secrets you list). |

Out of scope: application features, building the container image, payments, native apps, custom domains and DNS or certificates for custom domains.

## Prerequisites

- Terraform `>= 1.5` and AWS credentials available to Terraform through the standard AWS environment/profile mechanisms (do not commit credentials).
- A container image already available in a registry App Runner supports: Amazon ECR (private) or ECR Public. The image must listen on `app_port` and read the environment values below.
- An application that works with PostgreSQL and the S3/CloudFront image workflow.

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
| `app_secret_arns` | Map of environment variable name to the ARN of an existing Secrets Manager secret, for application secrets such as a session key. Create these secrets outside Terraform so values stay out of state and code. |
| `vpc_cidr` | VPC range. |
| `db_name`, `db_username`, `db_engine_version`, `db_instance_class`, `db_allocated_storage` | Database settings. |
| `db_backup_retention_days`, `db_multi_az`, `db_deletion_protection`, `db_skip_final_snapshot` | Backup and resilience settings. |

## Environment provided to the application

Set by Terraform at runtime (these override same-named keys in `app_environment`):

- `DB_HOST`, `DB_PORT`, `DB_NAME` (plain environment values)
- `DB_USERNAME`, `DB_PASSWORD` (injected from the RDS-managed Secrets Manager secret)
- `DB_SECRET_ARN` (reference to the managed secret)
- `IMAGE_BUCKET`, `IMAGE_BASE_URL` (S3 bucket name and CloudFront URL), `APP_REGION`
- Anything listed in `app_secret_arns`, injected as secrets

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

## Operational notes and risks

- The VPC connector routes all of the service's outbound traffic through the VPC. The private subnets have no internet route; an S3 gateway endpoint is included. If the application needs other outbound internet access, add a NAT gateway and routes (extra cost) after reviewing needs.
- Costs, capacity, backup retention, recovery objectives and availability (e.g. `db_multi_az`) are unspecified and need confirmation before deployment.
- Data retention and privacy requirements (e.g. UK GDPR) need to be confirmed separately.
