/**
 * sdk-node/stream.ts - keeps the local config snapshot fresh.
 *
 * Primary path: an SSE connection to /v1/stream. The server pushes the full snapshot on connect
 * and after every publish, so updates arrive within milliseconds. If the stream drops, we reconnect
 * with exponential backoff (1 s, 2 s, 4 s ... up to 30 s).
 *
 * Safety net: polling /v1/config with If-None-Match. With streaming on, it runs at a slow interval
 * and catches anything a broken stream missed. With streaming off, it is the only update path.
 * Unchanged config costs one 304 response.
 */
import type { ConfigDoc } from '../../../src/core/types';

export interface Snapshot {
  version: number;
  doc: ConfigDoc;
}

export interface UpdaterOptions {
  baseUrl: string;
  sdkKey: string;
  streaming: boolean;
  pollIntervalMs: number;
  onSnapshot: (s: Snapshot) => void;
  onError?: (err: unknown) => void;
}

export async function fetchSnapshot(baseUrl: string, sdkKey: string, etag?: string, timeoutMs = 5000) {
  const res = await fetch(`${baseUrl}/v1/config`, {
    headers: { authorization: `Bearer ${sdkKey}`, ...(etag ? { 'if-none-match': etag } : {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 304) return { notModified: true as const, etag };
  if (!res.ok) throw new Error(`config fetch failed: HTTP ${res.status}`);
  return {
    notModified: false as const,
    snapshot: (await res.json()) as Snapshot,
    etag: res.headers.get('etag') ?? undefined,
  };
}

export class ConfigUpdater {
  private stopped = false;
  private abort = new AbortController();
  private pollTimer?: NodeJS.Timeout;
  private etag?: string;
  public connected = false;

  constructor(private opts: UpdaterOptions) {}

  start(): void {
    if (this.opts.streaming) void this.streamLoop();
    this.pollTimer = setInterval(() => void this.poll(), this.opts.pollIntervalMs);
    this.pollTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    clearInterval(this.pollTimer);
  }

  private async poll(): Promise<void> {
    try {
      const r = await fetchSnapshot(this.opts.baseUrl, this.opts.sdkKey, this.etag);
      this.etag = r.etag;
      if (!r.notModified) this.opts.onSnapshot(r.snapshot);
    } catch (err) {
      this.opts.onError?.(err);
    }
  }

  private async streamLoop(): Promise<void> {
    let delay = 1000;
    while (!this.stopped) {
      try {
        const res = await fetch(`${this.opts.baseUrl}/v1/stream`, {
          headers: { authorization: `Bearer ${this.opts.sdkKey}`, accept: 'text/event-stream' },
          signal: this.abort.signal,
        });
        if (!res.ok || !res.body) throw new Error(`stream failed: HTTP ${res.status}`);
        this.connected = true;
        delay = 1000;
        await this.readEvents(res.body);
      } catch (err) {
        if (this.stopped) return;
        this.opts.onError?.(err);
      }
      this.connected = false;
      if (this.stopped) return;
      await new Promise((r) => setTimeout(r, delay).unref());
      delay = Math.min(delay * 2, 30_000);
    }
  }

  /** Minimal SSE parser: messages are separated by a blank line; we only need `data:` lines. */
  private async readEvents(body: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const message = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = message
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (data) this.opts.onSnapshot(JSON.parse(data) as Snapshot);
      }
    }
  }
}
