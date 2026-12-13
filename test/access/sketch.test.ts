import { describe, expect, test } from "vitest";
import { CountMinSketch } from "../../src/access/sketch";

describe("Count-Min Sketch", () => {
  test("観測していないキーは0、同じキーの頻度を加算する", () => {
    const sketch = new CountMinSketch();
    expect(sketch.estimate("nar/a")).toBe(0);
    sketch.add("nar/a", 10);
    sketch.add("nar/a", 100);
    expect(sketch.estimate("nar/a")).toBe(110);
    expect(sketch.estimate("nar/b")).toBe(0);
  });

  test("多数のキーでもセル数が8192を超えず、観測数を過小評価しない", () => {
    const sketch = new CountMinSketch();
    for (let i = 0; i < 10_000; i++) sketch.add(`nar/${i}`, 1);
    expect(sketch.cells.length).toBe(8192);
    for (let i = 0; i < 10_000; i++) expect(sketch.estimate(`nar/${i}`)).toBeGreaterThanOrEqual(1);
  });
});
