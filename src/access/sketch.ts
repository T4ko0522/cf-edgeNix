export const WIDTH = 2048;
export const DEPTH = 4;

/** 行ごとに seed を変え、32 bit の avalanche hash からセルを選ぶ。 */
export function columns(key: string): number[] {
  return Array.from({ length: DEPTH }, (_, row) => {
    let hash = (0x811c9dc5 ^ Math.imul(row + 1, 0x9e3779b9)) >>> 0;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
    hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
    hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
    return (hash ^ (hash >>> 16)) & (WIDTH - 1);
  });
}

export class CountMinSketch {
  readonly cells = new Float64Array(WIDTH * DEPTH);

  add(key: string, count: number): void {
    columns(key).forEach((column, row) => { this.cells[row * WIDTH + column]! += count; });
  }

  estimate(key: string): number {
    return Math.min(...columns(key).map((column, row) => this.cells[row * WIDTH + column]!));
  }
}
