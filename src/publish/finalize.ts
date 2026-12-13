import type { Db } from "../infrastructure/db/client";
import type { ManifestMeta } from "./schema";
import { finalizeBuild, listClosurePurgeTargets } from "./queries";
import { purgeTags } from "../infrastructure/purge";
import type { TagPurger } from "../infrastructure/purge";

export type PublicationCache = {
  purger: TagPurger;
  waitUntil(task: Promise<unknown>): void;
};

/**
 * CLI が R2 へのアップロードを完了した後、build の公開を確定する。
 * D1 の公開確定とキャッシュ無効化は別の処理で、再送時は無効化も再試行する。
 */
export async function publishBuild(
  db: Db,
  buildId: string,
  manifest: ManifestMeta,
  cache?: PublicationCache,
): Promise<{ publishedAt: number }> {
  const published = await finalizeBuild(db, buildId, manifest);
  if (cache) cache.waitUntil(invalidatePublication(db, buildId, cache.purger));
  return published;
}

async function invalidatePublication(db: Db, buildId: string, purger: TagPurger): Promise<void> {
  try {
    const targets = await listClosurePurgeTargets(db, buildId);
    const tags = targets.flatMap(({ storeHash, narKey }) => [
      `narinfo:${storeHash}`,
      `nar:${narKey.replace(/^nar\//, "")}`,
    ]);
    await purgeTags(purger, [...new Set(tags)]);
  } catch (error) {
    console.warn("[publish] cache invalidation failed:", error);
  }
}
