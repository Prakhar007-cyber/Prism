/**
 * sdk-node/index.ts - the Prism Node.js SDK.
 *
 * Hot path: `variation()` evaluates flags LOCALLY against an in-memory config snapshot, using the
 * same reference engine as the server (src/core). No network call happens per evaluation.
 *
 * Getting a snapshot, in order of preference:
 *   1. `bootstrap` option (e.g. rendered into the page or shipped with a deploy)
 *   2. GET /v1/config at init()
 *   3. the last snapshot saved on disk (`snapshotPath`) if the server is unreachable (offline fallback)
 * After that, SSE streaming (plus slow polling as a safety net) keeps the snapshot fresh, and each
 * new snapshot is saved to disk for the next cold start.
 *
 * Events: exposures are tracked automatically (deduplicated per user/flag/variation in this process),
 * conversions via track(). A small random sample of evaluations is also sent as `eval_sample`
 * events so the server can audit SDK/server drift (feature C).
 */
import fs from 'node:fs';
import { compile, evaluate, type Compiled } from '../../../src/core/evaluate';
import type { EvalContext, EvalResult } from '../../../src/core/types';
import { EventQueue } from './events';
import { ConfigUpdater, fetchSnapshot, type Snapshot } from './stream';

export type { Snapshot } from './stream';

export interface PrismOptions {
  baseUrl: string;
  sdkKey: string;
  streaming?: boolean;
  pollIntervalMs?: number;
  bootstrap?: Snapshot;
  snapshotPath?: string;
  flushIntervalMs?: number;
  maxBatch?: number;
  /** Fraction of evaluations sent for drift auditing. Default 0.001 (0.1%). */
  auditSampleRate?: number;
  sdkName?: string;
  /** Test hook: replace the evaluator (used to simulate a buggy SDK build in drift tests). */
  evaluator?: (c: Compiled, flagKey: string, ctx: EvalContext) => EvalResult;
}

export class PrismClient {
  private compiled: Compiled | null = null;
  private updater: ConfigUpdater;
  private events: EventQueue;
  private seenExposures = new Set<string>();
  private listeners: Array<(version: number) => void> = [];
  private evaluator: NonNullable<PrismOptions['evaluator']>;

  constructor(private opts: PrismOptions) {
    this.evaluator = opts.evaluator ?? ((c, f, ctx) => evaluate(c, f, ctx));
    this.events = new EventQueue({
      baseUrl: opts.baseUrl,
      sdkKey: opts.sdkKey,
      flushIntervalMs: opts.flushIntervalMs ?? 5000,
      maxBatch: opts.maxBatch ?? 100,
    });
    this.updater = new ConfigUpdater({
      baseUrl: opts.baseUrl,
      sdkKey: opts.sdkKey,
      streaming: opts.streaming ?? true,
      pollIntervalMs: opts.pollIntervalMs ?? ((opts.streaming ?? true) ? 60_000 : 10_000),
      onSnapshot: (s) => this.apply(s, true),
    });
    if (opts.bootstrap) this.apply(opts.bootstrap, false);
  }

  /** Loads config (network, then disk fallback) and starts live updates. Never throws. */
  async init(): Promise<{ source: 'network' | 'disk' | 'bootstrap' | 'none'; version: number | null }> {
    let source: 'network' | 'disk' | 'bootstrap' | 'none' = this.compiled ? 'bootstrap' : 'none';
    try {
      const r = await fetchSnapshot(this.opts.baseUrl, this.opts.sdkKey);
      if (!r.notModified) this.apply(r.snapshot, true);
      source = 'network';
    } catch {
      if (!this.compiled && this.opts.snapshotPath && fs.existsSync(this.opts.snapshotPath)) {
        this.apply(JSON.parse(fs.readFileSync(this.opts.snapshotPath, 'utf8')) as Snapshot, false);
        source = 'disk';
      }
    }
    this.updater.start();
    return { source, version: this.version };
  }

  get version(): number | null {
    return this.compiled?.version ?? null;
  }

  get streamConnected(): boolean {
    return this.updater.connected;
  }

  onUpdate(cb: (version: number) => void): void {
    this.listeners.push(cb);
  }

  private apply(s: Snapshot, persist: boolean): void {
    if (this.compiled && s.version <= this.compiled.version) return; // stale or duplicate
    this.compiled = compile(s.doc, s.version);
    if (persist && this.opts.snapshotPath) {
      // Write to a temp file then rename, so a crash never leaves a half-written snapshot.
      const tmp = `${this.opts.snapshotPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(s));
      fs.renameSync(tmp, this.opts.snapshotPath);
    }
    for (const l of this.listeners) l(s.version);
  }

  /** Full evaluation result (variation, value, reason, bucket). Tracks the exposure. */
  detail(flagKey: string, ctx: EvalContext): EvalResult {
    if (!this.compiled) {
      return { flagKey, variation: null, value: null, reason: { kind: 'ERROR' } };
    }
    const r = this.evaluator(this.compiled, flagKey, ctx);
    if (r.variation !== null) this.trackExposure(r, ctx);
    const rate = this.opts.auditSampleRate ?? 0.001;
    if (rate > 0 && Math.random() < rate) {
      this.events.push({
        type: 'eval_sample',
        flagKey,
        configVersion: this.compiled.version,
        variation: r.variation,
        bucket: r.bucket ?? null,
        sdk: this.opts.sdkName ?? 'node',
        context: ctx,
      });
    }
    return r;
  }

  /** The flag's value for this context, or `fallback` if the flag is missing or no config is loaded. */
  variation<T>(flagKey: string, ctx: EvalContext, fallback: T): T {
    const r = this.detail(flagKey, ctx);
    return r.variation === null ? fallback : (r.value as T);
  }

  private trackExposure(r: EvalResult, ctx: EvalContext): void {
    const dedupeKey = `${r.flagKey}\u0000${r.variation}\u0000${ctx.key}\u0000${r.experiment?.key ?? ''}`;
    if (this.seenExposures.has(dedupeKey)) return;
    // Simple bound on memory: forget everything after 50k distinct keys. Server-side dedupe
    // (unique index) still guarantees correctness; this only saves bandwidth.
    if (this.seenExposures.size >= 50_000) this.seenExposures.clear();
    this.seenExposures.add(dedupeKey);
    this.events.push({
      type: 'exposure',
      flagKey: r.flagKey,
      variation: r.variation,
      configVersion: this.compiled?.version ?? null,
      experimentKey: r.experiment?.key ?? null,
      unitKey: r.experiment?.unitKey ?? null,
      context: ctx,
    });
  }

  /** Records a conversion (or any custom event) for metrics. */
  track(eventKey: string, ctx: EvalContext, value?: number, type: 'conversion' | 'custom' = 'conversion'): void {
    this.events.push({ type, key: eventKey, value: value ?? null, context: ctx });
  }

  get pendingEvents(): number {
    return this.events.pending;
  }

  /** Events dropped because the buffer overflowed or the server rejected a batch as invalid. */
  get droppedEvents(): number {
    return this.events.dropped;
  }

  flush(): Promise<void> {
    return this.events.flush();
  }

  /** Stops streaming/polling and flushes remaining events. Call on shutdown. */
  async close(): Promise<void> {
    this.updater.stop();
    await this.events.close();
  }
}
