import { planGc, revalidateGcCandidates, clearRevivedGcMarks } from "./plan";
import type { Env } from "../types";
import type { GcExecuteRequest, GcExecuteResponse } from "../schemas/api";
import { getDb } from "../infrastructure/db/client";
import {
  confirmNarinfoDeleted,
  deleteGcMarks,
  deleteDeadStorePaths,
  listDeadStorePaths,
  listNarinfoReferences,
  markBuildsPrunedForNarKeys,
  markGcCandidates,
} from "./queries";
import { deleteObjects, getText } from "../infrastructure/r2";
import { purgeTags, purgerFrom } from "../infrastructure/purge";

export async function executeGc(env: Pick<Env, "CONTROL_DB" | "NAR_BUCKET">, ctx: unknown, body: GcExecuteRequest, pressure = false): Promise<GcExecuteResponse> {
  const db = getDb(env);

  const plan = await planGc(db, body.phase, body.max_deletes, pressure);
  const deadTotal = plan.total;
  const targetNarKeys = plan.narKeys;
  // dead = store_paths が指す dead な narKey / orphan = ingest upsert で
  // 置き換わり store_paths から見えなくなった nar_files 側の残骸。
  let processed = targetNarKeys.length;
  let deadRemaining = Math.max(deadTotal - processed, 0);
  const deleted = {
    r2_narinfo_attempted: 0,
    r2_nar_attempted: 0,
    d1_store_paths: 0,
    d1_nar_files: 0,
    d1_build_closure: 0,
    d1_builds_pruned: 0,
  };
  let edgePurgeAttempted = 0;

  if (body.dry_run) {
    return {
      ok: true as const,
      phase: body.phase,
      dry_run: true,
      dead_total: deadTotal,
      processed,
      dead_remaining: deadRemaining,
      deleted,
      edge_purge_attempted: 0,
    };
  }

  await clearRevivedGcMarks(db);

  const purger = purgerFrom(ctx);

  // narinfo を先に消し、NAR は後に消す。
  if (body.phase === "narinfo") {
    await markGcCandidates(db, targetNarKeys);
    const stillDead = new Set(await revalidateGcCandidates(db, targetNarKeys));
    const safeNarKeys = targetNarKeys.filter((key) => stillDead.has(key));
    await deleteGcMarks(db, targetNarKeys.filter((key) => !stillDead.has(key)));
    const safeDead = await listDeadStorePaths(db, safeNarKeys);
    const references = await listNarinfoReferences(db, safeNarKeys);
    const deadStoreHashesByNarKey = new Map<string, Set<string>>();
    for (const row of safeDead) {
      const hashes = deadStoreHashesByNarKey.get(row.narKey) ?? new Set<string>();
      hashes.add(row.storeHash);
      deadStoreHashesByNarKey.set(row.narKey, hashes);
    }
    const referencesByNarKey = new Map<string, typeof references>();
    for (const reference of references) {
      const refs = referencesByNarKey.get(reference.narKey) ?? [];
      refs.push(reference);
      referencesByNarKey.set(reference.narKey, refs);
    }
    const confirmedNarKeys: string[] = [];
    let verificationBudget = 20;
    for (const narKey of safeNarKeys) {
      const deadStoreHashes = deadStoreHashesByNarKey.get(narKey) ?? new Set<string>();
      const refs = [...new Map(
        (referencesByNarKey.get(narKey) ?? []).map((ref) => [ref.narinfoKey, ref]),
      ).values()];
      if (deadStoreHashes.size === 0 && refs.length === 0) continue;

      let verifiedUnpublished = true;
      for (const ref of refs) {
        if (deadStoreHashes.has(ref.storeHash) && ref.currentNarKey === narKey) continue;
        if (verificationBudget-- <= 0) {
          verifiedUnpublished = false;
          break;
        }
        const narinfo = await getText(env, ref.narinfoKey);
        if (narinfo === null) continue;
        const publishedNarKey = /^URL:\s*(\S+)\s*$/m.exec(narinfo)?.[1];
        if (!publishedNarKey || publishedNarKey === narKey) {
          verifiedUnpublished = false;
          break;
        }
      }
      if (verifiedUnpublished) confirmedNarKeys.push(narKey);
    }
    const confirmedSet = new Set(confirmedNarKeys);
    const confirmedDead = safeDead.filter((row) => confirmedSet.has(row.narKey));
    const uniqueStoreHashes = [...new Set(confirmedDead.map((row) => row.storeHash))];
    const uniqueNarinfoKeys = [...new Set(confirmedDead.map((row) => row.narinfoKey))];
    await deleteObjects(env, uniqueNarinfoKeys);
    await confirmNarinfoDeleted(db, confirmedNarKeys);
    processed = confirmedNarKeys.length;
    deadRemaining = Math.max(deadTotal - processed, 0);
    deleted.r2_narinfo_attempted = uniqueNarinfoKeys.length;
    // edge の narinfo（positive / negative 両エントリ）を無効化する。
    edgePurgeAttempted += await purgeTags(
      purger,
      uniqueStoreHashes.map((h) => `narinfo:${h}`),
    );
  }

  if (body.phase === "nar") {
    // pin/rollback/publish が mark 後に入った場合に備え、物理削除の直前に再判定する。
    const stillDead = new Set(await revalidateGcCandidates(db, targetNarKeys));
    const safeNarKeys = targetNarKeys.filter((key) => stillDead.has(key));
    const revivedNarKeys = targetNarKeys.filter((key) => !stillDead.has(key));
    await deleteGcMarks(db, revivedNarKeys);
    const safeDead = await listDeadStorePaths(db, safeNarKeys);
    // orphan は store_paths を持たないため storeHash は dead 由来のみ。
    const uniqueNarKeys = [...new Set(safeNarKeys)];
    const buildsPruned = await markBuildsPrunedForNarKeys(db, uniqueNarKeys);
    await deleteObjects(env, uniqueNarKeys);
    const d1Deleted = await deleteDeadStorePaths(
      db,
      safeDead,
      uniqueNarKeys,
    );
    deleted.r2_nar_attempted = uniqueNarKeys.length;
    deleted.d1_store_paths = d1Deleted.storePathsDeleted;
    deleted.d1_nar_files = d1Deleted.narFilesDeleted;
    deleted.d1_build_closure = d1Deleted.buildClosureDeleted;
    deleted.d1_builds_pruned = buildsPruned;
    // edge の NAR エントリ（immutable long TTL）を無効化する。タグは nar:<fileName>。
    edgePurgeAttempted += await purgeTags(
      purger,
      uniqueNarKeys.map((k) => `nar:${k.replace(/^nar\//, "")}`),
    );
  }

  return {
    ok: true as const,
    phase: body.phase,
    dry_run: false,
    dead_total: deadTotal,
    processed,
    dead_remaining: deadRemaining,
    deleted,
    edge_purge_attempted: edgePurgeAttempted,
  };
}
