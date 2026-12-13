import { afterEach, describe, expect, test, vi } from "vitest";
import { __resetForTest, clearQuotaSnapshot, getQuotaSnapshot, setQuotaSnapshot } from "../../src/quota/state";
import type { QuotaSnapshot } from "../../src/quota/types";

function snapshot(): QuotaSnapshot {
  return {
    state: "warn", month: "2026-06", checkedAt: 1_719_273_600,
    metrics: {
      storageBytes: { value: 8, limit: 10, ratio: 0.8 },
      classAOperations: { value: 0, limit: 10, ratio: 0 },
      classBOperations: { value: 0, limit: 10, ratio: 0 },
    },
  };
}

function database(initial: string | null) {
  let stored = initial;
  const first = vi.fn(async () => stored === null ? null : { snapshot: stored });
  const run = vi.fn(async (value: string) => { stored = value; return { success: true }; });
  const prepare = vi.fn(() => ({ first, bind: (value: string) => ({ run: () => run(value) }) }));
  return { env: { CONTROL_DB: { prepare } as unknown as D1Database }, first, run };
}

afterEach(() => { vi.useRealTimers(); __resetForTest(); });

describe("quota state", () => {
  test("60秒間はD1を再参照せず、期限後に最新状態を読む", async () => {
    vi.useFakeTimers();
    const expected = snapshot();
    const { env, first } = database(JSON.stringify(expected));
    await expect(getQuotaSnapshot(env)).resolves.toEqual(expected);
    first.mockResolvedValue({ snapshot: JSON.stringify({ ...expected, state: "killed" }) });
    vi.advanceTimersByTime(59_999);
    await expect(getQuotaSnapshot(env)).resolves.toEqual(expected);
    expect(first).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await expect(getQuotaSnapshot(env)).resolves.toMatchObject({ state: "killed" });
    expect(first).toHaveBeenCalledTimes(2);
  });

  test("未設定も60秒キャッシュする", async () => {
    const { env, first } = database(null);
    await expect(getQuotaSnapshot(env)).resolves.toBeNull();
    await expect(getQuotaSnapshot(env)).resolves.toBeNull();
    expect(first).toHaveBeenCalledTimes(1);
  });

  test("同時リクエストは一つのD1読み取りを共有する", async () => {
    const { env, first } = database(JSON.stringify(snapshot()));
    const results = await Promise.all(Array.from({ length: 20 }, () => getQuotaSnapshot(env)));
    expect(results).toEqual(Array.from({ length: 20 }, snapshot));
    expect(first).toHaveBeenCalledTimes(1);
  });

  test("D1障害を呼び出し側へ返し、次の要求で再試行する", async () => {
    const { env, first } = database(null);
    first.mockRejectedValueOnce(new Error("unavailable"));
    await expect(getQuotaSnapshot(env)).rejects.toThrow("unavailable");
    await expect(getQuotaSnapshot(env)).resolves.toBeNull();
    expect(first).toHaveBeenCalledTimes(2);
  });

  test.each(["{", JSON.stringify({ state: "invalid" })])("不正な永続値 %s をエラーにし、キャッシュしない", async (value) => {
    const { env, first } = database(value);
    await expect(getQuotaSnapshot(env)).rejects.toThrow();
    await expect(getQuotaSnapshot(env)).rejects.toThrow();
    expect(first).toHaveBeenCalledTimes(2);
  });

  test("異なるDBの状態を共有しない", async () => {
    const a = database(JSON.stringify(snapshot()));
    const b = database(null);
    await expect(getQuotaSnapshot(a.env)).resolves.toEqual(snapshot());
    await expect(getQuotaSnapshot(b.env)).resolves.toBeNull();
  });

  test("更新後は同じisolateへ即座に反映する", async () => {
    const { env, first, run } = database(null);
    await getQuotaSnapshot(env);
    await setQuotaSnapshot(env, snapshot());
    await expect(getQuotaSnapshot(env)).resolves.toEqual(snapshot());
    expect(run).toHaveBeenCalledWith(JSON.stringify(snapshot()));
    expect(first).toHaveBeenCalledTimes(1);
  });

  test("書き込み失敗時は新しい状態をキャッシュしない", async () => {
    const { env, run } = database(null);
    run.mockRejectedValueOnce(new Error("write failed"));
    await expect(setQuotaSnapshot(env, snapshot())).rejects.toThrow("write failed");
    await expect(getQuotaSnapshot(env)).resolves.toBeNull();
  });

  test("更新前に始まった読み取りが新しいキャッシュを上書きしない", async () => {
    const { env, first } = database(null);
    let complete!: (value: null) => void;
    first.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const staleRead = getQuotaSnapshot(env);
    await setQuotaSnapshot(env, snapshot());
    complete(null);
    await staleRead;
    await expect(getQuotaSnapshot(env)).resolves.toEqual(snapshot());
  });

  test("resetは現在月のok状態を保存する", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T00:00:00Z"));
    const { env } = database(JSON.stringify({ ...snapshot(), state: "killed" }));
    await clearQuotaSnapshot(env);
    await expect(getQuotaSnapshot(env)).resolves.toMatchObject({ state: "ok", month: "2026-12", metrics: { storageBytes: { value: 0 } } });
  });
});
