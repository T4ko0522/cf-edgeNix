import type { Env } from "./types";
import { route } from "./delivery/router";
import { handleCacheInfo } from "./delivery/cache-info";
import { handleNarinfo } from "./delivery/narinfo";
import { handleNar } from "./delivery/nar";
import { apiApp } from "./http/app";
import { checkReadPathAllowed } from "./quota/guard";
import { runQuotaCheck } from "./quota/cron";
import { scheduleGc } from "./gc/schedule";
import { recordAccess, pruneAccess } from "./access";
import { narR2Key, narinfoR2Key } from "./infrastructure/keys";

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname.startsWith("/api/")) {
      return apiApp.fetch(req, env, ctx);
    }

    const r = route(url.pathname);
    if (r.kind === "not-found") return new Response("not found\n", { status: 404 });
    if (!isReadMethod(req)) return methodNotAllowed();
    try {
      const allowed = await checkReadPathAllowed(env);
      if (!allowed.ok) return allowed.response;
    } catch (error) {
      console.error("[quota] state unavailable", error);
      return new Response("cache temporarily unavailable\n", {
        status: 503,
        headers: { "Cache-Control": "no-store", "Retry-After": "60" },
      });
    }

    if (r.kind === "cache-info") return handleCacheInfo(env);
    const response = r.kind === "nar"
      ? await handleNar(req, env, r.fileName)
      : await handleNarinfo(env, r.storeHash);
    const key = r.kind === "nar" ? narR2Key(r.fileName) : narinfoR2Key(r.storeHash);
    const rate = req.method !== "GET" || !response.ok ? 0
      : r.kind === "nar" && response.status === 200 ? 0.1 : 0.01;
    recordAccess(env.CONTROL_DB, ctx, key, rate);
    return response;
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const tick = controller.scheduledTime;
    if (new Date(tick).getUTCMinutes() === 0) {
      ctx.waitUntil(pruneAccess(env.CONTROL_DB, tick).catch((error: unknown) =>
        console.warn("[access] cleanup failed", error)));
    }
    let sample;
    try {
      if (env.CF_ACCOUNT_ID && env.CF_ANALYTICS_TOKEN) {
        sample = await runQuotaCheck(env, ctx, new Date());
      }
    } finally {
      await scheduleGc(env, ctx, tick, sample);
    }
  },
} satisfies ExportedHandler<Env>;

function isReadMethod(req: Request): boolean {
  return req.method === "GET" || req.method === "HEAD";
}

function methodNotAllowed(): Response {
  return new Response("method not allowed\n", { status: 405 });
}
