/** Content-addressed NAR のサイズのみを isolate 内で保持する LRU。 */
const MAX_ENTRIES = 512;

/** 挿入順 Map を使った素朴な LRU。 */
const store = new Map<string, number>();

export function get(key: string): number | undefined {
  const hit = store.get(key);
  if (hit === undefined) return undefined;
  // touch: 末尾へ移動して LRU を維持。
  store.delete(key);
  store.set(key, hit);
  return hit;
}

export function set(key: string, value: number): void {
  if (store.has(key)) store.delete(key);
  store.set(key, value);
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}
