import { loadAccess } from "../access";
import { capacityPolicy, isFresh, type StorageSample } from "../capacity/policy";
import { selectEvictions } from "../capacity/select";
import { getDb } from "../infrastructure/db/client";
import type { gcState } from "../infrastructure/db/schema";
import type { Env } from "../types";
import { runScheduledGc } from "./cron";
import { capacityCandidates, evictBuilds } from "./evictions";
import { executeGc } from "./execute";

async function reduceRetention(env: Env, targetBytes: number, now: number) {
  const db = getDb(env);
  const candidates = await capacityCandidates(db);
  if (candidates.deadBytes >= targetBytes || !candidates.objects.length) return;
  const access = await loadAccess(env.CONTROL_DB, now).catch((error: unknown) => {
    console.warn("[gc] access statistics unavailable", error);
    return () => ({ frequency: 0, recency: 0 });
  });
  const plan = selectEvictions(candidates, targetBytes, access);
  if (plan.budgetExceeded) {
    console.warn("[gc] capacity planning limit exceeded", "search");
    return;
  }
  await evictBuilds(db, plan.buildIds, now);
  console.info("[gc] capacity", { targetBytes, reclaimableBytes: plan.reclaimableBytes, builds: plan.buildIds.length });
}

export async function scheduleGc(env: Env, ctx: ExecutionContext, tick: number, sample?: StorageSample) {
  if (!env.ADMIN_TOKEN) return;
  const db = env.CONTROL_DB;
  const state = await db.prepare(`SELECT pressure, last_run_ms AS lastRunMs,
    last_observed_ms AS lastObservedMs, last_planned_ms AS lastPlannedMs, last_delete_ms AS lastDeleteMs FROM gc_state WHERE id = 1`)
    .first<Omit<typeof gcState.$inferSelect, "id">>();
  if (!state) throw new Error("Missing GC state");
  const now = Date.now();
  const current = isFresh(sample, now) && sample.observedAt >= state.lastObservedMs ? sample : undefined;
  const policy = capacityPolicy(Boolean(state.pressure), current, now);
  const due = tick - state.lastRunMs >= policy.intervalMs;
  const observed = current?.observedAt ?? state.lastObservedMs;
  if (!due && observed === state.lastObservedMs) return;

  // 同じ tick の重複実行と、削除前の観測値による追加解除を防ぐ。
  const plan = due && policy.targetBytes > 0 && current &&
    current.observedAt > Math.max(state.lastPlannedMs, state.lastDeleteMs);
  const claimed = await db.prepare(`UPDATE gc_state SET pressure = ?, last_run_ms = ?, last_observed_ms = ?, last_planned_ms = ?
    WHERE id = 1 AND last_observed_ms = ? AND last_run_ms = ? AND pressure = ? AND last_delete_ms = ?`)
    .bind(Number(policy.pressure), due ? tick : state.lastRunMs, observed,
      plan ? observed : state.lastPlannedMs, state.lastObservedMs,
      state.lastRunMs, state.pressure, state.lastDeleteMs).run();
  if (!due || !claimed.meta.changes) return;
  if (plan) await reduceRetention(env, policy.targetBytes, now);
  await runScheduledGc(env, ctx, (bindings, context, options) =>
    executeGc(bindings, context, options, policy.targetBytes > 0));
}
