-- One operational row; no market/wallet references, prices, user data or history.
-- Keeping admission durable prevents a Redis eviction or RDB rollback reopening a paid allowance.
CREATE TABLE moonshots_model_admission (
    lane_id smallint PRIMARY KEY CHECK (lane_id = 1),
    budget_day date NOT NULL,
    request_refs text[] NOT NULL,
    pass_started_at timestamptz NOT NULL,
    pass_calls integer NOT NULL
);
