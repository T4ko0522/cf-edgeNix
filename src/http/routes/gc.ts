import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
import type { Env } from "../../types";
import { adminAuthMiddleware } from "../middleware/auth";
import {
  ApiErrorSchema,
  GcBackfillRequestSchema,
  GcBackfillResponseSchema,
  GcDryRunResponseSchema,
  GcExecuteRequestSchema,
  GcExecuteResponseSchema,
} from "../../schemas/api";
import { getDb } from "../../infrastructure/db/client";
import { computeLiveSet } from "../../gc/plan";
import { backfillGc } from "../../gc/backfill";
import { executeGc } from "../../gc/execute";

const gcApp = new OpenAPIHono<{ Bindings: Env }>();

const gcDryRunRoute = createRoute({
  method: "post",
  path: "/api/gc/dry-run",
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: { "application/json": { schema: GcDryRunResponseSchema } },
      description: "GC dry-run 成功",
    },
    401: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "認証失敗",
    },
    403: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "ADMIN_TOKEN 未設定",
    },
  },
});

const gcExecuteRoute = createRoute({
  method: "post",
  path: "/api/gc/execute",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: { "application/json": { schema: GcExecuteRequestSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: GcExecuteResponseSchema } },
      description: "GC execute 成功",
    },
    400: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "入力不正",
    },
    401: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "認証失敗",
    },
    403: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "ADMIN_TOKEN 未設定",
    },
  },
});

const gcBackfillRoute = createRoute({
  method: "post",
  path: "/api/gc/backfill",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: { "application/json": { schema: GcBackfillRequestSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: GcBackfillResponseSchema } },
      description: "旧 build closure の NAR 参照を manifest から復元",
    },
    401: { content: { "application/json": { schema: ApiErrorSchema } }, description: "認証失敗" },
    403: { content: { "application/json": { schema: ApiErrorSchema } }, description: "ADMIN_TOKEN 未設定" },
  },
});

gcApp.use("/api/gc/*", adminAuthMiddleware);

gcApp.openapi(gcDryRunRoute, async (c) => {
  const db = getDb(c.env);
  const liveSet = await computeLiveSet(db);
  return c.json({
    live_nar_keys: liveSet.liveNarKeys,
    dead_candidates: liveSet.deadCandidates,
  }, 200);
});

gcApp.openapi(gcBackfillRoute, async (c) => {
  return c.json(await backfillGc(c.env, c.req.valid("json")), 200);
});

gcApp.openapi(gcExecuteRoute, async (c) => {
  let ctx: unknown;
  try {
    ctx = c.executionCtx;
  } catch {
    // HTTP tests may omit ExecutionContext.
  }
  return c.json(await executeGc(c.env, ctx, c.req.valid("json")), 200);
});

export { gcApp };
