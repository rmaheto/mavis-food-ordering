-- 001_core_data_model.sql
-- Core data model: categories, menu items, orders, order lines, settings, admin users.
-- Target: PostgreSQL. Plain SQL migration; no application runtime is included.
--
-- Conventions:
--   * All money is stored as integer pence (never decimal pounds).
--   * Order lines hold snapshots (item name, unit price, quantity) taken at
--     submission, so later menu edits never change existing orders.
--   * Menu items referenced by order lines cannot be hard-deleted (ON DELETE
--     RESTRICT); availability is a separate flag.
--   * Out of scope: payment fields, customer accounts, delivery pricing.

BEGIN;

-- Flat categories (no hierarchy).
CREATE TABLE categories (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name        text        NOT NULL,
    sort_order  integer     NOT NULL DEFAULT 0,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT categories_name_not_blank CHECK (btrim(name) <> '')
);

CREATE UNIQUE INDEX categories_name_unique ON categories (lower(name));
CREATE INDEX categories_sort_order_idx ON categories (sort_order, id);

-- Menu items. category_id is nullable: an item may be uncategorised. If a
-- category is deleted, its items become uncategorised.
CREATE TABLE menu_items (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    category_id    bigint      REFERENCES categories (id) ON DELETE SET NULL,
    name           text        NOT NULL,
    description    text,
    ingredients    text,
    price_pence    integer     NOT NULL,
    is_available   boolean     NOT NULL DEFAULT true,
    image_ref      text,
    thumbnail_ref  text,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT menu_items_name_not_blank CHECK (btrim(name) <> ''),
    CONSTRAINT menu_items_price_non_negative CHECK (price_pence >= 0)
);

CREATE INDEX menu_items_category_idx ON menu_items (category_id);
CREATE INDEX menu_items_available_idx ON menu_items (is_available);

-- Orders.
CREATE TABLE orders (
    id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_number          text        NOT NULL,
    status                text        NOT NULL DEFAULT 'Pending Acceptance',
    customer_name         text        NOT NULL,
    customer_phone        text        NOT NULL,
    customer_email        text,
    fulfilment_method     text        NOT NULL,
    delivery_address_line text,
    delivery_town_city    text,
    delivery_postcode     text,
    instructions          text,
    total_pence           integer     NOT NULL,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT orders_order_number_unique UNIQUE (order_number),
    CONSTRAINT orders_order_number_not_blank CHECK (btrim(order_number) <> ''),
    CONSTRAINT orders_status_valid CHECK (
        status IN ('Pending Acceptance', 'Confirmed', 'Preparing', 'Ready', 'Completed', 'Declined')
    ),
    CONSTRAINT orders_customer_name_not_blank CHECK (btrim(customer_name) <> ''),
    CONSTRAINT orders_customer_phone_not_blank CHECK (btrim(customer_phone) <> ''),
    CONSTRAINT orders_customer_email_not_blank CHECK (customer_email IS NULL OR btrim(customer_email) <> ''),
    CONSTRAINT orders_fulfilment_method_valid CHECK (fulfilment_method IN ('collection', 'delivery')),
    CONSTRAINT orders_total_non_negative CHECK (total_pence >= 0),
    -- Delivery requires address line, town/city and postcode; collection must have none.
    CONSTRAINT orders_delivery_address_conditional CHECK (
        (fulfilment_method = 'delivery'
            AND delivery_address_line IS NOT NULL AND btrim(delivery_address_line) <> ''
            AND delivery_town_city    IS NOT NULL AND btrim(delivery_town_city) <> ''
            AND delivery_postcode     IS NOT NULL AND btrim(delivery_postcode) <> '')
        OR
        (fulfilment_method = 'collection'
            AND delivery_address_line IS NULL
            AND delivery_town_city    IS NULL
            AND delivery_postcode     IS NULL)
    )
);

CREATE INDEX orders_status_created_idx ON orders (status, created_at);
CREATE INDEX orders_created_at_idx ON orders (created_at);

-- Order lines: item name and unit price are stored snapshots, deliberately
-- independent of the current values in menu_items.
CREATE TABLE order_lines (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id         bigint      NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    menu_item_id     bigint      NOT NULL REFERENCES menu_items (id) ON DELETE RESTRICT,
    item_name        text        NOT NULL,
    unit_price_pence integer     NOT NULL,
    quantity         integer     NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT order_lines_item_name_not_blank CHECK (btrim(item_name) <> ''),
    CONSTRAINT order_lines_unit_price_non_negative CHECK (unit_price_pence >= 0),
    CONSTRAINT order_lines_quantity_positive CHECK (quantity > 0)
);

CREATE INDEX order_lines_order_idx ON order_lines (order_id);
CREATE INDEX order_lines_menu_item_idx ON order_lines (menu_item_id);

-- Settings: singleton row holding the ordering on/off flag.
CREATE TABLE settings (
    id               boolean     PRIMARY KEY DEFAULT true,
    ordering_enabled boolean     NOT NULL DEFAULT true,
    updated_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT settings_singleton CHECK (id)
);

INSERT INTO settings (id, ordering_enabled) VALUES (true, true);

-- Admin users. The password hash is produced by the application; no plain
-- text passwords are stored.
CREATE TABLE admin_users (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email         text        NOT NULL,
    password_hash text        NOT NULL,
    is_active     boolean     NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT admin_users_email_not_blank CHECK (btrim(email) <> ''),
    CONSTRAINT admin_users_password_hash_not_blank CHECK (btrim(password_hash) <> '')
);

CREATE UNIQUE INDEX admin_users_email_unique ON admin_users (lower(email));

COMMIT;
