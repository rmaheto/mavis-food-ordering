-- 002_protect_settings_singleton.sql
-- Protects the singleton settings row and provides a fail-closed ordering flag.
-- Target: PostgreSQL. Append-only: migration 001 is not edited; apply after it.
--
-- Contract: if the settings row is missing (or cannot be read), ordering is
-- disabled, never enabled. Consumers read the flag through ordering_status.
--
--   * DELETE and TRUNCATE on settings are refused (SQLSTATE 23001).
--   * UPDATE is not blocked, so ordering_enabled stays manageable.
--   * ordering_status always returns exactly one row; ordering_enabled is
--     false when no settings row exists.
--
-- Triggers guard ordinary statements only; privileged roles (table owner,
-- superuser) can still disable them.

BEGIN;

CREATE FUNCTION settings_refuse_removal() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
    RAISE EXCEPTION 'settings is a protected singleton: % is not allowed', TG_OP
        USING ERRCODE = 'restrict_violation',
              HINT = 'Update ordering_enabled instead of removing the settings row.';
    RETURN NULL;
END
$fn$;

CREATE TRIGGER settings_refuse_delete
    BEFORE DELETE ON settings
    FOR EACH ROW
    EXECUTE FUNCTION settings_refuse_removal();

CREATE TRIGGER settings_refuse_truncate
    BEFORE TRUNCATE ON settings
    FOR EACH STATEMENT
    EXECUTE FUNCTION settings_refuse_removal();

-- Fail-closed read interface: exactly one row; false when no settings row.
CREATE VIEW ordering_status AS
SELECT COALESCE(
           (SELECT s.ordering_enabled FROM settings AS s WHERE s.id),
           false
       ) AS ordering_enabled;

COMMIT;
