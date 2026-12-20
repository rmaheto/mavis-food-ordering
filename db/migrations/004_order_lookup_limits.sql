-- 004_order_lookup_limits.sql
-- Per-order public status lookup throttling. Values identifying orders or
-- customers are never stored here; order_key is a SHA-256 hexadecimal digest.
BEGIN;

CREATE TABLE order_lookup_attempts (
    order_key         text        PRIMARY KEY,
    attempt_count     smallint    NOT NULL,
    window_started_at timestamptz NOT NULL,
    last_attempt_at   timestamptz NOT NULL,
    locked_until      timestamptz,
    updated_at        timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT order_lookup_attempts_key_sha256 CHECK (order_key ~ '^[0-9a-f]{64}$'),
    CONSTRAINT order_lookup_attempts_count_range CHECK (attempt_count BETWEEN 1 AND 5),
    CONSTRAINT order_lookup_attempts_window_order CHECK (window_started_at <= last_attempt_at),
    CONSTRAINT order_lookup_attempts_lock_at_limit CHECK (locked_until IS NULL OR attempt_count = 5)
);

CREATE INDEX order_lookup_attempts_updated_idx ON order_lookup_attempts (updated_at);
CREATE INDEX order_lookup_attempts_locked_until_idx ON order_lookup_attempts (locked_until)
    WHERE locked_until IS NOT NULL;

COMMIT;
