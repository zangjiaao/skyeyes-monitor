-- The old provider's rate is not valid for a new account. Start conservatively.
INSERT OR REPLACE INTO settings (key, value) VALUES ('x_qps', '0.1');

-- Only a contiguous, successfully drained window may shorten another search.
CREATE TABLE x_term_coverage (
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  term TEXT NOT NULL,
  rules TEXT NOT NULL,
  since_ms INTEGER NOT NULL,
  until_ms INTEGER NOT NULL,
  PRIMARY KEY (target_id, term)
);

ALTER TABLE batches ADD COLUMN estimated_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE batches ADD COLUMN incomplete_queries INTEGER NOT NULL DEFAULT 0;

-- Secondary keyword attribution only. The primary record still controls delivery.
CREATE TABLE x_additional_matches (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL,
  term TEXT NOT NULL,
  PRIMARY KEY (record_id, target_id, term)
);
