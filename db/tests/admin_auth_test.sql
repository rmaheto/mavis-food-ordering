-- Run after migrations 001 through 003 on a scratch PostgreSQL database.
BEGIN;
DO $test$
DECLARE
  admin_id bigint;
  session_id bigint;
BEGIN
  INSERT INTO admin_users (email, password_hash)
  VALUES ('auth-test@example.invalid', 'scrypt-test-hash') RETURNING id INTO admin_id;

  INSERT INTO admin_sessions (admin_user_id, token_hash, csrf_hash, expires_at)
  VALUES (admin_id, repeat('a', 64), repeat('b', 64), now() + interval '1 hour')
  RETURNING id INTO session_id;
  IF NOT EXISTS (SELECT 1 FROM admin_sessions WHERE id = session_id AND expires_at > now()) THEN
    RAISE EXCEPTION 'session row did not persist';
  END IF;

  BEGIN
    INSERT INTO admin_sessions (admin_user_id, token_hash, csrf_hash, expires_at)
    VALUES (admin_id, repeat('z', 64), repeat('c', 64), now() + interval '1 hour');
    RAISE EXCEPTION 'non-hex token hash was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO admin_sessions (admin_user_id, token_hash, csrf_hash, expires_at)
    VALUES (999999999, repeat('d', 64), repeat('e', 64), now() + interval '1 hour');
    RAISE EXCEPTION 'session for missing admin was accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  INSERT INTO admin_auth_attempts (attempt_key, failures) VALUES ('email:auth-test@example.invalid', 4);
  INSERT INTO admin_auth_attempts (attempt_key, failures, locked_until)
  VALUES ('peer:127.0.0.1', 5, now() + interval '15 minutes');
  IF NOT EXISTS (SELECT 1 FROM admin_auth_attempts WHERE attempt_key = 'peer:127.0.0.1' AND locked_until > now()) THEN
    RAISE EXCEPTION 'lockout timestamp did not persist';
  END IF;

  BEGIN
    INSERT INTO admin_auth_attempts (attempt_key, failures) VALUES ('bad', -1);
    RAISE EXCEPTION 'negative failure count was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  RAISE NOTICE 'admin_auth_test: all checks passed';
END
$test$;
ROLLBACK;
