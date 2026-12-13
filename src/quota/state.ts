import type { Env } from "../types";
import { QuotaSnapshotSchema } from "./schema";
import { R2_FREE_TIER } from "./limits";
import type { QuotaSnapshot } from "./types";

type QuotaEnv = Pick<Env, "CONTROL_DB">;
type CacheEntry = {
  cached?: { snapshot: QuotaSnapshot | null; expiresAt: number };
  pending?: Promise<QuotaSnapshot | null>;
};
const CACHE_TTL_MS = 60_000;
let cache = new WeakMap<D1Database, CacheEntry>();

/** D1 を正本とし、isolate ごとに最大60秒状態を保持する。 */
export async function getQuotaSnapshot(env: QuotaEnv): Promise<QuotaSnapshot | null> {
  const db = env.CONTROL_DB;
  let entry = cache.get(db);
  if (!entry) {
    entry = {};
    cache.set(db, entry);
  }
  if (entry.cached && Date.now() < entry.cached.expiresAt) return entry.cached.snapshot;
  if (entry.pending) return entry.pending;

  const current = entry;
  const pending = (async () => {
    const row = await db.prepare("SELECT snapshot FROM quota_state WHERE id = 1")
      .first<{ snapshot: string }>();
    const snapshot = row === null ? null : QuotaSnapshotSchema.parse(JSON.parse(row.snapshot));
    // 書き込み後に古い読み取りが完了しても、新しい状態を上書きしない。
    if (cache.get(db) === current) {
      current.cached = { snapshot, expiresAt: Date.now() + CACHE_TTL_MS };
    }
    return snapshot;
  })();
  current.pending = pending;
  try {
    return await pending;
  } finally {
    current.pending = undefined;
  }
}

export async function setQuotaSnapshot(env: QuotaEnv, snapshot: QuotaSnapshot): Promise<void> {
  const validated = QuotaSnapshotSchema.parse(snapshot);
  await env.CONTROL_DB.prepare(
    "INSERT INTO quota_state (id, snapshot) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot",
  ).bind(JSON.stringify(validated)).run();
  cache.set(env.CONTROL_DB, {
    cached: { snapshot: validated, expiresAt: Date.now() + CACHE_TTL_MS },
  });
}

export async function clearQuotaSnapshot(env: QuotaEnv): Promise<void> {
  await setQuotaSnapshot(env, okSnapshot(new Date()));
}

export function __resetForTest(): void {
  cache = new WeakMap();
}

function okSnapshot(now: Date): QuotaSnapshot {
  return {
    state: "ok",
    month: `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`,
    checkedAt: Math.floor(now.getTime() / 1000),
    metrics: {
      storageBytes: { value: 0, limit: R2_FREE_TIER.storageBytes, ratio: 0 },
      classAOperations: { value: 0, limit: R2_FREE_TIER.classAOperations, ratio: 0 },
      classBOperations: { value: 0, limit: R2_FREE_TIER.classBOperations, ratio: 0 },
    },
  };
}
