import { describe, expect, test, vi } from "vitest";
import type { Env } from "../../src/types";
import { runScheduledGc } from "../../src/gc/cron";

function env(adminToken?: string): Env {
  return {
    NAR_BUCKET: {} as R2Bucket,
    CONTROL_DB: {} as D1Database,
    ADMIN_TOKEN: adminToken,
  };
}

describe("runScheduledGc", () => {
  test("grace済みNARを先に削除してから新しいnarinfoを非公開化する", async () => {
    const phases: string[] = [];
    const execute = vi.fn(async (_env: Env, _ctx: ExecutionContext, options: { phase: string; max_deletes: number }) => {
      phases.push(options.phase);
      expect(options.max_deletes).toBe(10);
      return { processed: 1, dead_remaining: 0 };
    });

    await runScheduledGc(env("secret"), {} as ExecutionContext, execute);

    expect(phases).toEqual(["nar", "narinfo"]);
  });

  test("ADMIN_TOKEN未設定ならGCを実行しない", async () => {
    const execute = vi.fn();
    await runScheduledGc(env(), {} as ExecutionContext, execute);
    expect(execute).not.toHaveBeenCalled();
  });

  test("GC処理の失敗をscheduled handlerへ伝播する", async () => {
    const execute = vi.fn(async () => { throw new Error("delete failed"); });
    await expect(runScheduledGc(env("secret"), {} as ExecutionContext, execute))
      .rejects.toThrow("delete failed");
  });
});
