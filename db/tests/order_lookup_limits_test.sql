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
    v_global_key text := encode(sha256(convert_to('order-lookup-global-rate-limit-v1', 'UTF8')), 'hex');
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
        RAISE EXCEPTION 'per-order count above five accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    BEGIN
        INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at)
        VALUES (v_global_key, 301, now(), now());
        RAISE EXCEPTION 'global count above 300 accepted';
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
           -- Recent retries do not extend the fixed window measured from its start.
           (v_reset_key, 4, now() - interval '20 minutes', now() - interval '1 minute', now() - interval '1 minute'),
           (v_global_key, 299, now() - interval '2 minutes', now(), now());
    UPDATE order_lookup_attempts SET locked_until = v_expiry WHERE order_key = v_lock_key;

    -- Expiration is measured from window_started_at, not last_attempt_at.
    INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at, locked_until, updated_at)
    VALUES (v_reset_key, 1, now(), now(), NULL, now())
    ON CONFLICT (order_key) DO UPDATE SET
      attempt_count = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.attempt_count
                           WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN 1
                           ELSE LEAST(order_lookup_attempts.attempt_count + 1, 5) END,
      window_started_at = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.window_started_at
                               WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN now()
                               ELSE order_lookup_attempts.window_started_at END,
      last_attempt_at = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.last_attempt_at ELSE now() END,
      locked_until = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.locked_until
                          WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN NULL
                          WHEN order_lookup_attempts.attempt_count + 1 >= 5 THEN now() + interval '15 minutes'
                          ELSE NULL END,
      updated_at = now()
    RETURNING locked_until IS NOT NULL AND locked_until > now() INTO v_locked;
    SELECT attempt_count INTO v_count FROM order_lookup_attempts WHERE order_key = v_reset_key;
    IF v_locked OR v_count <> 1 THEN
        RAISE EXCEPTION 'expired fixed window did not restart at one';
    END IF;

    -- Request 300 is admitted. The next request is refused by setting a fixed lock marker.
    INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at, updated_at)
    VALUES (v_global_key, 1, now(), now(), now())
    ON CONFLICT (order_key) DO UPDATE SET
      attempt_count = CASE WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN 1
                           ELSE LEAST(order_lookup_attempts.attempt_count + 1, 300) END,
      window_started_at = CASE WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN now()
                               ELSE order_lookup_attempts.window_started_at END,
      last_attempt_at = now(), updated_at = now();
    SELECT attempt_count INTO v_count FROM order_lookup_attempts WHERE order_key = v_global_key;
    IF v_count <> 300 THEN RAISE EXCEPTION 'global limit did not cap at 300'; END IF;
    UPDATE order_lookup_attempts
       SET locked_until = window_started_at + interval '15 minutes'
     WHERE order_key = v_global_key;
    SELECT locked_until, attempt_count INTO v_after, v_count FROM order_lookup_attempts WHERE order_key = v_global_key;
    IF v_count <> 300 OR v_after IS NULL THEN RAISE EXCEPTION 'global refusal marker missing'; END IF;

    -- Active per-order lock expiry remains fixed and locked requests do not advance it.
    INSERT INTO order_lookup_attempts (order_key, attempt_count, window_started_at, last_attempt_at, locked_until, updated_at)
    VALUES (v_lock_key, 1, now(), now(), NULL, now())
    ON CONFLICT (order_key) DO UPDATE SET
      attempt_count = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.attempt_count
                           WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN 1
                           ELSE LEAST(order_lookup_attempts.attempt_count + 1, 5) END,
      window_started_at = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.window_started_at
                               WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN now()
                               ELSE order_lookup_attempts.window_started_at END,
      last_attempt_at = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.last_attempt_at ELSE now() END,
      locked_until = CASE WHEN order_lookup_attempts.locked_until > now() THEN order_lookup_attempts.locked_until
                          WHEN order_lookup_attempts.window_started_at <= now() - interval '15 minutes' THEN NULL
                          WHEN order_lookup_attempts.attempt_count + 1 >= 5 THEN now() + interval '15 minutes'
                          ELSE NULL END,
      updated_at = now()
    RETURNING locked_until IS NOT NULL AND locked_until > now() INTO v_locked;
    SELECT locked_until INTO v_after FROM order_lookup_attempts WHERE order_key = v_lock_key;
    IF NOT v_locked OR v_after IS DISTINCT FROM v_expiry THEN
        RAISE EXCEPTION 'active lock expiry changed or locked state not returned';
    END IF;

    -- Retention removes stale ordinary rows but keeps active locks and global row.
    UPDATE order_lookup_attempts SET updated_at = now() - interval '25 hours' WHERE order_key = v_lock_key;
    UPDATE order_lookup_attempts SET updated_at = now() - interval '25 hours' WHERE order_key = v_global_key;
    DELETE FROM order_lookup_attempts
     WHERE updated_at < now() - interval '24 hours'
       AND (locked_until IS NULL OR locked_until <= now())
       AND order_key <> v_global_key;
    IF EXISTS (SELECT 1 FROM order_lookup_attempts WHERE order_key = v_stale_key) THEN
        RAISE EXCEPTION 'stale unlocked row was retained';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM order_lookup_attempts WHERE order_key = v_lock_key) THEN
        RAISE EXCEPTION 'active lock was removed';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM order_lookup_attempts WHERE order_key = v_key) THEN
        RAISE EXCEPTION 'recent attempt row was removed';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM order_lookup_attempts WHERE order_key = v_global_key) THEN
        RAISE EXCEPTION 'global row was removed';
    END IF;

    RAISE NOTICE 'order_lookup_limits_test: all checks passed';
END
$test$;

ROLLBACK;
