import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { env } from "cloudflare:test";
import type { Env } from "../../src/types";
import migration from "../../migrations/0006_access.sql?raw";
import { loadAccess, pruneAccess, recordAccess } from "../../src/access";

let db: D1Database;
const binding = (env as unknown as Env).CONTROL_DB;
function context() {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as unknown as ExecutionContext,
    flush: async () => { await Promise.all(pending); } };
}
afterEach(() => vi.restoreAllMocks());

beforeEach(async () => {
  db = { prepare: binding.prepare.bind(binding), batch: binding.batch.bind(binding) } as D1Database;
  await db.prepare("DROP TABLE IF EXISTS access_cells").run();
  await db.prepare(migration).run();
});

describe("CMSアクセス集計", () => {
  test("サンプル確率を補正し永続化する", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const { ctx, flush } = context();
    recordAccess(db, ctx, "nar/a", 0.1);
    await flush();
    random.mockRestore();
    const lookup = await loadAccess(db, Date.now());
    expect(lookup("nar/a").frequency).toBe(10);
    expect(lookup("nar/a").recency).toBeGreaterThan(0.99);
    expect(lookup("nar/missing")).toEqual({ frequency: 0, recency: 0 });
  });

  test("異なるisolate相当の書き込みを加算し、同一キーの頻度を失わない", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const another = { prepare: binding.prepare.bind(binding), batch: binding.batch.bind(binding) } as D1Database;
    const a = context();
    const b = context();
    recordAccess(db, a.ctx, "nar/shared", 0.1);
    recordAccess(another, b.ctx, "nar/shared", 0.01);
    await Promise.all([a.flush(), b.flush()]);
    random.mockRestore();
    expect((await loadAccess(db, Date.now()))("nar/shared").frequency).toBe(110);
  });

  test("時間単位で集約し、rate=0の後続要求でも60秒後にflushする", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const clock = vi.spyOn(Date, "now");
    const now = 1_800_000_000_000;
    clock.mockReturnValue(now);
    const a = context();
    recordAccess(db, a.ctx, "nar/batched", 0.1);
    await a.flush();
    recordAccess(db, a.ctx, "nar/batched", 0.1);
    recordAccess(db, a.ctx, "nar/batched", 0.1);
    expect((await loadAccess(db, now))("nar/batched").frequency).toBe(10);
    clock.mockReturnValue(now + 60_000);
    recordAccess(db, a.ctx, "", 0);
    await a.flush();
    random.mockRestore();
    clock.mockRestore();
    expect((await loadAccess(db, now + 60_000))("nar/batched").frequency).toBe(30);
    const count = await db.prepare("SELECT count(*) AS count FROM access_cells").first<{ count: number }>();
    expect(count?.count).toBe(4);
  });

  test("1日後は半減し、7日後は読み込みと保存から除外する", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const a = context();
    recordAccess(db, a.ctx, "nar/old", 0.1);
    await a.flush();
    random.mockRestore();
    clock.mockRestore();
    expect((await loadAccess(db, now + 86_400_000))("nar/old")).toEqual({ frequency: 5, recency: 0.5 });
    const expired = now + 7 * 86_400_000;
    expect((await loadAccess(db, expired))("nar/old")).toEqual({ frequency: 0, recency: 0 });
    await pruneAccess(db, expired);
    expect(await db.prepare("SELECT count(*) AS count FROM access_cells").first("count")).toBe(0);
  });

  test("未採用サンプルは保存せず、D1障害もwaitUntilへ伝播しない", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const a = context();
    recordAccess(db, a.ctx, "nar/ignored", 0.1);
    await a.flush();
    expect(await db.prepare("SELECT count(*) AS count FROM access_cells").first("count")).toBe(0);
    random.mockReturnValue(0);
    await db.prepare("DROP TABLE access_cells").run();
    recordAccess(db, a.ctx, "nar/failure", 0.1);
    await expect(a.flush()).resolves.toBeUndefined();
    random.mockRestore();
  });
});

test("50件の異なるサンプルを1回のSQLで反映する", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const a = context();
  recordAccess(db, a.ctx, "nar/first", 0.1);
  await a.flush();
  const prepare = vi.spyOn(db, "prepare");
  for (let i = 0; i < 50; i++) recordAccess(db, a.ctx, `nar/${i}`, 0.1);
  await a.flush();
  expect(prepare).toHaveBeenCalledTimes(1);
  const lookup = await loadAccess(db, Date.now());
  for (let i = 0; i < 50; i++) expect(lookup(`nar/${i}`).frequency).toBeGreaterThanOrEqual(10);
});
