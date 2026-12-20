BEGIN;

DO $$
DECLARE
    rejected boolean;
    stale_count integer;
    active_count integer;
BEGIN
    rejected := false;
    BEGIN
        INSERT INTO order_lookup_attempts (order_key_hash, failure_count, last_failed_at, updated_at)
        VALUES ('not-a-sha256-digest', 1, now(), now());
    EXCEPTION WHEN check_violation THEN
        rejected := true;
    END;
    IF NOT rejected THEN
        RAISE EXCEPTION 'invalid digest was accepted';
    END IF;

    rejected := false;
    BEGIN
        INSERT INTO order_lookup_attempts (order_key_hash, failure_count, last_failed_at, updated_at)
        VALUES (repeat('a', 64), 0, now(), now());
    EXCEPTION WHEN check_violation THEN
        rejected := true;
    END;
    IF NOT rejected THEN
        RAISE EXCEPTION 'non-positive failure count was accepted';
    END IF;

    rejected := false;
    BEGIN
        INSERT INTO order_lookup_attempts (order_key_hash, failure_count, last_failed_at, locked_until, updated_at)
        VALUES (repeat('b', 64), 1, now(), now() - interval '1 second', now());
    EXCEPTION WHEN check_violation THEN
        rejected := true;
    END;
    IF NOT rejected THEN
        RAISE EXCEPTION 'lock before last failure was accepted';
    END IF;

    INSERT INTO order_lookup_attempts (order_key_hash, failure_count, last_failed_at, locked_until, updated_at)
    VALUES
        (repeat('c', 64), 2, now() - interval '26 hours', NULL, now() - interval '25 hours'),
        (repeat('d', 64), 5, now() - interval '26 hours', now() + interval '5 minutes', now() - interval '25 hours');

    DELETE FROM order_lookup_attempts
    WHERE updated_at < now() - interval '24 hours'
      AND (locked_until IS NULL OR locked_until <= now());

    SELECT count(*) INTO stale_count FROM order_lookup_attempts WHERE order_key_hash = repeat('c', 64);
    SELECT count(*) INTO active_count FROM order_lookup_attempts WHERE order_key_hash = repeat('d', 64);
    IF stale_count <> 0 THEN
        RAISE EXCEPTION 'stale unlocked lookup row was not removed';
    END IF;
    IF active_count <> 1 THEN
        RAISE EXCEPTION 'active lock was removed during stale cleanup';
    END IF;
END;
$$;

ROLLBACK;

\echo 'order lookup limit SQL tests passed'
