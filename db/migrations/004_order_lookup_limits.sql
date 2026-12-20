-- 004_order_lookup_limits.sql
-- Public status lookup throttling stores only SHA-256 keys, never identifiers.
BEGIN;

CREATE TABLE order_lookup_attempts (
    order_key         text        PRIMARY KEY,
    attempt_count     smallint    NOT NULL,
    window_started_at timestamptz NOT NULL,
    last_attempt_at   timestamptz NOT NULL,
    locked_until      timestamptz,
    updated_at        timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT order_lookup_attempts_key_sha256 CHECK (order_key ~ '^[0-9a-f]{64}$'),
    CONSTRAINT order_lookup_attempts_count_range CHECK (
        attempt_count BETWEEN 1 AND CASE
            WHEN order_key = encode(sha256(convert_to('order-lookup-global-rate-limit-v1', 'UTF8')), 'hex') THEN 300
            ELSE 5
        END
    ),
    CONSTRAINT order_lookup_attempts_window_order CHECK (window_started_at <= last_attempt_at),
    CONSTRAINT order_lookup_attempts_lock_at_limit CHECK (
        CASE
            WHEN order_key = encode(sha256(convert_to('order-lookup-global-rate-limit-v1', 'UTF8')), 'hex')
              THEN locked_until IS NULL OR (attempt_count = 300 AND locked_until = window_started_at + interval '15 minutes')
            ELSE locked_until IS NULL OR attempt_count = 5
        END
    )
);

CREATE INDEX order_lookup_attempts_updated_idx ON order_lookup_attempts (updated_at);
CREATE INDEX order_lookup_attempts_locked_until_idx ON order_lookup_attempts (locked_until)
    WHERE locked_until IS NOT NULL;

COMMIT;
