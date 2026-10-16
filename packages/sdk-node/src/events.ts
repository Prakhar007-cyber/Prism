/**
 * sdk-node/events.ts - client-side event batching.
 *
 * Events are buffered in memory and sent in one POST /v1/events when any of these happens:
 *   - the buffer reaches `maxBatch` events,
 *   - every `flushIntervalMs`,
 *   - the client is closed (shutdown flush).
 * If a send fails (network error, 5xx, or 429 backpressure) the events go back to the front of
 * the buffer and are retried on the next flush. A 429's Retry-After pauses sending. The buffer is
 * capped, and the oldest events are dropped first, so an outage cannot exhaust memory.
 */
import { randomUUID } from 'node:crypto';

export type SdkEvent = { id: string; type: string; ts: string } & Record<string, unknown>;

export interface EventQueueOptions {
  baseUrl: string;
  sdkKey: string;
  flushIntervalMs: number;
  maxBatch: number;
  maxBuffer?: number;
  fetchImpl?: typeof fetch;
}

export class EventQueue {
  private buffer: SdkEvent[] = [];
  private timer: NodeJS.Timeout;
  private pausedUntil = 0;
  private flushing: Promise<void> | null = null;
  public dropped = 0;
  public sent = 0;

  constructor(private opts: EventQueueOptions) {
    this.timer = setInterval(() => void this.flush(), opts.flushIntervalMs);
    this.timer.unref(); // never keep the host process alive just to flush
  }

  push(event: Omit<SdkEvent, 'id' | 'ts'> & { ts?: string }): void {
    this.buffer.push({ id: randomUUID(), ts: new Date().toISOString(), ...event } as SdkEvent);
    const max = this.opts.maxBuffer ?? 10_000;
    if (this.buffer.length > max) {
      this.dropped += this.buffer.length - max;
      this.buffer.splice(0, this.buffer.length - max);
    }
    if (this.buffer.length >= this.opts.maxBatch) void this.flush();
  }

  get pending(): number {
    return this.buffer.length;
  }

  /** Sends everything buffered, in batches. Concurrent calls share one in-flight flush. */
  flush(): Promise<void> {
    if (!this.flushing) this.flushing = this.drain().finally(() => (this.flushing = null));
    return this.flushing;
  }

  private async drain(): Promise<void> {
    while (this.buffer.length > 0 && Date.now() >= this.pausedUntil) {
      const batch = this.buffer.splice(0, this.opts.maxBatch);
      try {
        const res = await (this.opts.fetchImpl ?? fetch)(`${this.opts.baseUrl}/v1/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.sdkKey}` },
          body: JSON.stringify({ events: batch }),
        });
        if (res.status === 429 || res.status >= 500) {
          const retryAfter = Number(res.headers.get('retry-after') ?? 1);
          this.pausedUntil = Date.now() + retryAfter * 1000;
          this.buffer.unshift(...batch);
          return;
        }
        // 4xx other than 429 means the batch itself is bad; retrying would never succeed.
        if (res.ok) this.sent += batch.length;
        else this.dropped += batch.length;
      } catch {
        this.buffer.unshift(...batch);
        return;
      }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.pausedUntil = 0;
    await this.flush();
  }
}
