-- admin_auth_test.sql
-- Run after migrations 001, 002 and 003 on a scratch PostgreSQL database.
-- All test data is rolled back.
BEGIN;

DO $test$
DECLARE
    v_admin bigint;
BEGIN
    INSERT INTO admin_users (email, password_hash)
    VALUES ('auth-test@example.com', 'scrypt$salt$hash') RETURNING id INTO v_admin;

    INSERT INTO admin_auth_attempts (normalized_email, failure_count, last_failed_at, updated_at)
    VALUES ('auth-test@example.com', 4, now(), now());
    UPDATE admin_auth_attempts
       SET failure_count = failure_count + 1, locked_until = now() + interval '15 minutes', updated_at = now()
     WHERE normalized_email = 'auth-test@example.com';
    IF NOT EXISTS (
        SELECT 1 FROM admin_auth_attempts
         WHERE normalized_email = 'auth-test@example.com' AND failure_count = 5 AND locked_until > now()
    ) THEN
        RAISE EXCEPTION 'attempt lock row was not stored';
    END IF;

    INSERT INTO admin_auth_attempts (normalized_email, failure_count, last_failed_at, updated_at)
    VALUES ('stale-auth-test@example.com', 1, now() - interval '25 hours', now() - interval '25 hours');
    DELETE FROM admin_auth_attempts
     WHERE updated_at < now() - interval '24 hours' AND (locked_until IS NULL OR locked_until <= now());
    IF EXISTS (SELECT 1 FROM admin_auth_attempts WHERE normalized_email = 'stale-auth-test@example.com') THEN
        RAISE EXCEPTION 'stale unlocked attempt was not removable';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM admin_auth_attempts WHERE normalized_email = 'auth-test@example.com') THEN
        RAISE EXCEPTION 'active lock was removed by retention';
    END IF;

    INSERT INTO admin_auth_sessions (token_hash, admin_id, csrf_token, expires_at)
    VALUES ('stored-token-hash', v_admin, 'csrf-secret', now() - interval '1 second');
    DELETE FROM admin_auth_sessions WHERE expires_at <= now();
    IF EXISTS (SELECT 1 FROM admin_auth_sessions WHERE token_hash = 'stored-token-hash') THEN
        RAISE EXCEPTION 'expired session was not removable';
    END IF;

    BEGIN
        INSERT INTO admin_auth_attempts (normalized_email, failure_count, last_failed_at)
        VALUES ('', 1, now());
        RAISE EXCEPTION 'blank normalized email accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;

    RAISE NOTICE 'admin_auth_test: all checks passed';
END
$test$;

ROLLBACK;
