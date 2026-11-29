-- core_data_model_test.sql
-- Standalone tests for db/migrations/001_core_data_model.sql and
-- db/migrations/002_protect_settings_singleton.sql.
-- Run after both migrations (in order), against a scratch database:
--   psql -v ON_ERROR_STOP=1 -f db/tests/core_data_model_test.sql "$DATABASE_URL"
-- Everything runs in one transaction that is rolled back. The first failed
-- check raises an exception. The role must own the settings table, because the
-- absent-row test temporarily disables a trigger.

BEGIN;

DO $test$
DECLARE
    v_cat_id   bigint;
    v_menu_id  bigint;
    v_order_id bigint;
    v_line_id  bigint;
    v_status   text;
    v_name     text;
    v_price    integer;
    v_qty      integer;
    v_total    integer;
    v_count    integer;
BEGIN
    -- Settings singleton with ordering flag.
    SELECT count(*) INTO v_count FROM settings;
    IF v_count <> 1 THEN
        RAISE EXCEPTION 'expected exactly one settings row, found %', v_count;
    END IF;

    BEGIN
        INSERT INTO settings (id, ordering_enabled) VALUES (false, true);
        RAISE EXCEPTION 'second settings row was accepted';
    EXCEPTION WHEN check_violation OR unique_violation THEN NULL;
    END;

    UPDATE settings SET ordering_enabled = false;
    IF (SELECT ordering_enabled FROM settings) IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'ordering_enabled could not be switched off';
    END IF;

    -- Categories and menu items.
    INSERT INTO categories (name, sort_order) VALUES ('Main dishes', 1) RETURNING id INTO v_cat_id;

    BEGIN
        INSERT INTO categories (name) VALUES ('main DISHES');
        RAISE EXCEPTION 'duplicate category name was accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;

    INSERT INTO menu_items (category_id, name, description, ingredients, price_pence, image_ref, thumbnail_ref)
    VALUES (v_cat_id, 'Jollof rice', 'Spiced rice', 'rice, tomato', 850, 'img/jollof.jpg', 'img/jollof_t.jpg')
    RETURNING id INTO v_menu_id;

    IF (SELECT is_available FROM menu_items WHERE id = v_menu_id) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'menu item should default to available';
    END IF;

    BEGIN
        INSERT INTO menu_items (name, price_pence) VALUES ('Bad price', -1);
        RAISE EXCEPTION 'negative menu price was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    -- Orders: defaults and valid collection order without address.
    INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method, instructions, total_pence)
    VALUES ('ORD-TEST-1', 'Ada', '07000000000', 'collection', 'No onions, please', 1700)
    RETURNING id, status INTO v_order_id, v_status;

    IF v_status <> 'Pending Acceptance' THEN
        RAISE EXCEPTION 'default status was %, expected Pending Acceptance', v_status;
    END IF;

    IF (SELECT customer_email FROM orders WHERE id = v_order_id) IS NOT NULL THEN
        RAISE EXCEPTION 'email should be optional and default to NULL';
    END IF;

    IF (SELECT created_at IS NULL OR updated_at IS NULL FROM orders WHERE id = v_order_id) THEN
        RAISE EXCEPTION 'order timestamps were not defaulted';
    END IF;

    -- All six statuses are accepted.
    UPDATE orders SET status = 'Confirmed' WHERE id = v_order_id;
    UPDATE orders SET status = 'Preparing' WHERE id = v_order_id;
    UPDATE orders SET status = 'Ready' WHERE id = v_order_id;
    UPDATE orders SET status = 'Completed' WHERE id = v_order_id;
    UPDATE orders SET status = 'Declined' WHERE id = v_order_id;
    UPDATE orders SET status = 'Pending Acceptance' WHERE id = v_order_id;

    -- Invalid status.
    BEGIN
        UPDATE orders SET status = 'Shipped' WHERE id = v_order_id;
        RAISE EXCEPTION 'invalid status was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    -- Unique order number.
    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method, total_pence)
        VALUES ('ORD-TEST-1', 'Bob', '07000000001', 'collection', 0);
        RAISE EXCEPTION 'duplicate order number was accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;

    -- Invalid fulfilment method.
    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method, total_pence)
        VALUES ('ORD-TEST-2', 'Bob', '07000000001', 'drone', 0);
        RAISE EXCEPTION 'invalid fulfilment method was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    -- Negative total.
    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method, total_pence)
        VALUES ('ORD-TEST-3', 'Bob', '07000000001', 'collection', -5);
        RAISE EXCEPTION 'negative total was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    -- Missing required name / phone.
    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method, total_pence)
        VALUES ('ORD-TEST-4', NULL, '07000000001', 'collection', 0);
        RAISE EXCEPTION 'NULL customer name was accepted';
    EXCEPTION WHEN not_null_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method, total_pence)
        VALUES ('ORD-TEST-5', 'Bob', ' ', 'collection', 0);
        RAISE EXCEPTION 'blank phone was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    -- Delivery with full address is accepted.
    INSERT INTO orders (order_number, customer_name, customer_phone, customer_email, fulfilment_method,
                        delivery_address_line, delivery_town_city, delivery_postcode, total_pence)
    VALUES ('ORD-TEST-6', 'Cy', '07000000002', 'cy@example.com', 'delivery',
            '1 High Street', 'London', 'N1 1AA', 900);

    -- Delivery requires each address component.
    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method, total_pence)
        VALUES ('ORD-TEST-7', 'Di', '07000000003', 'delivery', 0);
        RAISE EXCEPTION 'delivery without address was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method,
                            delivery_address_line, delivery_town_city, total_pence)
        VALUES ('ORD-TEST-8', 'Di', '07000000003', 'delivery', '1 High Street', 'London', 0);
        RAISE EXCEPTION 'delivery without postcode was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method,
                            delivery_address_line, delivery_postcode, total_pence)
        VALUES ('ORD-TEST-9', 'Di', '07000000003', 'delivery', '1 High Street', 'N1 1AA', 0);
        RAISE EXCEPTION 'delivery without town/city was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method,
                            delivery_town_city, delivery_postcode, total_pence)
        VALUES ('ORD-TEST-10', 'Di', '07000000003', 'delivery', 'London', 'N1 1AA', 0);
        RAISE EXCEPTION 'delivery without address line was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    -- Collection rejects address values.
    BEGIN
        INSERT INTO orders (order_number, customer_name, customer_phone, fulfilment_method,
                            delivery_postcode, total_pence)
        VALUES ('ORD-TEST-11', 'Di', '07000000003', 'collection', 'N1 1AA', 0);
        RAISE EXCEPTION 'collection with address value was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    -- Order lines: snapshot values and constraints.
    INSERT INTO order_lines (order_id, menu_item_id, item_name, unit_price_pence, quantity)
    VALUES (v_order_id, v_menu_id, 'Jollof rice', 850, 2)
    RETURNING id INTO v_line_id;

    BEGIN
        INSERT INTO order_lines (order_id, menu_item_id, item_name, unit_price_pence, quantity)
        VALUES (v_order_id, v_menu_id, 'Jollof rice', 850, 0);
        RAISE EXCEPTION 'zero quantity was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO order_lines (order_id, menu_item_id, item_name, unit_price_pence, quantity)
        VALUES (v_order_id, v_menu_id, 'Jollof rice', -1, 1);
        RAISE EXCEPTION 'negative unit price was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO order_lines (order_id, menu_item_id, item_name, unit_price_pence, quantity)
        VALUES (v_order_id, 999999999, 'Ghost', 100, 1);
        RAISE EXCEPTION 'line for nonexistent menu item was accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;

    -- Edit the menu item and make it unavailable: existing snapshot is unchanged.
    UPDATE menu_items
       SET name = 'Jollof rice (large)', price_pence = 1200, is_available = false, updated_at = now()
     WHERE id = v_menu_id;

    SELECT item_name, unit_price_pence, quantity INTO v_name, v_price, v_qty
      FROM order_lines WHERE id = v_line_id;
    IF v_name <> 'Jollof rice' OR v_price <> 850 OR v_qty <> 2 THEN
        RAISE EXCEPTION 'line snapshot changed after menu edit: %, %, %', v_name, v_price, v_qty;
    END IF;

    SELECT total_pence INTO v_total FROM orders WHERE id = v_order_id;
    IF v_total <> 1700 THEN
        RAISE EXCEPTION 'order total changed after menu edit: %', v_total;
    END IF;

    -- Referenced menu items cannot be hard-deleted.
    BEGIN
        DELETE FROM menu_items WHERE id = v_menu_id;
        RAISE EXCEPTION 'referenced menu item was hard-deleted';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;

    IF NOT EXISTS (SELECT 1 FROM menu_items WHERE id = v_menu_id) THEN
        RAISE EXCEPTION 'referenced menu item is missing';
    END IF;

    -- Unreferenced menu items can still be deleted.
    INSERT INTO menu_items (name, price_pence) VALUES ('Unused', 100) RETURNING id INTO v_menu_id;
    DELETE FROM menu_items WHERE id = v_menu_id;

    -- Deleting a category leaves its items uncategorised.
    INSERT INTO menu_items (category_id, name, price_pence) VALUES (v_cat_id, 'Chips', 300) RETURNING id INTO v_menu_id;
    DELETE FROM categories WHERE id = v_cat_id;
    IF (SELECT category_id FROM menu_items WHERE id = v_menu_id) IS NOT NULL THEN
        RAISE EXCEPTION 'category delete did not leave item uncategorised';
    END IF;

    -- Admin users.
    INSERT INTO admin_users (email, password_hash) VALUES ('mavis@example.com', 'hash-placeholder');
    IF (SELECT is_active FROM admin_users WHERE email = 'mavis@example.com') IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'admin user should default to active';
    END IF;

    BEGIN
        INSERT INTO admin_users (email, password_hash) VALUES ('MAVIS@example.com', 'other-hash');
        RAISE EXCEPTION 'duplicate admin email was accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO admin_users (email, password_hash) VALUES ('nohash@example.com', NULL);
        RAISE EXCEPTION 'NULL password hash was accepted';
    EXCEPTION WHEN not_null_violation THEN NULL;
    END;

    RAISE NOTICE 'core_data_model_test: all checks passed';
