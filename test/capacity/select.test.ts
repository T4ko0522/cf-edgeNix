import { describe, expect, test } from "vitest";
import { selectEvictions } from "../../src/capacity/select";

const cold = () => ({ frequency: 0, recency: 0 });
const build = (id: string, host = id, generation = 3) => ({ id, host, generation });
const object = (key: string, bytes: number, owners: string[], hashes: string[] = []) =>
  ({ key, bytes, owners, hashes, buildCount: 1 });

describe("capacity eviction selection", () => {
  test("既に不要な容量で足りると保持世代を解除しない", () => {
    expect(selectEvictions({ deadBytes: 100, builds: [build("a")], objects: [object("nar/a", 20, ["a"])] }, 80, cold))
      .toEqual({ buildIds: [], reclaimableBytes: 100 });
  });

  test("共有NARは最後の保持参照を外したときだけ数える", () => {
    const candidates = { deadBytes: 10, builds: [build("a"), build("b")], objects: [object("nar/shared", 90, ["a", "b"])] };
    expect(selectEvictions(candidates, 100, cold)).toEqual({ buildIds: ["a", "b"], reclaimableBytes: 100 });
  });

  test("同じホストは古い世代から外す", () => {
    const candidates = { deadBytes: 0, builds: [build("newer", "host", 3), build("older", "host", 4)],
      objects: [object("nar/newer", 100, ["newer"])] };
    expect(selectEvictions(candidates, 100, cold)).toEqual({ buildIds: ["older", "newer"], reclaimableBytes: 100 });
  });

  test("目標を満たす組合せでは解除する世代数を最小にする", () => {
    const candidates = { deadBytes: 0, builds: [build("a"), build("b"), build("c")], objects: [
      object("nar/a", 100, ["a"]), object("nar/shared", 80, ["b", "c"]),
    ] };
    expect(selectEvictions(candidates, 80, cold).buildIds).toEqual(["a"]);
  });

  test("同数なら実際に失うアクセス価値が低い候補を優先する", () => {
    const candidates = { deadBytes: 0, builds: [build("hot"), build("cold")], objects: [
      object("nar/hot", 100, ["hot"]), object("nar/cold", 100, ["cold"]),
    ] };
    const access = (key: string) => ({ frequency: key === "nar/hot" ? 100 : 0, recency: key === "nar/hot" ? 1 : 0 });
    expect(selectEvictions(candidates, 100, access).buildIds).toEqual(["cold"]);
  });

  test("narinfoへのアクセスも保持価値に反映する", () => {
    const candidates = { deadBytes: 0, builds: [build("a"), build("b")], objects: [
      object("nar/a", 100, ["a"], ["hash-a"]), object("nar/b", 100, ["b"]),
    ] };
    expect(selectEvictions(candidates, 100, (key) => ({ frequency: key === "hash-a.narinfo" ? 10 : 0, recency: 0 })).buildIds).toEqual(["b"]);
  });

  test("同じ価値なら必要量を超える削除を抑える", () => {
    const candidates = { deadBytes: 0, builds: [build("a"), build("b")], objects: [
      object("nar/a", 200, ["a"]), object("nar/b", 110, ["b"]),
    ] };
    expect(selectEvictions(candidates, 100, cold)).toEqual({ buildIds: ["b"], reclaimableBytes: 110 });
  });

  test("目標達成できなければ最大回収し、容量を増やさない解除を避ける", () => {
    const candidates = { deadBytes: 10, builds: [build("a"), build("unused")], objects: [object("nar/a", 20, ["a"])] };
    expect(selectEvictions(candidates, 100, cold)).toEqual({ buildIds: ["a"], reclaimableBytes: 30 });
  });

  test("候補外の保護参照があればそのNARは回収できない", () => {
    const candidates = { deadBytes: 0, builds: [build("a")], objects: [object("nar/a", 100, ["a", "protected"])] };
    expect(selectEvictions(candidates, 100, cold)).toEqual({ buildIds: [], reclaimableBytes: 0 });
  });

  test("世代をまたいで多く参照されたNARを同条件なら残す", () => {
    const candidates = { deadBytes: 0, builds: [build("a"), build("b")], objects: [
      { ...object("nar/a", 100, ["a"]), buildCount: 20 }, object("nar/b", 100, ["b"]),
    ] };
    expect(selectEvictions(candidates, 100, cold).buildIds).toEqual(["b"]);
  });

  test("探索上限を超えても共有NARの全参照解除を評価する", () => {
    const builds = Array.from({ length: 14 }, (_, index) => build(`host-${index}`));
    const owners = builds.map((item) => item.id);
    const candidates = { deadBytes: 0, builds, objects: [object("nar/shared", 100, owners)] };
    const selected = selectEvictions(candidates, 100, cold);
    expect(new Set(selected.buildIds)).toEqual(new Set(owners));
    expect(selected.reclaimableBytes).toBe(100);
  });

  test("入力データとアクセス統計の欠損で保持対象の参照を壊さない", () => {
    const candidates = { deadBytes: 0, builds: [build("a")], objects: [object("nar/a", 100, ["a", "protected"])] };
    expect(selectEvictions(candidates, 100, () => ({ frequency: Number.NaN, recency: Number.POSITIVE_INFINITY })))
      .toEqual({ buildIds: [], reclaimableBytes: 0 });
  });

  test("同じNARの重複行を解放容量に重複計上しない", () => {
    const entry = object("nar/a", 100, ["a"]);
    const candidates = { deadBytes: 0, builds: [build("a")], objects: [entry, entry] };
    expect(selectEvictions(candidates, 150, cold)).toEqual({ buildIds: ["a"], reclaimableBytes: 100 });
  });

});

test.each([
  { mode: "全探索", hosts: 12, keys: 150 },
  { mode: "ビーム探索", hosts: 14, keys: 2_000 },
])("$mode で共有参照の判定が予算を超えたら部分的な解除案を破棄する", ({ hosts, keys }) => {
  const builds = Array.from({ length: hosts }, (_, i) => build(String(i).padStart(2, "0")));
  const last = builds.at(-1)!;
  const objects = Array.from({ length: keys }, (_, mask) => {
    const owners = builds.slice(0, -1).filter((_, i) => mask & (1 << i)).map(b => b.id);
    return object(`nar/${mask}`, 1, [last.id, ...owners]);
  });
  expect(selectEvictions({ deadBytes: 10, builds, objects }, 100, cold))
    .toEqual({ buildIds: [], reclaimableBytes: 10, budgetExceeded: true });
});

test("333ホスト・1万件の単独参照を予算内で評価し、選択した世代の容量だけを返す", () => {
  const builds = Array.from({ length: 999 }, (_, i) => build(String(i), String(Math.floor(i / 3)), 3 + i % 3));
  const objects = Array.from({ length: 10_000 }, (_, i) => object(`nar/${i}`, 1, [String(i % builds.length)]));
  const result = selectEvictions({ deadBytes: 0, builds, objects }, 5_000, cold);
  const removed = new Set(result.buildIds);
  expect(result.reclaimableBytes).toBeGreaterThanOrEqual(5_000);
  expect(result.reclaimableBytes).toBe(objects.filter(o => removed.has(o.owners[0]!)).length);
  expect(removed.size).toBeLessThan(builds.length);
});
