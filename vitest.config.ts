import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: [
            "test/auth.test.ts",
            "test/router.test.ts",
            "test/nar/range.test.ts",
            "test/api.routing.test.ts",
            "test/quota/*.test.ts",
            "test/delivery.test.ts",
            // Workers Cache タグ purge ヘルパの unit テスト
            "test/cache/purge.test.ts",
            "test/gc/*.test.ts",
            "test/access/*.test.ts",
            "test/capacity/*.test.ts",
            // test/db/queries.test.ts は統合テストへ移行（偽陽性解消）
            "test/schemas/params.test.ts",
            "test/schemas/publish.test.ts",
            // G4/G5/G9: scripts/publish.ts のロジック unit テスト
            "test/publish/publish-script.test.ts",
            "test/publish/publish-sh.test.ts",
            "test/publish/workflow.test.ts",
          ],
          environment: "node",
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.toml" },
            miniflare: {
              d1Databases: ["CONTROL_DB"],
              r2Buckets: ["NAR_BUCKET"],
            },
          }),
        ],
        test: {
          name: "integration",
          include: ["test/integration/**/*.test.ts"],
        },
      },
    ],
  },
});
