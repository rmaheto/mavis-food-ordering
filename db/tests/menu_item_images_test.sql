-- menu_item_images_test.sql
-- Run after every migration on a scratch PostgreSQL database. All data is rolled back.
BEGIN;

DO $test$
DECLARE
    v_item bigint;
BEGIN
    INSERT INTO menu_items (name, price_pence, image_ref, thumbnail_ref)
    VALUES ('No image', 100, NULL, NULL) RETURNING id INTO v_item;
    DELETE FROM menu_items WHERE id = v_item;

    INSERT INTO menu_items (name, price_pence, image_ref, thumbnail_ref)
    VALUES ('Paired image', 100, 'menu/original.jpg', 'menu/thumb.jpg') RETURNING id INTO v_item;
    DELETE FROM menu_items WHERE id = v_item;

    BEGIN
        INSERT INTO menu_items (name, price_pence, image_ref, thumbnail_ref)
        VALUES ('Missing thumbnail', 100, 'menu/original.jpg', NULL);
        RAISE EXCEPTION 'one-sided image reference was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO menu_items (name, price_pence, image_ref, thumbnail_ref)
        VALUES ('Missing original', 100, NULL, 'menu/thumb.jpg');
        RAISE EXCEPTION 'one-sided thumbnail reference was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO menu_items (name, price_pence, image_ref, thumbnail_ref)
        VALUES ('Blank reference', 100, '', 'menu/thumb.jpg');
        RAISE EXCEPTION 'blank image reference was accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    RAISE NOTICE 'menu_item_images_test: all checks passed';
END
$test$;

ROLLBACK;
