import { vi } from "vitest";
import type { Env } from "../../src/types";
import type { QuotaSnapshot } from "../../src/quota/types";

/** D1 I/O を置換し、ガードと定期実行の振る舞いを検証する。 */
export function quotaDatabase(initial: QuotaSnapshot | null = null) {
  let value = initial;
  const first = vi.fn(async () => value === null ? null : { snapshot: JSON.stringify(value) });
  const run = vi.fn(async (json: string) => { value = JSON.parse(json) as QuotaSnapshot; return { success: true }; });
  const prepare = vi.fn(() => ({ first, bind: (json: string) => ({ run: () => run(json) }) }));
  const env: Env = {
    NAR_BUCKET: {} as R2Bucket,
    CONTROL_DB: { prepare } as unknown as D1Database,
  };
  return { env, first, run, prepare, stored: () => value };
}
