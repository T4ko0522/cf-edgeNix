import { handleNar } from "../src/delivery/nar";
import { expect, test, vi } from "vitest";
import worker from "../src/index";
import { handleCacheInfo } from "../src/delivery/cache-info";
import type { Env } from "../src/types";

test("未対応メソッドは quota と R2 を読まずに拒否する", async () => {
  const response = await worker.fetch(
    new Request("https://cache.test/abc.narinfo", { method: "POST" }),
    {} as Env,
    {} as ExecutionContext,
  );
  expect(response.status).toBe(405);
});

test("nix-cache-info が R2 になければ設定した priority を使う", async () => {
  const get = vi.fn(async () => null);
  const response = await handleCacheInfo({
    NAR_BUCKET: { get } as unknown as R2Bucket,
    CACHE_INFO_PRIORITY: "17",
  });
  expect(get).toHaveBeenCalledWith("nix-cache-info");
  expect(await response.text()).toBe("StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 17\n");
});

test("無視する複数 Range は HEAD を省き、GET 1 回で返す", async () => {
  const head = vi.fn(async () => ({ size: 4 }));
  const get = vi.fn(async () => ({ body: "data", size: 4, httpEtag: '"abc"' }));
  const response = await handleNar(
    new Request("https://cache.test/nar/abc.nar", { headers: { range: "bytes=0-1,3-3" } }),
    { NAR_BUCKET: { head, get } as unknown as R2Bucket },
    "abc.nar",
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("data");
  expect(head).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledTimes(1);
});

test("Quota が読めない場合は配信せず、再試行可能な 503 を返す", async () => {
  const get = vi.fn();
  const env = {
    CONTROL_DB: { prepare: () => { throw new Error("D1 unavailable"); } },
    NAR_BUCKET: { get },
  } as unknown as Env;
  const response = await worker.fetch(
    new Request("https://cache.test/abc.narinfo"), env, {} as ExecutionContext,
  );
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("retry-after")).toBe("60");
  expect(get).not.toHaveBeenCalled();
});

test("同時配信する 3 種類のリクエストと後続の配信で Quota の読み取りを共有する", async () => {
  const first = vi.fn(async () => null);
  const get = vi.fn(async () => null);
  const env = {
    CONTROL_DB: { prepare: () => ({ first }) },
    NAR_BUCKET: { get },
  } as unknown as Env;
  const request = (path: string) =>
    worker.fetch(new Request(`https://cache.test/${path}`), env, {} as ExecutionContext);

  const responses = await Promise.all(["nix-cache-info", "abc.narinfo", "nar/abc.nar"].map(request));
  expect(responses.map((response) => response.status)).toEqual([200, 404, 404]);
  expect((await request("def.narinfo")).status).toBe(404);
  expect(first).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(4);
});
