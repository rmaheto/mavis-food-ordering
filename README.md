# mavis-food-ordering

A lightweight, mobile-friendly ordering and order-management website for a small food business in London. This repository contains a TypeScript/Node.js application and Terraform deployment foundation for AWS App Runner and private Amazon RDS for PostgreSQL. See the [provisioning and rollback runbook](infra/terraform/RUNBOOK.md) before deployment.

## Administrator authentication

The JSON authentication routes are:

- `POST /admin/auth/sign-in` accepts email and password. A successful response sets a Secure, HttpOnly, SameSite=Strict session cookie and returns a CSRF token.
- `POST /admin/auth/sign-out` revokes the current session; send the CSRF token in `X-CSRF-Token`.
- `POST /admin/admins` creates an additional administrator and requires an authenticated session and `X-CSRF-Token`.

Every other request under `/admin`, including requests for unknown paths, is checked server-side and refused without a valid session. Mutating requests require CSRF validation. Sessions are opaque random tokens with server-side expiry; only session-token hashes are stored. Passwords are salted scrypt hashes. Failed sign-ins are limited persistently by normalized email only (not by peer address), so administrators sharing an App Runner proxy address do not lock each other out. There is no public signup or registration route.

**Initial administrator provisioning is undefined and must be agreed as a secure, operator-controlled procedure before production.** No public bootstrap endpoint is provided. Migration `003_admin_auth.sql` adds session and sign-in-attempt tables; it does not provision an initial account.

## Database

Migrations are append-only and run deliberately using the separate migration role and the existing migration runner. The application role is least-privileged, obtains its database credential from AWS Secrets Manager at runtime, and connects using PostgreSQL TLS with server certificate verification. Application startup does not run migrations.

| File | Purpose |
| --- | --- |
| `db/migrations/001_core_data_model.sql` | Core ordering schema, including administrator records. |
| `db/migrations/002_protect_settings_singleton.sql` | Protects settings and adds the fail-closed ordering view. |
| `db/migrations/003_admin_auth.sql` | Session and sign-in-attempt persistence. |
| `db/tests/core_data_model_test.sql` | Core database behavior checks. |
| `db/tests/admin_auth_test.sql` | Authentication schema checks. |

Apply the migrations in numeric order, then run both SQL tests on a scratch PostgreSQL database. The tests roll back their data. Applied migrations must not be changed.

Money is stored in integer pence. Orders retain line-item snapshots; customer contact details support fulfilment, and customer accounts are not provided. Confirm data-retention and privacy requirements separately.

## Deployment notes

Terraform provisions App Runner, private PostgreSQL RDS and the supporting AWS infrastructure. Deliberate one-off ECS tasks provision database roles and apply migrations. The app uses the application database role; migration tasks use a separate role. Do not place secret values in environment configuration or logs. Review the Terraform runbook for deployment, approvals and recovery.

`/` is a liveness endpoint. `/ready` requires database connectivity and the latest migration to be applied. Application startup does not migrate the database.
