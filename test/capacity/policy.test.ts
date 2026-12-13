import { expect, test } from "vitest";
import { capacityPolicy } from "../../src/capacity/policy";

const now = 10_000_000;
const sample = (percent: number) => ({ bytes: percent * 100_000_000, observedAt: now });

test("80%で開始し70%まで継続、90%以上では5分ごとに回収する", () => {
  expect(capacityPolicy(false, sample(79), now).pressure).toBe(false);
  expect(capacityPolicy(false, sample(80), now)).toEqual({ pressure: true, intervalMs: 900_000, targetBytes: 1e9 });
  expect(capacityPolicy(true, sample(75), now).targetBytes).toBe(5e8);
  expect(capacityPolicy(true, sample(70), now)).toEqual({ pressure: false, intervalMs: 3_600_000, targetBytes: 0 });
  expect(capacityPolicy(false, sample(90), now).intervalMs).toBe(300_000);
});

test("欠測・不正・古い値では追加解除せず前回の状態を維持する", () => {
  for (const value of [undefined, sample(-1), sample(NaN), sample(Infinity),
    { ...sample(95), observedAt: now - 3_600_001 }, { ...sample(95), observedAt: now + 1 }]) {
    expect(capacityPolicy(true, value, now)).toEqual({ pressure: true, intervalMs: 3_600_000, targetBytes: 0 });
  }
});
