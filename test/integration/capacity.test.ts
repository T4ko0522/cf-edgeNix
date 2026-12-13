import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, expect, test, vi } from "vitest";
import init from "../../migrations/0001_init.sql?raw";
import pins from "../../migrations/0002_pinned_builds.sql?raw";
import gc from "../../migrations/0003_safe_generational_gc.sql?raw";
import fixes from "../../migrations/0004_gc_review_fixes.sql?raw";
import quota from "../../migrations/0005_quota_state.sql?raw";
import access from "../../migrations/0006_access.sql?raw";
import capacity from "../../migrations/0007_capacity.sql?raw";
import worker from "../../src/index";
import { loadAccess } from "../../src/access";
import type { Env } from "../../src/types";
import { scheduleGc } from "../../src/gc/schedule";

const bindings = { ...env, ADMIN_TOKEN: "test" } as unknown as Env;
const db = bindings.CONTROL_DB;
beforeAll(async () => {
  for (const migration of [init, pins, gc, fixes, quota, access, capacity]) {
    for (const sql of migration.split("--> statement-breakpoint")) {
      if (sql.trim()) await db.prepare(sql).run();
    }
  }
});

test.each([
  ["nar/a.nar", "HEAD", undefined, 200, 0],
  ["nar/a.nar", "GET", undefined, 200, 10],
  ["nar/a.nar", "GET", "bytes=1-2", 206, 100],
  ["abc.narinfo", "GET", undefined, 200, 100],
  ["missing.narinfo", "GET", undefined, 404, 0],
] as const)("Worker のサンプリング %s %s %s", async (key, method, range, status, frequency) => {
  await db.prepare("DELETE FROM access_cells").run();
  if (status === 200 || status === 206) await bindings.NAR_BUCKET.put(key, "data");
  const ctx = createExecutionContext();
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    const request = new Request(`https://cache.test/${key}`, { method, headers: range ? { range } : {} });
    const isolated = { ...bindings, CONTROL_DB: { prepare: db.prepare.bind(db) } as D1Database };
    const response = await worker.fetch(request, isolated, ctx);
    expect(response.status).toBe(status);
    await response.arrayBuffer();
    await waitOnExecutionContext(ctx);
    expect((await loadAccess(db, Date.now()))(key).frequency).toBe(frequency);
  } finally {
    random.mockRestore();
  }
});

test("容量超過時に古い世代を解除し、同一観測では追加解除せず、猶予後に回収する", async () => {
  const now = Date.now() - 60_000;
  for (let n = 1; n <= 5; n++) {
    await db.prepare(`INSERT INTO builds (id,host,system,git_rev,flake_lock_hash,toplevel_store_path,status,created_at,published_at)
      VALUES (?, 'host','sys','rev','lock','path','published',?,?)`).bind(String(n), n, n).run();
    await db.prepare("INSERT INTO build_closure VALUES (?, ?, ?)").bind(String(n), "hash"+n, "nar/"+n).run();
    await db.prepare("INSERT INTO store_paths VALUES (?, ?, ?, ?, 'narhash', 10, ?, 1000000000, 'zstd', NULL, ?)")
      .bind("hash"+n, "path"+n, "hash"+n+".narinfo", "nar/"+n, "file"+n, n).run();
    await db.prepare("INSERT INTO nar_files VALUES (?, ?, 1000000000, 'zstd', ?)").bind("file"+n, "nar/"+n, n).run();
  }
  const ctx = createExecutionContext();
  const tick = (minutes: number, bytes: number, observedAt = now) =>
    scheduleGc(bindings, ctx, now + minutes * 60_000, { bytes, observedAt });
  const state = () => db.prepare("SELECT * FROM gc_state").first();
  await tick(0, 8e9, now - 3_600_001);
  expect(await state()).toMatchObject({ pressure: 0 });
  await tick(15, 8e9);
  expect(await state()).toMatchObject({ pressure: 1, last_run_ms: now + 900_000 });
  expect((await db.prepare("SELECT build_id FROM gc_evictions").all()).results).toEqual([{ build_id: "1" }]);
  expect(await db.prepare("SELECT nar_key FROM gc_marks").first("nar_key")).toBe("nar/1");
  await tick(20, 8e9);
  expect(await state()).toMatchObject({ last_run_ms: now + 900_000 });
  await db.prepare("UPDATE gc_marks SET narinfo_deleted_at = ?").bind(now - 3_601_000).run();
  await tick(30, 8e9);
  await tick(45, 8e9);
  expect(await db.prepare("SELECT count(*) AS n FROM nar_files").first("n")).toBe(4);
  expect(await db.prepare("SELECT count(*) AS n FROM gc_evictions").first("n")).toBe(1);
  await tick(50, 7e9, now + 1);
  await tick(60, 9e9, now);
  expect(await state()).toMatchObject({ pressure: 0 });
});
