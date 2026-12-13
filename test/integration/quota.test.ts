import { beforeEach, describe, expect, test } from "vitest";
import { env } from "cloudflare:test";
import migration from "../../migrations/0005_quota_state.sql?raw";
import { apiApp } from "../../src/http/app";
import { checkReadPathAllowed, currentMonthUtc } from "../../src/quota/guard";
import { __resetForTest, getQuotaSnapshot, setQuotaSnapshot } from "../../src/quota/state";
import type { QuotaSnapshot } from "../../src/quota/types";
import type { Env } from "../../src/types";

const bindings = { ...env, ADMIN_TOKEN: "quota-test-token" } as unknown as Env;
function killed(): QuotaSnapshot {
  return {
    state: "killed", month: currentMonthUtc(new Date()), checkedAt: Math.floor(Date.now() / 1000),
    metrics: {
      storageBytes: { value: 9_500_000_000, limit: 10_000_000_000, ratio: 0.95 },
      classAOperations: { value: 0, limit: 1_000_000, ratio: 0 },
      classBOperations: { value: 0, limit: 10_000_000, ratio: 0 },
    },
  };
}

beforeEach(async () => {
  __resetForTest();
  await bindings.CONTROL_DB.prepare("DROP TABLE IF EXISTS quota_state").run();
  await bindings.CONTROL_DB.prepare(migration).run();
});

describe("Quota D1", () => {
  test("未設定時の公開statusはokを返す", async () => {
    const response = await apiApp.fetch(new Request("https://cache.example/api/quota/status"), bindings);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ state: "ok", month: currentMonthUtc(new Date()), checkedAt: null });
  });

  test("保存状態はisolateのキャッシュ破棄後も残り、当月のkilledは配信を停止する", async () => {
    const expected = killed();
    await setQuotaSnapshot(bindings, expected);
    __resetForTest();
    await expect(getQuotaSnapshot(bindings)).resolves.toEqual(expected);
    const allowed = await checkReadPathAllowed(bindings);
    expect(allowed.ok).toBe(false);
    if (allowed.ok) throw new Error("expected killed guard");
    expect(allowed.response.status).toBe(503);
    expect(allowed.response.headers.get("cache-control")).toBe("no-store");
  });

  test("認証されたresetが既存行を更新し配信を再開する", async () => {
    await setQuotaSnapshot(bindings, killed());
    const response = await apiApp.fetch(new Request("https://cache.example/api/quota/reset", {
      method: "POST", headers: { authorization: "Bearer quota-test-token" },
    }), bindings);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, state: "ok" });
    await expect(checkReadPathAllowed(bindings)).resolves.toEqual({ ok: true });
    __resetForTest();
    await expect(getQuotaSnapshot(bindings)).resolves.toMatchObject({ state: "ok" });
    const count = await bindings.CONTROL_DB.prepare("SELECT count(*) AS count FROM quota_state").first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  test("未認証のresetは状態を変更しない", async () => {
    await setQuotaSnapshot(bindings, killed());
    const response = await apiApp.fetch(new Request("https://cache.example/api/quota/reset", { method: "POST" }), bindings);
    expect(response.status).toBe(401);
    await expect(getQuotaSnapshot(bindings)).resolves.toMatchObject({ state: "killed" });
  });

  test("不正な永続値はAPIエラーになり、修復後の要求で再読込する", async () => {
    await bindings.CONTROL_DB.prepare("INSERT INTO quota_state (id, snapshot) VALUES (1, '{}')").run();
    const response = await apiApp.fetch(new Request("https://cache.example/api/quota/status"), bindings);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal server error" });
    await bindings.CONTROL_DB.prepare("DELETE FROM quota_state").run();
    await expect(getQuotaSnapshot(bindings)).resolves.toBeNull();
  });

  test("D1障害を配信許可として扱わず、復旧後に再試行できる", async () => {
    await bindings.CONTROL_DB.prepare("DROP TABLE quota_state").run();
    await expect(checkReadPathAllowed(bindings)).rejects.toThrow();
    await bindings.CONTROL_DB.prepare(migration).run();
    await expect(checkReadPathAllowed(bindings)).resolves.toEqual({ ok: true });
  });

  test("singleton制約により別の状態行を登録できない", async () => {
    await expect(bindings.CONTROL_DB.prepare("INSERT INTO quota_state (id, snapshot) VALUES (2, '{}')").run()).rejects.toThrow();
  });
});
