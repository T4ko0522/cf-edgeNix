export type EvictionCandidates = {
  deadBytes: number;
  builds: Array<{ id: string; host: string; generation: number }>;
  objects: Array<{ key: string; bytes: number; owners: string[]; hashes: string[]; buildCount: number }>;
};

type Access = (key: string) => { frequency: number; recency: number };
type Score = { bytes: number; loss: number };
type Choice = Score & { mask: bigint; count: number };
type Plan = { buildIds: string[]; reclaimableBytes: number; budgetExceeded?: true };
const MAX_SEARCH_WORK = 250_000;
const MAX_COMBINATIONS = 4096;
const BEAM_WIDTH = 128;

/** 保持候補はホストごとに古い順に解除し、共有NARの実解放量で比較する。 */
export function selectEvictions(
  candidates: EvictionCandidates,
  targetBytes: number,
  access: Access,
): Plan {
  const deadBytes = positive(candidates.deadBytes);
  if (deadBytes >= targetBytes) return { buildIds: [], reclaimableBytes: deadBytes };

  const groups = new Map<string, EvictionCandidates["builds"]>();
  for (const build of candidates.builds) {
    const group = groups.get(build.host) ?? [];
    group.push(build);
    groups.set(build.host, group);
  }
  const hosts = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([, builds]) =>
    builds.sort((a, b) => b.generation - a.generation || a.id.localeCompare(b.id)));
  const objects = [...new Map(candidates.objects.map((object) => [object.key, object])).values()];
  const observations = objects.map((object) => {
    const samples = [object.key, ...object.hashes.map((hash) => `${hash}.narinfo`)].map(access);
    return {
      frequency: Math.max(0, ...samples.map((sample) => positive(sample.frequency))),
      recency: Math.min(1, Math.max(0, ...samples.map((sample) => positive(sample.recency)))),
    };
  });
  const maxFrequency = Math.max(1, ...observations.map((sample) => sample.frequency));
  const maxBuildCount = Math.max(1, ...objects.map((object) => positive(object.buildCount)));
  const values = observations.map((sample, index) =>
    0.4 * sample.recency + 0.35 * sample.frequency / maxFrequency +
    0.25 * positive(objects[index]?.buildCount ?? 0) / maxBuildCount);

  // 探索順で最後の owner に集約する。その build を追加した時だけ全参照の解除を判定できる。
  const ordered = hosts.flat().map(({ id }, i) => ({
    id, bit: 1n << BigInt(i), bytes: 0, loss: 0, shared: new Map<bigint, Score>(),
  }));
  const byId = new Map(ordered.map(build => [build.id, build]));
  let required = 0n;
  let totalBytes = deadBytes;
  let totalLoss = 0;
  for (const [index, object] of objects.entries()) {
    const bytes = positive(object.bytes);
    if (!bytes || !object.owners.length) continue;
    let mask = 0n;
    let last;
    for (const id of object.owners) {
      const owner = byId.get(id);
      if (!owner) {
        last = undefined;
        break;
      }
      mask |= owner.bit;
      if (!last || last.bit < owner.bit) last = owner;
    }
    if (!last) continue;
    const loss = values[index]!;
    required |= mask;
    totalBytes += bytes;
    totalLoss += loss;
    if (mask === last.bit) {
      last.bytes += bytes;
      last.loss += loss;
    } else {
      const score = last.shared.get(mask) ?? { bytes: 0, loss: 0 };
      score.bytes += bytes;
      score.loss += loss;
      last.shared.set(mask, score);
    }
  }

  const compare = (a: Choice, b: Choice): number => {
    const aFits = a.bytes >= targetBytes;
    const bFits = b.bytes >= targetBytes;
    if (aFits !== bFits) return aFits ? -1 : 1;
    if (!aFits && a.bytes !== b.bytes) return b.bytes - a.bytes;
    return a.count - b.count || a.loss - b.loss || a.bytes - b.bytes;
  };

  const combinations = hosts.reduce((count, builds) => Math.min(MAX_COMBINATIONS + 1, count * (builds.length + 1)), 1);
  let choices: Choice[] = [{ mask: 0n, count: 0, bytes: deadBytes, loss: 0 }];
  let remaining = MAX_SEARCH_WORK;
  let maximalMask = 0n;
  let maximalCount = 0;
  for (const builds of hosts) {
    const steps = builds.map(build => byId.get(build.id)!);
    // 候補の追加と共有参照の判定をホスト単位で先払いする。全探索にも同じ上限を適用。
    remaining -= choices.length * steps.reduce((cost, step) => cost + 1 + step.shared.size, 0);
    if (remaining < 0) return { buildIds: [], reclaimableBytes: deadBytes, budgetExceeded: true };

    const next = [...choices];
    for (const choice of choices) {
      let { mask, count, bytes, loss } = choice;
      for (const step of steps) {
        mask |= step.bit;
        count++;
        bytes += step.bytes;
        loss += step.loss;
        for (const [owners, score] of step.shared) {
          if ((mask & owners) !== owners) continue;
          bytes += score.bytes;
          loss += score.loss;
        }
        next.push({ mask, count, bytes, loss });
      }
    }
    choices = combinations > MAX_COMBINATIONS ? next.sort(compare).slice(0, BEAM_WIDTH) : next;

    // ビームから落ちても最大回収案を残す。各ホストで必要な最新の owner まで解除する。
    let needed = false;
    for (const step of steps.reverse()) {
      needed ||= (required & step.bit) !== 0n;
      if (needed) {
        maximalMask |= step.bit;
        maximalCount++;
      }
    }
  }
  choices.push({ mask: maximalMask, count: maximalCount, bytes: totalBytes, loss: totalLoss });
  const best = choices.reduce((a, b) => compare(a, b) <= 0 ? a : b);
  const buildIds = ordered.filter(build => (best.mask & build.bit) !== 0n).map(build => build.id);
  return { buildIds, reclaimableBytes: best.bytes };
}

function positive(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}
