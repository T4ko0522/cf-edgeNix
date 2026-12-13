export type EvictionCandidates = {
  deadBytes: number;
  builds: Array<{ id: string; host: string; generation: number }>;
  objects: Array<{ key: string; bytes: number; owners: string[]; hashes: string[]; buildCount: number }>;
};

type Access = (key: string) => { frequency: number; recency: number };
type Choice = { buildIds: string[]; reclaimableBytes: number; loss: number };
const MAX_COMBINATIONS = 4096;
const BEAM_WIDTH = 128;

/** 保持候補はホストごとに古い順に解除し、共有NARの実解放量で比較する。 */
export function selectEvictions(
  candidates: EvictionCandidates,
  targetBytes: number,
  access: Access,
): { buildIds: string[]; reclaimableBytes: number } {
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

  const evaluate = (buildIds: string[]): Choice => {
    const removed = new Set(buildIds);
    let reclaimableBytes = deadBytes;
    let loss = 0;
    objects.forEach((object, index) => {
      if (object.owners.length > 0 && object.owners.every((owner) => removed.has(owner))) {
        reclaimableBytes += positive(object.bytes);
        loss += values[index] ?? 0;
      }
    });
    return { buildIds, reclaimableBytes, loss };
  };

  const compare = (a: Choice, b: Choice): number => {
    const aFits = a.reclaimableBytes >= targetBytes;
    const bFits = b.reclaimableBytes >= targetBytes;
    if (aFits !== bFits) return aFits ? -1 : 1;
    if (!aFits && a.reclaimableBytes !== b.reclaimableBytes) return b.reclaimableBytes - a.reclaimableBytes;
    return a.buildIds.length - b.buildIds.length || a.loss - b.loss ||
      a.reclaimableBytes - b.reclaimableBytes || a.buildIds.join("\n").localeCompare(b.buildIds.join("\n"));
  };

  const combinations = hosts.reduce((count, builds) => Math.min(MAX_COMBINATIONS + 1, count * (builds.length + 1)), 1);
  let choices = [evaluate([])];
  for (const builds of hosts) {
    const prefixes = Array.from({ length: builds.length + 1 }, (_, count) => builds.slice(0, count).map((build) => build.id));
    choices = choices.flatMap((choice) => prefixes.map((prefix) => evaluate([...choice.buildIds, ...prefix])));
    if (combinations > MAX_COMBINATIONS) choices = choices.sort(compare).slice(0, BEAM_WIDTH);
  }

  // 探索を制限した場合も全候補の解放量を確認し、不要な世代解除を取り除く。
  let maximal = evaluate(hosts.flatMap((builds) => builds.map((build) => build.id)));
  for (const builds of hosts) {
    for (const build of [...builds].reverse()) {
      const trimmed = evaluate(maximal.buildIds.filter((id) => id !== build.id));
      if (trimmed.reclaimableBytes !== maximal.reclaimableBytes) break;
      maximal = trimmed;
    }
  }
  choices.push(maximal);
  const best = choices.sort(compare)[0];
  return best ? { buildIds: best.buildIds, reclaimableBytes: best.reclaimableBytes } : { buildIds: [], reclaimableBytes: deadBytes };
}

function positive(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}
