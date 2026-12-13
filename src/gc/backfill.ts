import { z } from "zod";
import type { Env } from "../types";
import { getDb } from "../infrastructure/db/client";
import {
  backfillClosureNarKeys,
  claimUnresolvedBuildForPrune,
  countPendingClosureBackfills,
  deleteUnresolvedBuildClosure,
  listPendingClosureBackfills,
} from "./queries";
import { getText } from "../infrastructure/r2";
import type { GcBackfillRequestSchema } from "../schemas/api";

const StoredOwnedPathSchema = z.object({
  storeHash: z.string(),
  narKey: z.string().regex(/^nar\/[0-9a-z]+\.nar(\.(xz|zst|gz|br))?$/),
});
const StoredManifestSchema = z.union([
  z.object({
    version: z.literal(2),
    buildId: z.string(),
    closure: z.object({
      owned: z.array(StoredOwnedPathSchema),
      external: z.array(z.object({
        storePath: z.string(),
        substituterUrl: z.string(),
      })),
    }),
  }),
  // Persisted manifests from before ownership classification still need GC backfill.
  z.object({ buildId: z.string(), storePaths: z.array(StoredOwnedPathSchema) }),
]);

function manifestHashMatches(expected: string, digest: Uint8Array): boolean {
  const hex = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (expected === `sha256:${hex}`) return true;
  const base64 = btoa(String.fromCharCode(...digest));
  if (expected === `sha256-${base64}`) return true;

  const alphabet = "0123456789abcdfghijklmnpqrsvwxyz";
  let nixBase32 = "";
  for (let index = 0; index < Math.ceil(digest.length * 8 / 5); index++) {
    const bit = index * 5;
    const byte = Math.floor(bit / 8);
    const shift = bit % 8;
    const value = (digest[byte]! >> shift) |
      (byte + 1 < digest.length ? digest[byte + 1]! << (8 - shift) : 0);
    nixBase32 = alphabet[value & 0x1f] + nixBase32;
  }
  return expected === `sha256:${nixBase32}`;
}

export async function backfillGc(env: Pick<Env, "CONTROL_DB" | "NAR_BUCKET">, request: z.infer<typeof GcBackfillRequestSchema>) {
  const db = getDb(env);
  const { max_rows: maxRows, cursor } = request;
  const separator = cursor?.lastIndexOf(":") ?? -1;
  const after = cursor && separator > 0
    ? { buildId: cursor.slice(0, separator), storeHash: cursor.slice(separator + 1) }
    : undefined;
  const pending = await listPendingClosureBackfills(db, maxRows, after);
  const errors: Array<{ build_id: string; error: string }> = [];
  let updated = 0;
  let pruned = 0;
  const byBuild = new Map<string, typeof pending>();
  for (const row of pending) {
    const rows = byBuild.get(row.buildId) ?? [];
    rows.push(row);
    byBuild.set(row.buildId, rows);
  }

  for (const [buildId, rows] of byBuild) {
    try {
      const metadata = rows[0];
      if (!metadata) continue;
      if (!metadata.manifestKey || !metadata.manifestHash) {
        const stagingStillProtected = metadata.status === "staging" &&
          metadata.createdAt >= Date.now() - 24 * 60 * 60 * 1000;
        if (metadata.status === "published" || stagingStillProtected) {
          throw new Error(stagingStillProtected
            ? "staging build has no manifest and is still protected"
            : "published build manifest metadata not found");
        }
        const claimed = await claimUnresolvedBuildForPrune(
          db,
          buildId,
          Date.now() - 24 * 60 * 60 * 1000,
        );
        if (!claimed) throw new Error("build state changed during backfill");

        const recovered: Array<{ storeHash: string; narKey: string }> = [];
        const unresolvedStoreHashes: string[] = [];
        for (const row of rows) {
          const narinfo = await getText(env, `${row.storeHash}.narinfo`);
          const narKey = narinfo ? /^URL:\s*(\S+)\s*$/m.exec(narinfo)?.[1] : undefined;
          if (narKey && /^nar\/[0-9a-z]+\.nar(\.(xz|zst|gz|br))?$/.test(narKey)) {
            recovered.push({ storeHash: row.storeHash, narKey });
          } else {
            unresolvedStoreHashes.push(row.storeHash);
          }
        }
        updated += await backfillClosureNarKeys(db, buildId, recovered);
        pruned += await deleteUnresolvedBuildClosure(db, buildId, unresolvedStoreHashes);
        continue;
      }
      const text = await getText(env, metadata.manifestKey);
      if (text === null) throw new Error("manifest object not found");
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
      if (!manifestHashMatches(metadata.manifestHash, digest)) {
        throw new Error("manifest hash mismatch");
      }
      const manifest = StoredManifestSchema.parse(JSON.parse(text));
      if (manifest.buildId !== buildId) throw new Error("manifest buildId mismatch");
      const owned = "closure" in manifest ? manifest.closure.owned : manifest.storePaths;
      const byStoreHash = new Map(owned.map((row) => [row.storeHash, row.narKey]));
      const updates = rows.map((row) => {
        const narKey = byStoreHash.get(row.storeHash);
        if (!narKey) throw new Error(`manifest is missing store hash ${row.storeHash}`);
        return { storeHash: row.storeHash, narKey };
      });
      updated += await backfillClosureNarKeys(db, buildId, updates);
    } catch (error) {
      errors.push({
        build_id: buildId,
        error: error instanceof Error ? error.message : "unknown backfill error",
      });
    }
  }

  return {
    ok: true as const,
    builds_processed: byBuild.size,
    closure_rows_updated: updated,
    closure_rows_pruned: pruned,
    closure_rows_remaining: await countPendingClosureBackfills(db),
    next_cursor: pending.length === maxRows && pending.length > 0
      ? `${pending.at(-1)?.buildId}:${pending.at(-1)?.storeHash}`
      : null,
    errors,
  };
}
