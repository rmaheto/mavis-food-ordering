# mavis-food-ordering

A lightweight, mobile-friendly ordering and order-management website for a small food business in London. The server-rendered TypeScript application runs on Node.js and uses PostgreSQL on Amazon RDS. Terraform under `infra/terraform/` provisions AWS App Runner, private RDS, image storage and delivery, and deliberate one-off ECS runs for database operations. See the [provisioning and rollback runbook](infra/terraform/RUNBOOK.md) before changing infrastructure.

## Database and operations

The numbered SQL migrations are append-only. Migration 001 creates the core menu, order, settings and administrator tables. Migration 002 protects the settings singleton and provides the `ordering_status` view. Further migrations add administrator authentication, order-lookup limits and menu images. Apply migrations deliberately using the one-off migration task; application startup never migrates the database. Do not apply these migrations directly to a live database without the reviewed deployment process.

Prices are stored as integer pence. Order lines retain the item name and price snapshot from submission. The settings singleton contains the one `ordering_enabled` flag. Always read it through `ordering_status`: the view returns false when the singleton row is absent, and an application read error must also be treated as disabled. The application and migration roles are separate least-privilege PostgreSQL roles; connections use TLS with server certificate verification. The application retrieves its database credential from AWS Secrets Manager at runtime.

For the complete database contract, migrations and scratch-database tests, see `db/migrations/` and `db/tests/`. For Terraform inputs, staged deployment, recovery, remote state and secret handling, see the [runbook](infra/terraform/RUNBOOK.md). Never commit credentials or put secret values in Terraform variables, application environment configuration or command-line arguments.

## Administrator access

`GET /admin` opens the Mavis-facing administrator page. The sign-in shell is available before authentication and does not contain menu data. Sign-in is `POST /admin/api/sign-in`; sign-out is `POST /admin/api/sign-out`. There is no default administrator or public registration route: provision the first account through the separately authorized `node src/create-admin.ts` operational process, then create additional accounts from the administrator interface.

Passwords are stored as salted scrypt hashes. Sessions use opaque random cookie tokens, stored in PostgreSQL only as SHA-256 hashes. The cookie is `HttpOnly`, `Secure` and `SameSite=Strict`; state-changing admin requests require the `x-csrf-token` returned at sign-in. All admin APIs, including the ordering switch, require an active administrator session and CSRF validation for changes.

After signing in, Mavis can manage categories and menu items and manually pause or resume order acceptance using the **Order acceptance** control. When paused, the control reports that new orders are unavailable and offers **Start accepting orders**; when accepting, it offers **Pause new orders**. The setting is a single manual switch—there are no scheduled or recurring opening hours. The switch updates the existing settings singleton; a missing or unreadable setting is treated as off.

## Ordering behavior

Customers can view the public menu without signing in at `GET /menu`. The menu remains visible while ordering is paused, with a prominent message that new orders are currently unavailable. In that state, add-to-cart controls are omitted and `GET /checkout` shows an unavailable page instead of checkout fields. When ordering resumes, available menu items have their normal cart controls and checkout is available again. Individual unavailable menu items remain visible but do not have add-to-cart controls.

The switch is enforced on the server as well as in the page rendering. Order submission locks and checks the settings row inside its transaction before inserting an order or order lines. Thus a customer who already has an open cart cannot submit a new order after Mavis turns ordering off. If the setting cannot be read, new orders are rejected. Existing orders and their item snapshots are unaffected.

Customers can check an order using `POST /api/orders/status` with `orderNumber` and `telephoneNumber`. Unknown order numbers and telephone mismatches receive the same generic not-found response; lookups are throttled per order.

## Public menu images

Menu items are grouped by category, with uncategorised items shown last. The public page shows names, prices, availability and thumbnails, not descriptions or ingredients. Set `IMAGE_BASE_URL` to the delivery base URL and `IMAGE_BUCKET` to the provisioned private image bucket. Only safe relative thumbnail references are rendered; unsafe references use the image-unavailable fallback. Administrators may upload JPEG, PNG or WebP images; accepted images are re-encoded and thumbnailed by the server.

## Configuration and security

Terraform provides non-secret runtime configuration such as database host, name and region, the database secret ARN, the RDS CA file, and optional image settings. The application role reads the database secret from Secrets Manager and connects to PostgreSQL with verified TLS. Keep infrastructure state, plans and logs restricted; operators must not retrieve or copy credential values. Review the deployment runbook and environment-specific cost, backup, capacity and recovery requirements before deploying.

Data-retention and privacy requirements (including UK GDPR) need to be confirmed separately.
