BEGIN;

CREATE TABLE admin_auth_sessions (
    token_hash  text        PRIMARY KEY,
    admin_id    bigint      NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
    csrf_token  text        NOT NULL,
    expires_at  timestamptz NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT admin_auth_sessions_hash_not_blank CHECK (btrim(token_hash) <> ''),
    CONSTRAINT admin_auth_sessions_csrf_not_blank CHECK (btrim(csrf_token) <> '')
);

CREATE INDEX admin_auth_sessions_expiry_idx ON admin_auth_sessions (expires_at);

CREATE TABLE admin_auth_attempts (
    normalized_email text        PRIMARY KEY,
    failure_count    integer     NOT NULL,
    last_failed_at   timestamptz NOT NULL,
    locked_until     timestamptz,
    updated_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT admin_auth_attempts_email_not_blank CHECK (btrim(normalized_email) <> ''),
    CONSTRAINT admin_auth_attempts_count_positive CHECK (failure_count > 0)
);

CREATE INDEX admin_auth_attempts_updated_idx ON admin_auth_attempts (updated_at);

COMMIT;
