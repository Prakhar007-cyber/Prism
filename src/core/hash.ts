/**
 * core/hash.ts - deterministic bucketing.
 *
 *   bucket = parseInt(first 8 hex chars of SHA-256(key + ":" + salt + ":" + unitKey), 16) mod 10000
 *
 * Why this works:
 * - SHA-256 output is (for our purposes) uniformly distributed, so buckets are uniform over 0..9999.
 * - It is deterministic: the same (flag, salt, user) gives the same bucket on every server, every
 *   SDK, in every language, forever. No assignment table is needed.
 * - Different flags/experiments use different keys and salts, so a user's bucket in one flag says
 *   nothing about their bucket in another (independent assignments).
 * - 8 hex chars = 32 bits (0..4294967295). Taking that mod 10000 has a tiny bias (~0.0002%)
 *   because 2^32 is not a multiple of 10000; it is far below anything an experiment can detect.
 *
 * Full spec and test vectors for other-language SDKs: docs/BUCKETING.md.
 */
import { createHash } from 'node:crypto';
import type { Serve } from './types';

export const BUCKETS = 10000;

export function bucket(key: string, salt: string, unitKey: string): number {
  const hex = createHash('sha256').update(`${key}:${salt}:${unitKey}`).digest('hex');
  return parseInt(hex.slice(0, 8), 16) % BUCKETS;
}

/**
 * Maps a bucket to a variation by walking the weights in order and summing them:
 * weights [on:2000, off:8000] give on = buckets 0..1999, off = 2000..9999.
 *
 * Monotonic ramps: because ranges are laid out in list order starting at 0, raising the FIRST
 * variation's weight only extends its range upward. Every bucket that was already "on" stays "on",
 * so ramping 10% -> 20% only adds users. (Reordering the list or changing the salt breaks this,
 * and the simulator warns about it.)
 */
export function pickWeighted(weights: { variation: string; weight: number }[], b: number): string {
  let upper = 0;
  for (const w of weights) {
    upper += w.weight;
    if (b < upper) return w.variation;
  }
  // Unreachable when weights sum to 10000 (validated); fall back to the last entry defensively.
  return weights[weights.length - 1].variation;
}

/** Resolves a Serve to a variation. Fixed variations need no bucket. */
export function resolveServe(
  serve: Serve,
  flagKey: string,
  salt: string,
  unitKey: string,
): { variation: string; bucket?: number } {
  if ('variation' in serve) return { variation: serve.variation };
  const b = bucket(flagKey, salt, unitKey);
  return { variation: pickWeighted(serve.rollout, b), bucket: b };
}
