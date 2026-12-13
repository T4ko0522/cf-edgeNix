CREATE TABLE access_cells (
  hour_bucket integer NOT NULL,
  row_idx integer NOT NULL CHECK (row_idx >= 0 AND row_idx < 4),
  col_idx integer NOT NULL CHECK (col_idx >= 0 AND col_idx < 2048),
  weighted_hits real NOT NULL CHECK (weighted_hits >= 0),
  last_seen integer NOT NULL,
  PRIMARY KEY (hour_bucket, row_idx, col_idx)
);
