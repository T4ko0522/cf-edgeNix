import { beforeEach, describe, expect, test } from "vitest";
import { env } from "cloudflare:test";
import initial from "../../migrations/0001_init.sql?raw";
import pins from "../../migrations/0002_pinned_builds.sql?raw";
import marks from "../../migrations/0003_safe_generational_gc.sql?raw";
import fixes from "../../migrations/0004_gc_review_fixes.sql?raw";
import type { Env } from "../../src/types";
import { getDb } from "../../src/infrastructure/db/client";
import { capacityCandidates, evictBuilds } from "../../src/gc/evictions";
import { computeLiveSet, planGc, revalidateGcCandidates } from "../../src/gc/plan";

const db = (env as unknown as Env).CONTROL_DB;
const orm = () => getDb({ CONTROL_DB: db });

beforeEach(async () => {
  for (const name of ["gc_evictions", "build_closure", "build_manifests", "builds", "nar_files", "pinned_builds", "gc_marks", "rollback_roots", "store_paths"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${name}`).run();
  }
  for (const migration of [initial, pins, marks, fixes]) {
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) await db.prepare(statement).run();
    }
  }
  await db.prepare("CREATE TABLE gc_evictions (build_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)").run();
});

async function build(id: string, time: number, host = "host", status = "published") {
  await db.prepare("INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, created_at, published_at) VALUES (?, ?, 'x86_64-linux', 'rev', 'lock', '/nix/store/path', ?, ?, ?)")
    .bind(id, host, status, time, status === "published" ? time : null).run();
}
async function object(key: string, bytes: number, hash = key) {
  await db.prepare("INSERT INTO nar_files (file_hash, nar_key, file_size, compression, created_at) VALUES (?, ?, ?, 'zstd', 0)")
    .bind(key, key, bytes).run();
  await db.prepare("INSERT INTO store_paths (store_hash, store_path, narinfo_key, nar_key, nar_hash, nar_size, file_hash, file_size, compression, created_at) VALUES (?, '/nix/store/path', ?, ?, 'narhash', 999999, ?, ?, 'zstd', 0)")
    .bind(hash, `${hash}.narinfo`, key, key, bytes).run();
}
async function reference(id: string, key: string, hash = key) {
  await db.prepare("INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES (?, ?, ?)").bind(id, hash, key).run();
}
async function generations() {
  for (let i = 1; i <= 5; i++) {
    await build(`b${i}`, i);
    await object(`nar/${i}`, i * 10);
    await reference(`b${i}`, `nar/${i}`);
  }
}

describe("容量による世代保護の解除", () => {
  test("最新2世代を候補から外し、圧縮済みサイズとsoft保持buildを返す", async () => {
    await generations();
    const result = await capacityCandidates(orm());
    expect(result.deadBytes).toBe(0);
    expect(result.builds).toEqual([
      { id: "b3", host: "host", generation: 3 },
      { id: "b2", host: "host", generation: 4 },
      { id: "b1", host: "host", generation: 5 },
    ]);
    expect(result.objects).toEqual([
      { key: "nar/1", bytes: 10, owners: ["b1"], hashes: ["nar/1"], buildCount: 1 },
      { key: "nar/2", bytes: 20, owners: ["b2"], hashes: ["nar/2"], buildCount: 1 },
      { key: "nar/3", bytes: 30, owners: ["b3"], hashes: ["nar/3"], buildCount: 1 },
    ]);
  });
});


test("保持解除後も最新2世代と元の順位を保ち、全削除経路が同じ保護を使う", async () => {
  await generations();
  await build("b0", 0);
  await object("nar/0", 5);
  await reference("b0", "nar/0");
  await evictBuilds(orm(), ["b3", "b4", "b5"], Date.now());
  const rows = await db.prepare("SELECT build_id FROM gc_evictions ORDER BY build_id").all();
  expect(rows.results).toEqual([{ build_id: "b3" }]);
  const live = await computeLiveSet(orm());
  expect(live.deadCandidates).toEqual(["nar/0", "nar/3"]);
  expect(live.liveNarKeys).toEqual(expect.arrayContaining(["nar/1", "nar/2", "nar/4", "nar/5"]));
  expect((await planGc(orm(), "narinfo", 10)).narKeys).toEqual(["nar/0", "nar/3"]);
  expect(await revalidateGcCandidates(orm(), ["nar/3", "nar/4", "nar/5"])).toEqual(["nar/3"]);
  await db.prepare("INSERT INTO pinned_builds (build_id, pinned_at) VALUES ('b3', 0)").run();
  expect(await revalidateGcCandidates(orm(), ["nar/3"])).toEqual([]);
  await db.prepare("INSERT INTO gc_evictions (build_id, created_at) VALUES ('b4', 0), ('b5', 0)").run();
  expect((await computeLiveSet(orm(), 0)).liveNarKeys).toEqual(expect.arrayContaining(["nar/4", "nar/5"]));
});

test("pin・rollback・24時間以内stagingと共有するNARを保持し、再保護後の解除を拒否する", async () => {
  await generations();
  await db.prepare("INSERT INTO pinned_builds (build_id, pinned_at) VALUES ('b1', 0)").run();
  await db.prepare("INSERT INTO rollback_roots (id, host, build_id, created_at) VALUES ('root', 'host', 'b2', 0)").run();
  await build("staging", Date.now(), "other", "staging");
  await reference("staging", "nar/3");
  expect((await capacityCandidates(orm())).objects).toEqual([]);
  await evictBuilds(orm(), ["b1", "b2", "b3", "staging"], Date.now());
  expect((await db.prepare("SELECT build_id FROM gc_evictions ORDER BY build_id").all()).results)
    .toEqual([{ build_id: "b3" }]);
  expect((await computeLiveSet(orm())).deadCandidates).toEqual([]);
});

test("共有NARは全soft保持ownerと過去の参照を数え、current narinfoも保護する", async () => {
  await generations();
  await object("nar/shared", 100, "shared");
  await reference("b1", "nar/shared", "shared");
  await reference("b2", "nar/shared", "second");
  await build("past", 0);
  await reference("past", "nar/shared", "third");
  let result = await capacityCandidates(orm());
  expect(result.objects.find((entry) => entry.key === "nar/shared")).toEqual({
    key: "nar/shared", bytes: 100, owners: ["b1", "b2"], hashes: ["second", "shared", "third"], buildCount: 3,
  });
  // 必須保持buildが同じstore hashの古いNARを参照する。
  await object("nar/older", 200, "older");
  await reference("b5", "nar/older", "shared");
  result = await capacityCandidates(orm());
  expect(result.objects.find((entry) => entry.key === "nar/shared")).toBeUndefined();
  expect(result.objects.find((entry) => entry.key === "nar/older")).toBeUndefined();
});

test("既にdeadな圧縮サイズは予約済みも含めNAR単位で一度だけ数える", async () => {
  await generations();
  await object("nar/dead", 123);
  await db.prepare("INSERT INTO nar_files (file_hash, nar_key, file_size, compression, created_at) VALUES ('duplicate', 'nar/dead', 123, 'zstd', 0)").run();
  await db.prepare("INSERT INTO gc_marks (nar_key, marked_at, narinfo_deleted_at) VALUES ('nar/dead', 0, 0)").run();
  expect((await capacityCandidates(orm())).deadBytes).toBe(123);
  await evictBuilds(orm(), ["b3"], Date.now());
  expect((await capacityCandidates(orm())).deadBytes).toBe(153);
});

test("未解決closureがある間は容量候補も保持解除も停止する", async () => {
  await generations();
  await object("nar/dead", 123);
  await db.prepare("INSERT INTO build_closure (build_id, store_hash, nar_key) VALUES ('legacy', 'unknown', NULL)").run();
  expect(await capacityCandidates(orm())).toEqual({ deadBytes: 0, builds: [], objects: [] });
  await evictBuilds(orm(), ["b3"], Date.now());
  expect((await db.prepare("SELECT build_id FROM gc_evictions").all()).results).toEqual([]);
});

test("容量圧迫時だけ大きい順に候補を取得する", async () => {
  for (const [id, bytes, time] of [["old", 10, 1], ["new", 100, 2]] as const) {
    await build(id, time, "host", "failed");
    await object(`nar/${id}`, bytes);
    await reference(id, `nar/${id}`);
    await db.prepare("INSERT INTO gc_marks (nar_key, marked_at, narinfo_deleted_at) VALUES (?, 0, 0)")
      .bind(`nar/${id}`).run();
  }
  expect((await planGc(orm(), "nar", 1)).narKeys).toEqual(["nar/old"]);
  expect((await planGc(orm(), "nar", 1, true)).narKeys).toEqual(["nar/new"]);
});

test("soft保持buildが上限を超えたら不完全な候補を返さない", async () => {
  await db.prepare(`WITH RECURSIVE hosts(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM hosts WHERE n <= 1000)
    INSERT INTO builds (id, host, system, git_rev, flake_lock_hash, toplevel_store_path, status, created_at, published_at)
    SELECT 'soft-' || n, 'host-' || n, 'system', 'rev', 'lock', '/nix/store/path', 'published', 1, 1 FROM hosts
    UNION ALL SELECT 'newer-' || n, 'host-' || n, 'system', 'rev', 'lock', '/nix/store/path', 'published', 2, 2 FROM hosts
    UNION ALL SELECT 'latest-' || n, 'host-' || n, 'system', 'rev', 'lock', '/nix/store/path', 'published', 3, 3 FROM hosts`).run();
  expect(await capacityCandidates(orm())).toEqual({ deadBytes: 0, builds: [], objects: [] });
});

test("公開済みpruned世代も順位枠に残し、6番目を繰り上げて復活させない", async () => {
  await generations();
  await build("b0", 0);
  await object("nar/0", 5);
  await reference("b0", "nar/0");
  await evictBuilds(orm(), ["b3"], Date.now());
  await db.prepare("UPDATE builds SET status = 'pruned' WHERE id = 'b3'").run();
  const live = await computeLiveSet(orm());
  expect(live.deadCandidates).toEqual(["nar/0", "nar/3"]);
  expect((await capacityCandidates(orm())).builds).toEqual([
    { id: "b2", host: "host", generation: 4 },
    { id: "b1", host: "host", generation: 5 },
  ]);
});

test("単一NARの参照数が上限を超えてもownerやhashを切り詰めない", async () => {
  await generations();
  await object("nar/bulk", 100);
  await db.prepare(`WITH RECURSIVE refs(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM refs WHERE n < 5001)
    INSERT INTO build_closure (build_id, store_hash, nar_key)
    SELECT 'b1', 'bulk-' || n, 'nar/bulk' FROM refs`).run();
  const result = await capacityCandidates(orm());
  expect(result.objects).toHaveLength(0);
  expect(result.builds).toHaveLength(0);
});
