import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { Db } from "../infrastructure/db/client";
import { buildClosure, buildManifests, builds, gcMarks, pinnedBuilds, rollbackRoots } from "../infrastructure/db/schema";
import type { Build, BuildManifest } from "../infrastructure/db/schema";
import { BuildNotFoundError, PublishConflictError } from "./errors";

export interface RollbackRootInput {
  id: string;
  host: string;
  buildId: string;
  reason?: string;
  pinned?: boolean;
  keepUntil?: number;
}

/**
 * host の latest published build を返す。存在しなければ null。
 * G1: status='published' で絞り、published_at DESC で最新を取得。
 */
export async function getLatestBuild(db: Db, host: string): Promise<Build | null> {
  const rows = await db
    .select()
    .from(builds)
    .where(and(eq(builds.host, host), eq(builds.status, "published")))
    .orderBy(desc(builds.publishedAt))
    .limit(1);
  return rows[0] ?? null;
}

/** host の build 履歴（新しい順）を返す。 */
export async function listBuilds(db: Db, host: string, limit?: number): Promise<Build[]> {
  return db
    .select()
    .from(builds)
    .where(eq(builds.host, host))
    .orderBy(desc(builds.createdAt))
    .limit(limit ?? 50);
}

/** build_id から build_manifest を返す。存在しなければ null。 */
export async function getManifest(
  db: Db,
  buildId: string,
): Promise<(BuildManifest & { restorable: boolean }) | null> {
  const rows = await db
    .select({
      manifest: buildManifests,
      status: builds.status,
      restorable: builds.restorable,
    })
    .from(buildManifests)
    .innerJoin(builds, eq(builds.id, buildManifests.buildId))
    .where(eq(buildManifests.buildId, buildId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    ...row.manifest,
    restorable: row.status !== "pruned" && row.restorable === 1,
  };
}

export async function isBuildRestorable(db: Db, buildId: string): Promise<boolean> {
  const rows = await db
    .select({ restorable: builds.restorable })
    .from(builds)
    .where(eq(builds.id, buildId))
    .limit(1);
  return rows[0]?.restorable === 1;
}

export async function refreshBuildRestorable(db: Db, buildId: string): Promise<boolean> {
  await db
    .update(builds)
    .set({
      restorable: sql<number>`CASE WHEN EXISTS (
        SELECT 1
        FROM build_closure bc
        LEFT JOIN store_paths sp ON sp.store_hash = bc.store_hash
        WHERE bc.build_id = ${builds.id}
          AND (bc.nar_key IS NULL OR sp.nar_key IS NULL OR bc.nar_key != sp.nar_key)
      ) THEN 0 ELSE 1 END`,
    })
    .where(and(eq(builds.id, buildId), ne(builds.status, "pruned")));
  return isBuildRestorable(db, buildId);
}

/**
 * rollback_roots にレコードを追加する。
 * 参照先 build_id が存在しなければ BuildNotFoundError (404)。
 */
export async function registerRollbackRoot(db: Db, input: RollbackRootInput): Promise<void> {
  const existing = await db
    .select()
    .from(builds)
    .where(eq(builds.id, input.buildId))
    .limit(1);

  if (!existing[0] || existing[0].status === "pruned") {
    throw new BuildNotFoundError(`build ${input.buildId} not found`);
  }
  if (!await isBuildRestorable(db, input.buildId)) {
    throw new PublishConflictError(`build ${input.buildId} is not restorable`);
  }
  const marked = await db
    .select({ narKey: gcMarks.narKey })
    .from(buildClosure)
    .innerJoin(gcMarks, eq(gcMarks.narKey, buildClosure.narKey))
    .where(eq(buildClosure.buildId, input.buildId))
    .limit(1);
  if (marked[0]) throw new PublishConflictError(`build ${input.buildId} is pending GC`);

  await db.batch([
    db.insert(rollbackRoots).values({
      id: input.id,
      host: input.host,
      buildId: input.buildId,
      reason: input.reason ?? null,
      pinned: input.pinned ? 1 : 0,
      keepUntil: input.keepUntil ?? null,
      createdAt: Date.now(),
    }),
  ]);
}

/**
 * build を GC 保護対象として pinned_builds に登録する。
 * 参照先 build_id が存在しなければ BuildNotFoundError (404)。
 */
export async function pinBuild(db: Db, buildId: string, reason?: string): Promise<void> {
  const existing = await db
    .select({ id: builds.id, status: builds.status })
    .from(builds)
    .where(eq(builds.id, buildId))
    .limit(1);

  if (!existing[0] || existing[0].status === "pruned") {
    throw new BuildNotFoundError(`build ${buildId} not found`);
  }
  if (!await isBuildRestorable(db, buildId)) {
    throw new PublishConflictError(`build ${buildId} is not restorable`);
  }
  const marked = await db
    .select({ narKey: gcMarks.narKey })
    .from(buildClosure)
    .innerJoin(gcMarks, eq(gcMarks.narKey, buildClosure.narKey))
    .where(eq(buildClosure.buildId, buildId))
    .limit(1);
  if (marked[0]) throw new PublishConflictError(`build ${buildId} is pending GC`);

  const now = Date.now();
  const reasonValue = reason ?? null;
  await db
    .insert(pinnedBuilds)
    .values({
      buildId,
      pinnedAt: now,
      reason: reasonValue,
    })
    .onConflictDoUpdate({
      target: pinnedBuilds.buildId,
      set: {
        pinnedAt: now,
        reason: reasonValue,
      },
    });
}

/**
 * build の GC 保護 pin を解除する。
 * 参照先 build_id が存在しなければ BuildNotFoundError (404)。
 */
export async function unpinBuild(db: Db, buildId: string): Promise<void> {
  const existing = await db
    .select({ id: builds.id })
    .from(builds)
    .where(eq(builds.id, buildId))
    .limit(1);

  if (!existing[0]) {
    throw new BuildNotFoundError(`build ${buildId} not found`);
  }

  await db.delete(pinnedBuilds).where(eq(pinnedBuilds.buildId, buildId));
}
