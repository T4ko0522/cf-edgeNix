import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Env } from "../../types";
import { adminAuthMiddleware } from "../middleware/auth";
import { BuildIdSchema } from "../../schemas/params";
import { ApiErrorSchema } from "../../schemas/api";
import {
  PublishFinalizeRequestSchema,
  PublishFinalizeResponseSchema,
  PublishIngestRequestSchema,
  PublishIngestResponseSchema,
  PublishStartRequestSchema,
  PublishStartResponseSchema,
} from "../../publish/schema";
import { getDb } from "../../infrastructure/db/client";
import { ingestStorePaths, startBuild } from "../../publish/queries";
import { publishBuild } from "../../publish/finalize";
import type { PublicationCache } from "../../publish/finalize";
import { purgerFrom } from "../../infrastructure/purge";
import { errorBody, errorMessage, errorStatus } from "../helpers";

const publishApp = new OpenAPIHono<{ Bindings: Env }>();

const publishStartRoute = createRoute({
  method: "post",
  path: "/api/publish/start",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: { "application/json": { schema: PublishStartRequestSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: PublishStartResponseSchema } },
      description: "Build start 成功",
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
    409: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "build_id が published 済み",
    },
  },
});

const publishIngestRoute = createRoute({
  method: "post",
  path: "/api/publish/{buildId}/ingest",
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ buildId: BuildIdSchema }),
    body: {
      content: { "application/json": { schema: PublishIngestRequestSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: PublishIngestResponseSchema } },
      description: "ingest 成功",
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
    404: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "staging build 不在",
    },
    409: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "build が staging ではない",
    },
  },
});

const publishFinalizeRoute = createRoute({
  method: "post",
  path: "/api/publish/{buildId}/finalize",
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ buildId: BuildIdSchema }),
    body: {
      content: { "application/json": { schema: PublishFinalizeRequestSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: PublishFinalizeResponseSchema } },
      description: "finalize 成功",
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
    404: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "staging build 不在",
    },
    409: {
      content: { "application/json": { schema: ApiErrorSchema } },
      description: "build 状態不一致",
    },
  },
});

publishApp.use("/api/publish/*", adminAuthMiddleware);

publishApp.openapi(publishStartRoute, async (c) => {
  const db = getDb(c.env);
  const body = c.req.valid("json");
  try {
    const { buildId } = await startBuild(db, body.build);
    return c.json({ ok: true as const, build_id: buildId }, 200);
  } catch (err) {
    const status = errorStatus(err);
    return c.json({ error: errorMessage(err) }, status as 409);
  }
});

publishApp.openapi(publishIngestRoute, async (c) => {
  const db = getDb(c.env);
  const { buildId } = c.req.valid("param");
  const body = c.req.valid("json");
  try {
    await ingestStorePaths(db, buildId, body.storePaths);
    return c.json({ ok: true as const, ingested: body.storePaths.length }, 200);
  } catch (err) {
    const status = errorStatus(err);
    return c.json(errorBody(err), status as 404 | 409);
  }
});

publishApp.openapi(publishFinalizeRoute, async (c) => {
  const db = getDb(c.env);
  const { buildId } = c.req.valid("param");
  const body = c.req.valid("json");
  try {
    let cache: PublicationCache | undefined;
    try {
      const ctx = c.executionCtx;
      const purger = purgerFrom(ctx);
      if (purger) cache = { purger, waitUntil: (task) => ctx.waitUntil(task) };
    } catch {
      // ExecutionContext が渡されない直接呼び出しではキャッシュ無効化を省略する。
    }
    const { publishedAt } = await publishBuild(db, buildId, body.manifest, cache);

    return c.json({ ok: true as const, published_at: publishedAt }, 200);
  } catch (err) {
    const status = errorStatus(err);
    return c.json({ error: errorMessage(err) }, status as 404 | 409);
  }
});

export { publishApp };
