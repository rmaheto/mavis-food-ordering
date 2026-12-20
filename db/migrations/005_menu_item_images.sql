-- 005_menu_item_images.sql
-- Image and thumbnail references must be absent together or present together.
BEGIN;

ALTER TABLE menu_items
    ADD CONSTRAINT menu_items_image_references_paired CHECK (
        (image_ref IS NULL AND thumbnail_ref IS NULL)
        OR
        (image_ref IS NOT NULL AND thumbnail_ref IS NOT NULL
         AND btrim(image_ref) <> '' AND btrim(thumbnail_ref) <> '')
    );

COMMIT;
