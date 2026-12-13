import { R2_FREE_TIER } from "../quota/limits";

export type StorageSample = { bytes: number; observedAt: number };
const HOUR = 3_600_000;

export function isFresh(sample: StorageSample | undefined, now: number): sample is StorageSample {
  return !!sample && Number.isSafeInteger(sample.bytes) && sample.bytes >= 0 &&
    Number.isFinite(sample.observedAt) && sample.observedAt <= now && now - sample.observedAt <= HOUR;
}

export function capacityPolicy(previousPressure: boolean, sample: StorageSample | undefined, now: number) {
  if (!isFresh(sample, now)) {
    return { pressure: previousPressure, intervalMs: HOUR, targetBytes: 0 };
  }
  const limit = R2_FREE_TIER.storageBytes;
  const goal = limit * 0.7;
  const pressure = previousPressure ? sample.bytes > goal : sample.bytes >= limit * 0.8;
  return {
    pressure,
    intervalMs: !pressure ? HOUR : sample.bytes >= limit * 0.9 ? 300_000 : 900_000,
    targetBytes: pressure ? sample.bytes - goal : 0,
  };
}