END
$test$;

-- Settings singleton protection and fail-closed ordering flag
-- (db/migrations/002_protect_settings_singleton.sql).
DO $test$
DECLARE
    v_count    integer;
    v_original boolean;
BEGIN
    SELECT ordering_enabled INTO v_original FROM settings;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'seeded settings row is missing';
    END IF;

    -- DELETE is refused and the row survives.
    BEGIN
        DELETE FROM settings;
        RAISE EXCEPTION 'DELETE on settings was accepted';
    EXCEPTION WHEN restrict_violation THEN NULL;
    END;

    BEGIN
        DELETE FROM settings WHERE id;
        RAISE EXCEPTION 'DELETE with predicate on settings was accepted';
    EXCEPTION WHEN restrict_violation THEN NULL;
    END;

    -- TRUNCATE is refused and the row survives.
    BEGIN
        TRUNCATE TABLE settings;
        RAISE EXCEPTION 'TRUNCATE on settings was accepted';
    EXCEPTION WHEN restrict_violation THEN NULL;
    END;

    SELECT count(*) INTO v_count FROM settings;
    IF v_count <> 1 THEN
        RAISE EXCEPTION 'settings row count changed after refused removal: %', v_count;
    END IF;

    -- A legitimate UPDATE of ordering_enabled still succeeds, and the
    -- fail-closed view reflects it.
    UPDATE settings SET ordering_enabled = true, updated_at = now();
    IF (SELECT ordering_enabled FROM settings) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'ordering_enabled could not be switched on';
    END IF;
    IF (SELECT ordering_enabled FROM ordering_status) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'ordering_status did not report enabled for enabled settings';
    END IF;

    UPDATE settings SET ordering_enabled = false, updated_at = now();
    IF (SELECT ordering_enabled FROM settings) IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'ordering_enabled could not be switched off by UPDATE';
    END IF;
    IF (SELECT ordering_enabled FROM ordering_status) IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'ordering_status did not report disabled for disabled settings';
    END IF;

    -- Absent row: temporarily disable the delete guard, remove the row, and
    -- check that the interface fails closed.
    ALTER TABLE settings DISABLE TRIGGER settings_refuse_delete;
    DELETE FROM settings;

    SELECT count(*) INTO v_count FROM settings;
    IF v_count <> 0 THEN
        RAISE EXCEPTION 'settings row was not removed for the absent-row test';
    END IF;

    SELECT count(*) INTO v_count FROM ordering_status;
    IF v_count <> 1 THEN
        RAISE EXCEPTION 'ordering_status must return exactly one row, found %', v_count;
    END IF;
    IF (SELECT ordering_enabled FROM ordering_status) IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'ordering_status did not fail closed when settings row is absent';
    END IF;

    -- Restore the row and the guard.
    INSERT INTO settings (id, ordering_enabled) VALUES (true, v_original);
    ALTER TABLE settings ENABLE TRIGGER settings_refuse_delete;

    IF (SELECT ordering_enabled FROM ordering_status) IS DISTINCT FROM v_original THEN
        RAISE EXCEPTION 'ordering_status does not match the restored settings row';
    END IF;

    BEGIN
        DELETE FROM settings;
        RAISE EXCEPTION 'DELETE on settings was accepted after guard was restored';
    EXCEPTION WHEN restrict_violation THEN NULL;
    END;

    RAISE NOTICE 'core_data_model_test: settings protection checks passed';
END
$test$;

ROLLBACK;
