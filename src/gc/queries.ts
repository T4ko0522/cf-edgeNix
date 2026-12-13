import { and, asc, count, eq, gt, inArray, isNull, lt, notExists, or } from "drizzle-orm";
import type { Db } from "../infrastructure/db/client";
import {
  buildClosure,
  buildManifests,
  builds,
  gcMarks,
  narFiles,
  pinnedBuilds,
  rollbackRoots,
  storePaths,
} from "../infrastructure/db/schema";
import { refreshBuildRestorable } from "../builds/queries";

export interface DeadStorePath {
  storeHash: string;
  narinfoKey: string;
  narKey: string;
  fileHash: string;
}

export async function listPendingClosureBackfills(
  db: Db,
  limit: number,
  after?: { buildId: string; storeHash: string },
): Promise<Array<{
  buildId: string;
  storeHash: string;
  manifestKey: string | null;
  manifestHash: string | null;
  status: "staging" | "published" | "failed" | "pruned";
  createdAt: number;
}>> {
  return db
    .select({
      buildId: buildClosure.buildId,
      storeHash: buildClosure.storeHash,
      manifestKey: buildManifests.manifestKey,
      manifestHash: buildManifests.manifestHash,
      status: builds.status,
      createdAt: builds.createdAt,
    })
    .from(buildClosure)
    .innerJoin(builds, eq(builds.id, buildClosure.buildId))
    .leftJoin(buildManifests, eq(buildManifests.buildId, buildClosure.buildId))
    .where(and(
      isNull(buildClosure.narKey),
      after
        ? or(
          gt(buildClosure.buildId, after.buildId),
          and(
            eq(buildClosure.buildId, after.buildId),
            gt(buildClosure.storeHash, after.storeHash),
          ),
        )
        : undefined,
    ))
    .orderBy(asc(buildClosure.buildId), asc(buildClosure.storeHash))
    .limit(limit);
}

export async function backfillClosureNarKeys(
  db: Db,
  buildId: string,
  storePaths_: Array<{ storeHash: string; narKey: string }>,
): Promise<number> {
  let updated = 0;
  for (let i = 0; i < storePaths_.length; i += 20) {
    const statements = storePaths_.slice(i, i + 20).map((row) => db
      .update(buildClosure)
      .set({ narKey: row.narKey })
      .where(and(
        eq(buildClosure.buildId, buildId),
        eq(buildClosure.storeHash, row.storeHash),
        isNull(buildClosure.narKey),
      )));
    const results = await db.batch(statements as unknown as Parameters<Db["batch"]>[0]);
    updated += results.reduce((sum, result) => sum + result.meta.changes, 0);
  }
  await refreshBuildRestorable(db, buildId);
  return updated;
}

export async function claimUnresolvedBuildForPrune(
  db: Db,
  buildId: string,
  stagingCutoff: number,
): Promise<boolean> {
  const result = await db
    .update(builds)
    .set({ status: "pruned", restorable: 0 })
    .where(and(
      eq(builds.id, buildId),
      or(
        inArray(builds.status, ["failed", "pruned"]),
        and(eq(builds.status, "staging"), lt(builds.createdAt, stagingCutoff)),
      ),
      notExists(
        db.select({ buildId: pinnedBuilds.buildId })
          .from(pinnedBuilds)
          .where(eq(pinnedBuilds.buildId, builds.id)),
      ),
      notExists(
        db.select({ buildId: rollbackRoots.buildId })
          .from(rollbackRoots)
          .where(eq(rollbackRoots.buildId, builds.id)),
      ),
    ));
  return result.meta.changes > 0;
}

export async function deleteUnresolvedBuildClosure(
  db: Db,
  buildId: string,
  storeHashes: string[],
): Promise<number> {
  if (storeHashes.length === 0) return 0;
  const result = await db.delete(buildClosure).where(and(
    eq(buildClosure.buildId, buildId),
    inArray(buildClosure.storeHash, storeHashes),
    isNull(buildClosure.narKey),
  ));
  return result.meta.changes;
}

export async function countPendingClosureBackfills(db: Db): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(buildClosure)
    .where(isNull(buildClosure.narKey));
  return rows[0]?.value ?? 0;
}

/**
 * dead 判定済み NAR key から削除対象 store_path を引く。
 * D1 の bind parameter 上限に余裕を持たせ、90件ごとに分割する。
 */
export async function listDeadStorePaths(
  db: Db,
  deadNarKeys: string[],
): Promise<DeadStorePath[]> {
  if (deadNarKeys.length === 0) return [];

  const rows: DeadStorePath[] = [];
  for (let i = 0; i < deadNarKeys.length; i += 90) {
    const chunk = deadNarKeys.slice(i, i + 90);
    const rows_ = await db
      .select({
        storeHash: storePaths.storeHash,
        narinfoKey: storePaths.narinfoKey,
        narKey: storePaths.narKey,
        fileHash: storePaths.fileHash,
      })
      .from(storePaths)
      .where(inArray(storePaths.narKey, chunk));
    rows.push(...rows_);
  }
  return rows;
}

