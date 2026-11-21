/**
 * metrics.ts - a tiny Prometheus-style metrics registry (counters + latency summaries).
 *
 * Written by hand instead of using prom-client to keep dependencies minimal. Counters are
 * per-process. renderMetrics() adds a few gauges read live from Redis/Postgres (stream length,
 * dead letters, drift incidents) so `/metrics` shows the whole pipeline's health.
 */
import { pool } from './db';
import { keys, redis } from './redis';

const counters = new Map<string, number>();
const latencies = new Map<string, number[]>();

export function inc(name: string, by = 1): void {
  counters.set(name, (counters.get(name) ?? 0) + by);
}

/** Records a duration in milliseconds; keeps the most recent 2048 samples per name. */
export function observe(name: string, ms: number): void {
  let arr = latencies.get(name);
  if (!arr) latencies.set(name, (arr = []));
  arr.push(ms);
  if (arr.length > 2048) arr.shift();
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export async function renderMetrics(): Promise<string> {
  const lines: string[] = [];
  for (const [name, v] of [...counters].sort()) lines.push(`prism_${name} ${v}`);
  for (const [name, arr] of latencies) {
    const s = [...arr].sort((a, b) => a - b);
    for (const p of [50, 99]) lines.push(`prism_${name}_ms{quantile="0.${p}"} ${percentile(s, p).toFixed(3)}`);
  }
  const [streamLen, deadLen] = await Promise.all([redis.xlen(keys.events), redis.xlen(keys.deadLetter)]);
  lines.push(`prism_event_stream_length ${streamLen}`, `prism_dead_letter_length ${deadLen}`);
  const drift = await pool.query(
    'SELECT COALESCE(SUM(checked),0) AS c, COALESCE(SUM(mismatched),0) AS m FROM drift_checks',
  );
  lines.push(`prism_drift_checks_total ${drift.rows[0].c}`, `prism_drift_mismatches_total ${drift.rows[0].m}`);
  return lines.join('\n') + '\n';
}
