BEGIN;

CREATE TABLE order_lookup_attempts (
    order_key_hash  text        PRIMARY KEY,
    failure_count  integer     NOT NULL,
    last_failed_at timestamptz NOT NULL,
    locked_until   timestamptz,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT order_lookup_attempts_key_hash_format CHECK (order_key_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT order_lookup_attempts_count_positive CHECK (failure_count > 0),
    CONSTRAINT order_lookup_attempts_lock_after_failure CHECK (
        locked_until IS NULL OR locked_until >= last_failed_at
    ),
    CONSTRAINT order_lookup_attempts_updated_after_failure CHECK (updated_at >= last_failed_at)
);

CREATE INDEX order_lookup_attempts_updated_idx ON order_lookup_attempts (updated_at);

COMMIT;
