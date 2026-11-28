-- Initial schema: category, food_item, customer_order, order_line, admin_user, settings.
-- Prices are integer GBP pence.

CREATE TABLE category (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE food_item (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description  TEXT,
  ingredients  TEXT,
  price_pence  INTEGER NOT NULL CHECK (price_pence >= 0),
  is_available INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
  deleted_at   TEXT,
  image_ref    TEXT,
  category_id  INTEGER REFERENCES category (id) ON DELETE RESTRICT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_food_item_category ON food_item (category_id);

CREATE TABLE customer_order (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  order_number          TEXT NOT NULL UNIQUE,
  customer_name         TEXT NOT NULL CHECK (length(trim(customer_name)) > 0),
  phone                 TEXT NOT NULL CHECK (length(trim(phone)) > 0),
  email                 TEXT,
  fulfilment_method     TEXT NOT NULL CHECK (fulfilment_method IN ('collection', 'delivery')),
  delivery_address_line TEXT,
  delivery_town_city    TEXT,
  delivery_postcode     TEXT,
  instructions          TEXT,
  status                TEXT NOT NULL DEFAULT 'Pending Acceptance'
    CHECK (status IN ('Pending Acceptance', 'Confirmed', 'Preparing', 'Ready', 'Completed', 'Declined')),
  total_pence           INTEGER NOT NULL DEFAULT 0 CHECK (total_pence >= 0),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (
    fulfilment_method = 'collection'
    OR (
      delivery_address_line IS NOT NULL AND length(trim(delivery_address_line)) > 0
      AND delivery_town_city IS NOT NULL AND length(trim(delivery_town_city)) > 0
      AND delivery_postcode IS NOT NULL AND length(trim(delivery_postcode)) > 0
    )
  )
);

CREATE INDEX idx_customer_order_status ON customer_order (status);
CREATE INDEX idx_customer_order_created ON customer_order (created_at);

CREATE TABLE order_line (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id                  INTEGER NOT NULL REFERENCES customer_order (id) ON DELETE RESTRICT,
  food_item_id              INTEGER NOT NULL REFERENCES food_item (id) ON DELETE RESTRICT,
  item_name_snapshot        TEXT NOT NULL,
  unit_price_pence_snapshot INTEGER NOT NULL CHECK (unit_price_pence_snapshot >= 0),
  quantity                  INTEGER NOT NULL CHECK (quantity > 0)
);

CREATE INDEX idx_order_line_order ON order_line (order_id);
CREATE INDEX idx_order_line_food_item ON order_line (food_item_id);

CREATE TABLE admin_user (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE CHECK (length(trim(username)) > 0),
  password_hash TEXT NOT NULL CHECK (length(password_hash) > 0),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE settings (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  accepting_orders INTEGER NOT NULL DEFAULT 1 CHECK (accepting_orders IN (0, 1)),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO settings (id) VALUES (1);

-- Integrity triggers ---------------------------------------------------------

-- Food items are never hard-deleted; retire with is_available = 0 or deleted_at.
CREATE TRIGGER food_item_no_hard_delete
BEFORE DELETE ON food_item
BEGIN
  SELECT RAISE(ABORT, 'food_item rows cannot be hard-deleted; mark unavailable or set deleted_at');
END;

-- Order-line snapshots are immutable, including reassignment to another order.
CREATE TRIGGER order_line_immutable
BEFORE UPDATE ON order_line
WHEN NEW.id IS NOT OLD.id
  OR NEW.order_id IS NOT OLD.order_id
  OR NEW.food_item_id IS NOT OLD.food_item_id
  OR NEW.item_name_snapshot IS NOT OLD.item_name_snapshot
  OR NEW.unit_price_pence_snapshot IS NOT OLD.unit_price_pence_snapshot
  OR NEW.quantity IS NOT OLD.quantity
BEGIN
  SELECT RAISE(ABORT, 'order_line rows are immutable');
END;

CREATE TRIGGER order_line_no_delete
BEFORE DELETE ON order_line
BEGIN
  SELECT RAISE(ABORT, 'order_line rows cannot be deleted');
END;

CREATE TRIGGER customer_order_no_delete
BEFORE DELETE ON customer_order
BEGIN
  SELECT RAISE(ABORT, 'customer_order rows cannot be deleted');
END;
