-- order_lookup_limits_test.sql
-- Run after migrations 001 through 004 against scratch PostgreSQL.
-- This test is transactional and leaves no rows behind.
BEGIN;

DO $test$
DECLARE
    v_key text := repeat('a', 64);
    v_stale_key text := repeat('b', 64);
    v_lock_key text := repeat('c', 64);
    v_reset_key text := repeat('f', 64);
    v_expiry timestamptz := now() + interval '10 minutes';
    v_after timestamptz;
    v_locked boolean;
    v_count smallint;
BEGIN
    BEGIN
        INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at)
        VALUES ('not-a-sha256-digest', 1, now(), now());
        RAISE EXCEPTION 'invalid digest accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at)
        VALUES (repeat('d', 64), 6, now(), now());
        RAISE EXCEPTION 'attempt count above five accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at, locked_until)
        VALUES (repeat('e', 64), 4, now(), now(), now() + interval '1 minute');
        RAISE EXCEPTION 'lock below five attempts accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at, updated_at)
    VALUES (v_key, 2, now() - interval '2 minutes', now(), now()),
           (v_stale_key, 1, now() - interval '25 hours', now() - interval '25 hours', now() - interval '25 hours'),
           (v_lock_key, 5, now() - interval '5 minutes', now(), now()),
           (v_reset_key, 4, now() - interval '20 minutes', now() - interval '16 minutes', now() - interval '16 minutes');
    UPDATE order_lookup_attempts SET locked_until = v_expiry WHERE order_key = v_lock_key;

    -- The stale attempt window restarts at one rather than incrementing.
    INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at, locked_until, updated_at)
    VALUES (v_reset_key, 1, now(), now(), NULL, now())
    ON CONFLICT (order_key) DO UPDATE SET
      attempt_count = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.attempt_count
                           WHEN order_lookup_attempts.last_attempt_at <= now() - interval '15 minutes' THEN 1
                           ELSE LEAST(order_lookup_attempts.attempt_count + 1, 5) END,
      window_started_at = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.window_started_at
                               WHEN order_lookup_attempts.last_attempt_at <= now() - interval '15 minutes' THEN now()
                               ELSE order_lookup_attempts.window_started_at END,
      last_attempt_at = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.last_attempt_at ELSE now() END,
      locked_until = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.locked_until
                          WHEN order_lookup_attempts.last_attempt_at <= now() - interval '15 minutes' THEN NULL
                          WHEN order_lookup_attempts.attempt_count + 1 >= 5 THEN now() + interval '15 minutes'
                          ELSE NULL END,
      updated_at = now()
    RETURNING locked_until IS NOT NULL AND locked_until > now() INTO v_locked;
    SELECT attempt_count INTO v_count FROM order_lookup_attempts WHERE order_key = v_reset_key;
    IF v_locked OR v_count <> 1 THEN
        RAISE EXCEPTION 'expired attempt window did not restart at one';
    END IF;

    -- An active lock's expiry remains fixed; locked requests do not advance it.
    INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at, locked_until, updated_at)
    VALUES (v_lock_key, 1, now(), now(), NULL, now())
    ON CONFLICT (order_key) DO UPDATE SET
      attempt_count = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.attempt_count
                           WHEN order_lookup_attempts.last_attempt_at <= now() - interval '15 minutes' THEN 1
                           ELSE LEAST(order_lookup_attempts.attempt_count + 1, 5) END,
      window_started_at = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.window_started_at
                               WHEN order_lookup_attempts.last_attempt_at <= now() - interval '15 minutes' THEN now()
                               ELSE order_lookup_attempts.window_started_at END,
      last_attempt_at = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.last_attempt_at ELSE now() END,
      locked_until = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.locked_until
                          WHEN order_lookup_attempts.last_attempt_at <= now() - interval '15 minutes' THEN NULL
                          WHEN order_lookup_attempts.attempt_count + 1 >= 5 THEN now() + interval '15 minutes'
                          ELSE NULL END,
      updated_at = now()
    RETURNING locked_until IS NOT NULL AND locked_until > now() INTO v_locked;
    SELECT locked_until INTO v_after FROM order_lookup_attempts WHERE order_key = v_lock_key;
    IF NOT v_locked OR v_after IS DISTINCT FROM v_expiry THEN
        RAISE EXCEPTION 'active lock expiry changed or locked state not returned';
    END IF;

    -- Exercise retention for a stale row that still has an active lock.
    UPDATE order_lookup_attempts SET updated_at = now() - interval '25 hours' WHERE order_key = v_lock_key;
    DELETE FROM order_lookup_attempts
     WHERE updated_at < now() - interval '24 hours'
       AND (locked_until IS NULL OR locked_until <= now());
    IF EXISTS (SELECT 1 FROM order_lookup_attempts WHERE order_key = v_stale_key) THEN
        RAISE EXCEPTION 'stale unlocked row was retained';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM order_lookup_attempts WHERE order_key = v_lock_key) THEN
        RAISE EXCEPTION 'active lock was removed';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM order_lookup_attempts WHERE order_key = v_key) THEN
        RAISE EXCEPTION 'recent attempt row was removed';
    END IF;

    RAISE NOTICE 'order_lookup_limits_test: all checks passed';
END
$test$;

ROLLBACK;
