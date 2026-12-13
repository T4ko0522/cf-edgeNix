import type { Env } from "../types";
import { executeGc } from "./execute";
import type { GcExecuteRequest } from "../schemas/api";

type GcExecutor = (
  env: Env,
  ctx: ExecutionContext,
  options: GcExecuteRequest,
) => Promise<{ processed: number; dead_remaining: number }>;

/** grace 済み NAR を削除してから、新しい dead narinfo を非公開化する。 */
export async function runScheduledGc(
  env: Env,
  ctx: ExecutionContext,
  execute: GcExecutor = executeGc,
): Promise<void> {
  if (!env.ADMIN_TOKEN) {
    console.warn("[gc] ADMIN_TOKEN not set; skipping scheduled GC");
    return;
  }
  for (const phase of ["nar", "narinfo"] as const) {
    const result = await execute(env, ctx, { phase, max_deletes: 10, dry_run: false });
    console.log(`[gc] phase=${phase} processed=${result.processed} remaining=${result.dead_remaining}`);
  }
}
