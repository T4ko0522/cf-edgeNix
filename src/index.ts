import type { Env } from "./types";
import { route } from "./delivery/router";
import { handleCacheInfo } from "./delivery/cache-info";
import { handleNarinfo } from "./delivery/narinfo";
import { handleNar } from "./delivery/nar";
import { apiApp } from "./http/app";
import { checkReadPathAllowed } from "./quota/guard";
import { runQuotaCheck } from "./quota/cron";
import { runScheduledGc } from "./gc/cron";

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

    switch (r.kind) {
      case "cache-info":
        return handleCacheInfo(env);

      case "narinfo":
        return handleNarinfo(env, r.storeHash);

      case "nar":
        return handleNar(req, env, r.fileName);
    }
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === "17 * * * *") {
      await runScheduledGc(env, ctx);
      return;
    }
    if (!env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN) {
      console.warn("[quota] CF_ACCOUNT_ID or CF_ANALYTICS_TOKEN not set; skipping check");
      return;
    }
    await runQuotaCheck(env, ctx, new Date());
  },
} satisfies ExportedHandler<Env>;

function isReadMethod(req: Request): boolean {
  return req.method === "GET" || req.method === "HEAD";
}

function methodNotAllowed(): Response {
  return new Response("method not allowed\n", { status: 405 });
}
