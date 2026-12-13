CREATE TABLE gc_evictions (
  build_id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE gc_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pressure INTEGER NOT NULL DEFAULT 0,
  last_run_ms INTEGER NOT NULL DEFAULT 0,
  last_observed_ms INTEGER NOT NULL DEFAULT 0,
  last_planned_ms INTEGER NOT NULL DEFAULT 0,
  last_delete_ms INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO gc_state (id) VALUES (1);
--> statement-breakpoint
CREATE TRIGGER track_nar_deletion AFTER DELETE ON nar_files
BEGIN
  UPDATE gc_state SET last_delete_ms = unixepoch() * 1000 WHERE id = 1;
END;
