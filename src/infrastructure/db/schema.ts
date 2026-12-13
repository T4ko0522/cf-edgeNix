import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const builds = sqliteTable(
  "builds",
  {
    id: text("id").primaryKey(),
    host: text("host").notNull(),
    system: text("system").notNull(),
    gitRev: text("git_rev").notNull(),
    flakeLockHash: text("flake_lock_hash").notNull(),
    toplevelStorePath: text("toplevel_store_path").notNull(),
    status: text("status", { enum: ["staging", "published", "failed", "pruned"] })
      .notNull()
      .default("staging"),
    retentionClass: text("retention_class"),
    restorable: integer("restorable").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    publishedAt: integer("published_at"),
  },
  (t) => [index("idx_builds_host_published").on(t.host, t.publishedAt)],
);

export const storePaths = sqliteTable("store_paths", {
  storeHash: text("store_hash").primaryKey(),
  storePath: text("store_path").notNull(),
  narinfoKey: text("narinfo_key").notNull(),
  narKey: text("nar_key").notNull(),
  narHash: text("nar_hash").notNull(),
  narSize: integer("nar_size").notNull(),
  fileHash: text("file_hash").notNull(),
  fileSize: integer("file_size").notNull(),
  compression: text("compression").notNull(),
  firstSeenBuildId: text("first_seen_build_id"),
  createdAt: integer("created_at").notNull(),
});

export const narFiles = sqliteTable("nar_files", {
  fileHash: text("file_hash").primaryKey(),
  narKey: text("nar_key").notNull(),
  fileSize: integer("file_size").notNull(),
  compression: text("compression").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const buildClosure = sqliteTable(
  "build_closure",
  {
    buildId: text("build_id").notNull(),
    storeHash: text("store_hash").notNull(),
    // Nullable only for rows created before migration 0003. GC fails closed until backfilled.
    narKey: text("nar_key"),
  },
  (t) => [
    primaryKey({ columns: [t.buildId, t.storeHash] }),
    index("idx_build_closure_store").on(t.storeHash),
    index("idx_build_closure_nar").on(t.narKey),
  ],
);

export const rollbackRoots = sqliteTable("rollback_roots", {
  id: text("id").primaryKey(),
  host: text("host").notNull(),
  buildId: text("build_id").notNull(),
  reason: text("reason"),
  pinned: integer("pinned").notNull().default(0),
  keepUntil: integer("keep_until"),
  createdAt: integer("created_at").notNull(),
});

export const pinnedBuilds = sqliteTable("pinned_builds", {
  buildId: text("build_id").primaryKey(),
  pinnedAt: integer("pinned_at").notNull(),
  reason: text("reason"),
});

export const gcMarks = sqliteTable("gc_marks", {
  narKey: text("nar_key").primaryKey(),
  markedAt: integer("marked_at").notNull(),
  narinfoDeletedAt: integer("narinfo_deleted_at"),
});

export const buildManifests = sqliteTable(
  "build_manifests",
  {
    buildId: text("build_id").primaryKey(),
    host: text("host").notNull(),
    system: text("system").notNull(),
    gitRev: text("git_rev").notNull(),
    flakeLockHash: text("flake_lock_hash").notNull(),
    toplevelStorePath: text("toplevel_store_path").notNull(),
    closureJsonKey: text("closure_json_key").notNull(),
    manifestKey: text("manifest_key").notNull(),
    manifestHash: text("manifest_hash").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("idx_build_manifests_host").on(t.host, t.createdAt)],
);

export type Build = typeof builds.$inferSelect;
export type StorePath = typeof storePaths.$inferSelect;
export type NarFile = typeof narFiles.$inferSelect;
export type BuildClosure = typeof buildClosure.$inferSelect;
export type RollbackRoot = typeof rollbackRoots.$inferSelect;
export type PinnedBuild = typeof pinnedBuilds.$inferSelect;
export type BuildManifest = typeof buildManifests.$inferSelect;

/** 使用量監視の最新状態。更新時に行全体を置換する。 */
export const quotaState = sqliteTable("quota_state", {
  id: integer("id").primaryKey(),
  snapshot: text("snapshot").notNull(),
}, (t) => [check("quota_state_singleton", sql`${t.id} = 1`)]);

export const accessCells = sqliteTable("access_cells", {
  hourBucket: integer("hour_bucket").notNull(),
  rowIdx: integer("row_idx").notNull(),
  colIdx: integer("col_idx").notNull(),
  weightedHits: real("weighted_hits").notNull(),
  lastSeen: integer("last_seen").notNull(),
}, (t) => [primaryKey({ columns: [t.hourBucket, t.rowIdx, t.colIdx] })]);

export const gcEvictions = sqliteTable("gc_evictions", {
  buildId: text("build_id").primaryKey(),
  createdAt: integer("created_at").notNull(),
});

export const gcState = sqliteTable("gc_state", {
  id: integer("id").primaryKey(),
  pressure: integer("pressure").notNull().default(0),
  lastRunMs: integer("last_run_ms").notNull().default(0),
  lastObservedMs: integer("last_observed_ms").notNull().default(0),
  lastPlannedMs: integer("last_planned_ms").notNull().default(0),
  lastDeleteMs: integer("last_delete_ms").notNull().default(0),
}, (t) => [check("gc_state_singleton", sql`${t.id} = 1`)]);
