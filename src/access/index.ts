import { columns, CountMinSketch, DEPTH, WIDTH } from "./sketch";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const RETENTION_HOURS = 7 * 24;
const FLUSH_MS = 60_000;
const FLUSH_SAMPLES = 50;

type Cell = { hour: number; row: number; column: number; hits: number; lastSeen: number };
type Buffer = { cells: Map<string, Cell>; samples: number; flushedAt?: number };
const buffers = new WeakMap<D1Database, Buffer>();

/** 補助統計の失敗を配信へ伝えず、isolate 内で集約した差分だけを加算する。 */
export function recordAccess(db: D1Database, ctx: ExecutionContext, key: string, rate: number): void {
  let buffer = buffers.get(db);
  if (!buffer) {
    buffer = { cells: new Map(), samples: 0 };
    buffers.set(db, buffer);
  }
  const now = Date.now();
  if (rate > 0 && rate <= 1 && Math.random() < rate) {
    const hour = Math.floor(now / HOUR_MS);
    columns(key).forEach((column, row) => {
      const id = `${hour}/${row}/${column}`;
      const cell = buffer.cells.get(id);
      if (cell) { cell.hits += 1 / rate; cell.lastSeen = now; }
      else buffer.cells.set(id, { hour, row, column, hits: 1 / rate, lastSeen: now });
    });
    buffer.samples++;
  }
  if (buffer.samples > 0 && (buffer.flushedAt === undefined || buffer.samples >= FLUSH_SAMPLES || now - buffer.flushedAt >= FLUSH_MS)) {
    const cells = [...buffer.cells.values()];
    buffer.cells.clear();
    buffer.samples = 0;
    buffer.flushedAt = now;
    ctx.waitUntil(writeCells(db, cells).catch((error: unknown) => {
      console.warn("[access] statistics write failed", error);
    }));
  }
}

async function writeCells(db: D1Database, cells: Cell[]): Promise<void> {
  // 最大 200 セルを一括加算し、サンプル数にかかわらず 1 回の SQL に収める。
  await db.prepare(`
    INSERT INTO access_cells (hour_bucket, row_idx, col_idx, weighted_hits, last_seen)
    SELECT value ->> '$.hour', value ->> '$.row', value ->> '$.column',
      value ->> '$.hits', value ->> '$.lastSeen'
    FROM json_each(?) WHERE true
    ON CONFLICT(hour_bucket, row_idx, col_idx) DO UPDATE SET
      weighted_hits = access_cells.weighted_hits + excluded.weighted_hits,
      last_seen = max(access_cells.last_seen, excluded.last_seen)
  `).bind(JSON.stringify(cells)).run();
}

/** 7日分をSQLで集約し、最大8192セルだけを転送する。頻度の半減期は24時間。 */
export async function loadAccess(db: D1Database, nowMs: number): Promise<(key: string) => { frequency: number; recency: number }> {
  const currentHour = Math.floor(nowMs / HOUR_MS);
  const rows = await db.prepare(`
    SELECT row_idx, col_idx,
      sum(weighted_hits / (1 << CAST((? - hour_bucket) / 24 AS INTEGER))) AS frequency,
      max(last_seen) AS last_seen
    FROM access_cells WHERE hour_bucket >= ? AND hour_bucket <= ?
    GROUP BY row_idx, col_idx
  `).bind(currentHour, currentHour - RETENTION_HOURS + 1, currentHour)
    .all<{ row_idx: number; col_idx: number; frequency: number; last_seen: number }>();
  const frequency = new CountMinSketch();
  const lastSeen = new Float64Array(WIDTH * DEPTH);
  for (const row of rows.results) {
    const index = row.row_idx * WIDTH + row.col_idx;
    frequency.cells[index] = row.frequency;
    lastSeen[index] = row.last_seen;
  }
  return (key) => {
    const indexes = columns(key).map((column, row) => row * WIDTH + column);
    const seen = Math.min(...indexes.map((index) => lastSeen[index]!));
    return {
      frequency: frequency.estimate(key),
      recency: seen > 0 ? 2 ** (-Math.max(0, nowMs - seen) / DAY_MS) : 0,
    };
  };
}

export async function pruneAccess(db: D1Database, nowMs: number): Promise<void> {
  await db.prepare("DELETE FROM access_cells WHERE hour_bucket < ?")
    .bind(Math.floor(nowMs / HOUR_MS) - RETENTION_HOURS + 1).run();
}
