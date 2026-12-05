-- Persistent opaque session state and atomic sign-in throttling.
BEGIN;

CREATE TABLE admin_sessions (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    admin_user_id  bigint      NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
    token_hash     char(64)     NOT NULL UNIQUE,
    csrf_hash      char(64)     NOT NULL,
    expires_at     timestamptz NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT admin_sessions_token_hash_hex CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT admin_sessions_csrf_hash_hex CHECK (csrf_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX admin_sessions_expiry_idx ON admin_sessions (expires_at);
CREATE INDEX admin_sessions_user_idx ON admin_sessions (admin_user_id);

CREATE TABLE admin_auth_attempts (
    attempt_key  text        PRIMARY KEY,
    failures     integer     NOT NULL DEFAULT 0,
    locked_until timestamptz,
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT admin_auth_attempts_key_not_blank CHECK (btrim(attempt_key) <> ''),
    CONSTRAINT admin_auth_attempts_failures_nonnegative CHECK (failures >= 0)
);

COMMIT;
