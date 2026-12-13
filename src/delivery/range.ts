/** R2 へ渡す range 型（R2Range の subset として明示）。 */
export type R2RangeValue =
  | { offset: number; length?: number }
  | { suffix: number };

export type ParsedRange =
  | { kind: "range"; range: R2RangeValue }
  | { kind: "unsatisfiable" }
  | { kind: "ignore" };

/** range と total size から { offset, length } に解決する。 */
export function resolveRange(range: R2RangeValue, size: number): { offset: number; length: number } {
  if ("suffix" in range) {
    const clampedSuffix = Math.min(range.suffix, size);
    const offset = size - clampedSuffix;
    return { offset, length: clampedSuffix };
  }
  const offset = range.offset;
  const length = range.length ?? (size - offset);
  return { offset, length };
}

/**
 * Range ヘッダを解析して ParsedRange を返す純粋関数（export・単体テスト対象）。
 *
 * - `bytes=start-end`  → { kind:"range", range:{ offset, length } }
 * - `bytes=start-`     → { kind:"range", range:{ offset } }
 * - `bytes=-suffix`    → { kind:"range", range:{ suffix } }
 * - 解析不能（形式不正）→ { kind:"ignore" }（full 200 フォールバック）
 * - 範囲外（start >= size 等）→ { kind:"unsatisfiable" }（416）
 *   ※ size が指定されている場合のみ satisfiable 判定を行う。
 */
export function parseSingleRange(header: string, size?: number): ParsedRange {
  const parsed = parseRangeSpec(header);
  if (parsed.kind !== "range" || size === undefined) return parsed;
  return fits(parsed.range, size) ? parsed : { kind: "unsatisfiable" };
}

export function fits(range: R2RangeValue, size: number): boolean {
  if ("suffix" in range) return size > 0;
  return range.offset < size && (range.length === undefined || range.length <= size - range.offset);
}

function parseRangeSpec(header: string): ParsedRange {
  if (!header.startsWith("bytes=")) return { kind: "ignore" };

  const spec = header.slice("bytes=".length);

  // bytes=-suffix
  if (spec.startsWith("-")) {
    const suffixStr = spec.slice(1);
    if (suffixStr === "") return { kind: "ignore" };
    // 数字のみ受け付ける（小数・非数値は ignore）。
    if (!/^\d+$/.test(suffixStr)) return { kind: "ignore" };
    const suffix = Number(suffixStr);
    if (suffix <= 0) return { kind: "ignore" };
    // Number.MAX_SAFE_INTEGER 超は ignore（修正14）。
    if (suffix > Number.MAX_SAFE_INTEGER) return { kind: "ignore" };
    // suffix が size 以上の場合は全体（unsatisfiable にはしない・RFC 7233 §2.1 でクランプ許容）。
    // handleNar 側で resolveRange によりクランプする。
    return { kind: "range", range: { suffix } };
  }

  // 複数 range（カンマ区切り）は ignore（full 200 フォールバック）（修正14）。
  if (spec.includes(",")) return { kind: "ignore" };

  const dashIdx = spec.indexOf("-");
  if (dashIdx === -1) return { kind: "ignore" };

  const startStr = spec.slice(0, dashIdx);
  const endStr = spec.slice(dashIdx + 1);

  if (startStr === "") return { kind: "ignore" };

  // 数字のみ受け付ける。
  if (!/^\d+$/.test(startStr)) return { kind: "ignore" };
  const start = Number(startStr);
  // Number.MAX_SAFE_INTEGER 超は ignore（修正14）。
  if (start > Number.MAX_SAFE_INTEGER) return { kind: "ignore" };

  // bytes=start-  (open end)
  if (endStr === "") {
    return { kind: "range", range: { offset: start } };
  }

  // bytes=start-end
  if (!/^\d+$/.test(endStr)) return { kind: "ignore" };
  const end = Number(endStr);
  // Number.MAX_SAFE_INTEGER 超は ignore（修正14）。
  if (end > Number.MAX_SAFE_INTEGER) return { kind: "ignore" };
  if (start > end) return { kind: "ignore" };

  return { kind: "range", range: { offset: start, length: end - start + 1 } };
}
