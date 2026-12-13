import { sql } from "drizzle-orm";
import type { Db } from "../infrastructure/db/client";

export interface LiveSet {
  liveNarKeys: string[];
  liveStoreHashes: string[];
  deadCandidates: string[];
}

/** 保持条件は一覧表示・候補抽出・削除前の再確認で共有する。 */
export function retentionCtes(keepGenerations = 5, now = Date.now()) {
  return sql`WITH
    ranked_builds AS (
      SELECT id, host, status, row_number() OVER (
        PARTITION BY host ORDER BY coalesce(published_at, created_at) DESC, id DESC
      ) AS generation FROM builds
      WHERE status = 'published' OR (status = 'pruned' AND published_at IS NOT NULL)
    ),
    hard_builds AS (
      SELECT id FROM (
        SELECT id, row_number() OVER (PARTITION BY host ORDER BY generation) AS published_generation
        FROM ranked_builds WHERE status = 'published'
      ) WHERE published_generation <= 2
      UNION SELECT id FROM builds WHERE status = 'staging' AND created_at >= ${now - 24 * 60 * 60 * 1000}
      UNION SELECT build_id FROM rollback_roots
      UNION SELECT build_id FROM pinned_builds
    ),
    soft_builds AS (
      SELECT r.id, r.host, r.generation FROM ranked_builds r
      WHERE r.status = 'published' AND r.generation <= ${Math.max(2, keepGenerations)}
        AND r.id NOT IN (SELECT id FROM hard_builds)
        AND NOT EXISTS (SELECT 1 FROM gc_evictions e WHERE e.build_id = r.id)
    ),
    live_builds AS (
      SELECT id FROM hard_builds UNION SELECT id FROM soft_builds
    ),
    unresolved AS (SELECT 1 FROM build_closure WHERE nar_key IS NULL LIMIT 1),
    live_hashes AS (
      SELECT DISTINCT store_hash FROM build_closure WHERE build_id IN (SELECT id FROM live_builds)
      UNION SELECT store_hash FROM store_paths WHERE EXISTS (SELECT 1 FROM unresolved)
    ),
    all_keys AS (
      SELECT nar_key FROM store_paths UNION SELECT nar_key FROM nar_files
      UNION SELECT nar_key FROM build_closure WHERE nar_key IS NOT NULL
    ),
    object_references AS (
      SELECT build_id, store_hash, nar_key FROM build_closure WHERE nar_key IS NOT NULL
      UNION SELECT bc.build_id, bc.store_hash, sp.nar_key
        FROM build_closure bc JOIN store_paths sp ON sp.store_hash = bc.store_hash
    ),
    live_keys AS (
      SELECT nar_key FROM object_references WHERE build_id IN (SELECT id FROM live_builds)
      UNION SELECT nar_key FROM all_keys WHERE EXISTS (SELECT 1 FROM unresolved)
    ),
    hard_keys AS (
      SELECT nar_key FROM object_references WHERE build_id IN (SELECT id FROM hard_builds)
      UNION SELECT nar_key FROM all_keys WHERE EXISTS (SELECT 1 FROM unresolved)
    ),
    object_sizes AS (
      SELECT nar_key, max(file_size) AS bytes FROM (
        SELECT nar_key, file_size FROM nar_files
        UNION ALL SELECT nar_key, file_size FROM store_paths
      ) GROUP BY nar_key
    ),
    dead_keys AS (
      SELECT k.nar_key, (
        SELECT max(coalesce(b.published_at, b.created_at))
        FROM build_closure bc JOIN builds b ON b.id = bc.build_id
        WHERE bc.nar_key = k.nar_key AND b.id NOT IN (SELECT id FROM live_builds)
      ) AS staleness
      FROM all_keys k WHERE NOT EXISTS (SELECT 1 FROM live_keys l WHERE l.nar_key = k.nar_key)
    )`;
}

/** 管理用の dry-run だけが全件を返す。 */
export async function computeLiveSet(db: Db, keepGenerations = 5): Promise<LiveSet> {
  const rows = await db.all<{ kind: string; value: string }>(sql`${retentionCtes(keepGenerations)}
    SELECT 'live' AS kind, nar_key AS value FROM live_keys
    UNION ALL SELECT 'hash', store_hash FROM live_hashes
    UNION ALL SELECT 'dead', nar_key FROM (SELECT nar_key FROM dead_keys ORDER BY staleness, nar_key)
  `);
  return {
    liveNarKeys: rows.filter((r) => r.kind === "live").map((r) => r.value),
    liveStoreHashes: rows.filter((r) => r.kind === "hash").map((r) => r.value),
    deadCandidates: rows.filter((r) => r.kind === "dead").map((r) => r.value),
  };
}

export async function planGc(db: Db, phase: "narinfo" | "nar", limit: number, pressure = false) {
  const eligible = phase === "narinfo"
    ? sql`m.narinfo_deleted_at IS NULL`
    : sql`m.narinfo_deleted_at <= ${Date.now() - 60 * 60 * 1000}`;
  const rows = await db.all<{ narKey: string; total: number }>(sql`${retentionCtes()}
    SELECT d.nar_key AS narKey, count(*) OVER () AS total
    FROM dead_keys d LEFT JOIN gc_marks m ON m.nar_key = d.nar_key
    WHERE ${eligible} ORDER BY ${pressure ? sql`coalesce((SELECT bytes FROM object_sizes s WHERE s.nar_key = d.nar_key), 0) DESC,` : sql``} d.staleness, d.nar_key
    LIMIT ${Math.max(1, Math.min(10, limit))}
  `);
  return { total: rows[0]?.total ?? 0, narKeys: rows.map((r) => r.narKey) };
}

/** 物理削除の前に選択した候補を再確認する。 */
export async function revalidateGcCandidates(db: Db, narKeys: string[]): Promise<string[]> {
  if (narKeys.length === 0) return [];
  const values = sql.join(narKeys.map((key) => sql`${key}`), sql`, `);
  const rows = await db.all<{ narKey: string }>(sql`${retentionCtes()}
    SELECT nar_key AS narKey FROM dead_keys WHERE nar_key IN (${values})
  `);
  return rows.map((r) => r.narKey);
}

export async function clearRevivedGcMarks(db: Db): Promise<void> {
  await db.run(sql`${retentionCtes()} DELETE FROM gc_marks
    WHERE nar_key IN (SELECT nar_key FROM live_keys)`);
}
