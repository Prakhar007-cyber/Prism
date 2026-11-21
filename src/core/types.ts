/**
 * core/types.ts - the shape of a config document, as Zod schemas plus inferred TypeScript types.
 *
 * A ConfigDoc is everything needed to evaluate any flag in one environment at one version:
 * flags, segments, and running experiments. It is plain JSON, so it can be stored in Postgres,
 * cached in Redis, streamed to SDKs, and re-evaluated years later (time-travel).
 *
 * This file is shared by the server and the Node SDK; it must not import server code.
 */
import { z } from 'zod';

const key = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/, 'letters, digits, _ . : - only');

export const OPERATORS = ['eq', 'neq', 'in', 'contains', 'startsWith', 'gt', 'lt', 'semverGt', 'regex'] as const;
export type Operator = (typeof OPERATORS)[number];

export type Condition =
  | { attribute: string; op: Operator; values: unknown[]; negate?: boolean }
  | { segment: string; negate?: boolean }
  | { all: Condition[] }
  | { any: Condition[] };

export const conditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.object({
      attribute: z.string().min(1),
      op: z.enum(OPERATORS),
      values: z.array(z.unknown()).min(1),
      negate: z.boolean().optional(),
    }),
    z.object({ segment: key, negate: z.boolean().optional() }),
    z.object({ all: z.array(conditionSchema) }),
    z.object({ any: z.array(conditionSchema) }),
  ]),
);

/** Weights are in basis points (1/100 of a percent) and must sum to exactly 10000. */
export const weightedSchema = z
  .array(z.object({ variation: z.string(), weight: z.number().int().min(0).max(10000) }))
  .min(1)
  .refine((ws) => ws.reduce((s, w) => s + w.weight, 0) === 10000, 'weights must sum to 10000');

export const serveSchema = z.union([z.object({ variation: z.string() }), z.object({ rollout: weightedSchema })]);
export type Serve = z.infer<typeof serveSchema>;

export const ruleSchema = z.object({
  id: z.string().min(1),
  description: z.string().optional(),
  condition: conditionSchema,
  serve: serveSchema,
});
export type Rule = z.infer<typeof ruleSchema>;

export const flagSchema = z.object({
  key,
  type: z.enum(['boolean', 'string', 'json']),
  variations: z.array(z.object({ key: z.string().min(1), value: z.unknown() })).min(1),
  enabled: z.boolean(),
  killSwitch: z.boolean().default(false),
  offVariation: z.string(),
  salt: z.string().min(1),
  overrides: z.record(z.string()).default({}),
  prerequisites: z.array(z.object({ flagKey: key, variation: z.string() })).default([]),
  rules: z.array(ruleSchema).default([]),
  fallthrough: serveSchema,
});
export type FlagConfig = z.infer<typeof flagSchema>;

export const segmentSchema = z.object({
  key,
  included: z.array(z.string()).default([]),
  excluded: z.array(z.string()).default([]),
  condition: conditionSchema.optional(),
});
export type Segment = z.infer<typeof segmentSchema>;

/** Evaluation-relevant part of a RUNNING experiment (metadata such as metrics lives in Postgres). */
export const experimentConfigSchema = z.object({
  key,
  flagKey: key,
  salt: z.string().min(1),
  unit: z.enum(['user', 'org', 'device']),
  // The experiment owns layer buckets [start, end): that is its traffic allocation.
  layer: z.object({
    key,
    salt: z.string().min(1),
    start: z.number().int().min(0),
    end: z.number().int().max(10000),
  }),
  variants: weightedSchema,
});
export type ExperimentConfig = z.infer<typeof experimentConfigSchema>;

export const configDocSchema = z.object({
  flags: z.record(flagSchema),
  segments: z.record(segmentSchema),
  experiments: z.record(experimentConfigSchema),
});
export type ConfigDoc = z.infer<typeof configDocSchema>;

/** A draft: entries set to null are deletions. Applied on top of the current version at publish. */
export const changeSetSchema = z.object({
  flags: z.record(flagSchema.nullable()).optional(),
  segments: z.record(segmentSchema.nullable()).optional(),
  experiments: z.record(experimentConfigSchema.nullable()).optional(),
});
export type ChangeSet = z.infer<typeof changeSetSchema>;

export const contextSchema = z.object({
  key: z.string().min(1).max(256),
  attributes: z.record(z.unknown()).default({}),
});
export type EvalContext = { key: string; attributes?: Record<string, unknown> };

export type ReasonKind =
  | 'FLAG_NOT_FOUND'
  | 'KILL_SWITCH'
  | 'OFF'
  | 'OVERRIDE'
  | 'PREREQUISITE_FAILED'
  | 'RULE_MATCH'
  | 'EXPERIMENT'
  | 'FALLTHROUGH'
  | 'ERROR';

export interface EvalResult {
  flagKey: string;
  variation: string | null;
  value: unknown;
  reason: { kind: ReasonKind; ruleId?: string; ruleIndex?: number; prerequisite?: string };
  /** Bucket (0-9999) used for a rollout or experiment split, when one was computed. */
  bucket?: number;
  experiment?: { key: string; unit: string; unitKey: string; layerBucket: number };
  /** Step-by-step explanation; only filled when evaluation runs with explain=true. */
  trail?: string[];
}

export function emptyDoc(): ConfigDoc {
  return { flags: {}, segments: {}, experiments: {} };
}