export async function listNarinfoReferences(
  db: Db,
  narKeys: string[],
): Promise<Array<{
  narKey: string;
  storeHash: string;
  narinfoKey: string;
  currentNarKey: string;
}>> {
  if (narKeys.length === 0) return [];
  return db
    .selectDistinct({
      narKey: buildClosure.narKey,
      storeHash: buildClosure.storeHash,
      narinfoKey: storePaths.narinfoKey,
      currentNarKey: storePaths.narKey,
    })
    .from(buildClosure)
    .innerJoin(storePaths, eq(storePaths.storeHash, buildClosure.storeHash))
    .where(inArray(buildClosure.narKey, narKeys))
    .then((rows) => rows.flatMap((row) => row.narKey ? [{ ...row, narKey: row.narKey }] : []));
}

/**
 * NAR 削除により復元不能になる build を先に pruned として記録する。
 */
export async function markBuildsPrunedForNarKeys(
  db: Db,
  narKeys: string[],
): Promise<number> {
  if (narKeys.length === 0) return 0;
  const affectedBuilds = db
    .selectDistinct({ id: buildClosure.buildId })
    .from(buildClosure)
    .where(inArray(buildClosure.narKey, [...new Set(narKeys)]));
  const result = await db
    .update(builds)
    .set({ status: "pruned", restorable: 0 })
    .where(inArray(builds.id, affectedBuilds));
  return result.meta.changes;
}

/** dead store_paths / nar_files / build_closure を 1 batch で整合的に削除する。 */
export async function deleteDeadStorePaths(
  db: Db,
  deadStorePaths: DeadStorePath[],
  narKeys: string[],
): Promise<{
  storePathsDeleted: number;
  narFilesDeleted: number;
  buildClosureDeleted: number;
}> {
  const uniqueNarKeys = [...new Set(narKeys)];
  const statements = [];
  const storePathIndex = statements.length;
  if (deadStorePaths.length > 0) {
    statements.push(db.delete(storePaths).where(inArray(storePaths.narKey, uniqueNarKeys)));
  }
  const narFileIndex = statements.length;
  if (uniqueNarKeys.length > 0) {
    statements.push(db.delete(narFiles).where(inArray(narFiles.narKey, uniqueNarKeys)) as never);
  }
  const closureIndex = statements.length;
  if (uniqueNarKeys.length > 0) {
    statements.push(
      db.delete(buildClosure).where(inArray(buildClosure.narKey, uniqueNarKeys)) as never,
    );
  }
  if (uniqueNarKeys.length > 0) {
    statements.push(db.delete(gcMarks).where(inArray(gcMarks.narKey, uniqueNarKeys)) as never);
  }
  if (statements.length === 0) {
    return { storePathsDeleted: 0, narFilesDeleted: 0, buildClosureDeleted: 0 };
  }
  const results = await db.batch(statements as unknown as Parameters<Db["batch"]>[0]);
  return {
    storePathsDeleted: deadStorePaths.length > 0 ? results[storePathIndex]?.meta.changes ?? 0 : 0,
    narFilesDeleted: uniqueNarKeys.length > 0 ? results[narFileIndex]?.meta.changes ?? 0 : 0,
    buildClosureDeleted: uniqueNarKeys.length > 0 ? results[closureIndex]?.meta.changes ?? 0 : 0,
  };
}

export async function markGcCandidates(
  db: Db,
  narKeys: string[],
  now = Date.now(),
): Promise<void> {
  const uniqueNarKeys = [...new Set(narKeys)];
  for (let i = 0; i < uniqueNarKeys.length; i += 20) {
    const statements = uniqueNarKeys.slice(i, i + 20).map((narKey) =>
      db.insert(gcMarks).values({
        narKey,
        markedAt: now,
        narinfoDeletedAt: null,
      }).onConflictDoNothing()
    );
    await db.batch(statements as unknown as Parameters<Db["batch"]>[0]);
  }
}

export async function confirmNarinfoDeleted(
  db: Db,
  narKeys: string[],
  now = Date.now(),
): Promise<void> {
  if (narKeys.length === 0) return;
  await db
    .update(gcMarks)
    .set({ narinfoDeletedAt: now })
    .where(inArray(gcMarks.narKey, [...new Set(narKeys)]));
}

export async function deleteGcMarks(db: Db, narKeys: string[]): Promise<void> {
  for (let i = 0; i < narKeys.length; i += 90) {
    await db.delete(gcMarks).where(inArray(gcMarks.narKey, narKeys.slice(i, i + 90)));
  }
}
