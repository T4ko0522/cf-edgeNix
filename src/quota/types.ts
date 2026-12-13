import type { z } from "zod";
import type { QuotaMetricSchema, QuotaSnapshotSchema, QuotaStateSchema } from "./schema";

export type QuotaState = z.infer<typeof QuotaStateSchema>;
export type QuotaMetric = z.infer<typeof QuotaMetricSchema>;
export type QuotaSnapshot = z.infer<typeof QuotaSnapshotSchema>;
