import { sql } from "drizzle-orm";
import type { Db } from "../infrastructure/db/client";
import { retentionCtes } from "./plan";
import type { EvictionCandidates } from "../capacity/select";

// owner一覧の欠落で解放量を過大評価しないよう、上限超過時は全buildを保護する。
const MAX_BUILDS = 1_000;
const MAX_OBJECTS = 10_000;
const MAX_REFERENCES = 100_000;
const MAX_OBJECT_REFERENCES = 5_000;

export async function capacityCandidates(db: Db): Promise<EvictionCandidates> {
  const totals = await db.all<{ deadBytes: number; references: number; maxObjectReferences: number }>(sql`${retentionCtes()}
    SELECT coalesce((SELECT sum(s.bytes) FROM object_sizes s
      JOIN dead_keys d ON d.nar_key = s.nar_key), 0) AS deadBytes,
      (SELECT count(*) FROM object_references) AS "references",
      (SELECT coalesce(max(reference_count), 0) FROM (
        SELECT count(*) AS reference_count FROM object_references GROUP BY nar_key
      )) AS maxObjectReferences
  `);
  const deadBytes = totals[0]?.deadBytes ?? 0;
  const none = { deadBytes, builds: [], objects: [] };
  function overflow(reason: string) {
    console.warn("[gc] capacity planning limit exceeded", reason);
    return none;
  }
  if ((totals[0]?.references ?? 0) > MAX_REFERENCES ||
      (totals[0]?.maxObjectReferences ?? 0) > MAX_OBJECT_REFERENCES) return overflow("references");

  const builds = await db.all<EvictionCandidates["builds"][number]>(sql`${retentionCtes()}
    SELECT id, host, generation FROM soft_builds
    WHERE NOT EXISTS (SELECT 1 FROM unresolved)
    ORDER BY generation, host, id LIMIT ${MAX_BUILDS + 1}
  `);
  if (builds.length > MAX_BUILDS) return overflow("builds");
  if (!builds.length) return none;

  const objects = await db.all<{
    key: string; bytes: number; owners: string; hashes: string; buildCount: number;
  }>(sql`${retentionCtes()}
    SELECT s.nar_key AS key, s.bytes,
      (SELECT json_group_array(build_id) FROM (
        SELECT DISTINCT r.build_id FROM object_references r
        WHERE r.nar_key = s.nar_key AND r.build_id IN (SELECT id FROM soft_builds)
        ORDER BY r.build_id
      )) AS owners,
      (SELECT json_group_array(store_hash) FROM (
        SELECT DISTINCT r.store_hash FROM object_references r
        WHERE r.nar_key = s.nar_key ORDER BY r.store_hash
      )) AS hashes,
      (SELECT count(DISTINCT r.build_id) FROM object_references r
        WHERE r.nar_key = s.nar_key) AS buildCount
    FROM object_sizes s
    WHERE s.bytes > 0
      AND EXISTS (SELECT 1 FROM object_references r
        WHERE r.nar_key = s.nar_key AND r.build_id IN (SELECT id FROM soft_builds))
      AND NOT EXISTS (SELECT 1 FROM hard_keys h WHERE h.nar_key = s.nar_key)
    ORDER BY s.nar_key LIMIT ${MAX_OBJECTS + 1}
  `);
  if (objects.length > MAX_OBJECTS) return overflow("objects");
  return {
    deadBytes,
    builds,
    objects: objects.map((object) => ({
      ...object,
      owners: JSON.parse(object.owners) as string[],
      hashes: JSON.parse(object.hashes) as string[],
    })),
  };
}

/** 保持解除と同じSQL文で必須保持への変更を再確認する。 */
export async function evictBuilds(db: Db, ids: string[], nowMs: number): Promise<void> {
  const unique = [...new Set(ids)];
  for (let offset = 0; offset < unique.length; offset += 80) {
    const values = sql.join(unique.slice(offset, offset + 80).map((id) => sql`${id}`), sql`, `);
    await db.run(sql`${retentionCtes(5, nowMs)}
      INSERT INTO gc_evictions (build_id, created_at)
      SELECT id, ${nowMs} FROM soft_builds
      WHERE id IN (${values}) AND NOT EXISTS (SELECT 1 FROM unresolved)
      ON CONFLICT (build_id) DO NOTHING
    `);
  }
}
