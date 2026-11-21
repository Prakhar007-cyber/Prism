# Prism benchmarks

Raw output of `npm run bench` (scripts/bench.ts), with nothing edited except the notes in
*italics*. Numbers vary run to run. Only measured numbers are listed.

Machine: 12th Gen Intel(R) Core(TM) i3-1215U (8 logical cores), 15.7 GiB RAM, Windows_NT 10.0.22631, Node v24.12.0.
Postgres 16 and Redis 7 in Docker Desktop on the same machine. Postgres data directory is a
Windows bind mount (`./.data` on drive D:), which is known to be slow for disk-heavy work.
Config: 20 flags, 3 rules each + percentage rollout. The server runs as a separate child process.

*Run of 2026-12-01T11:41:33Z with no other Prism process running. Sections 5 and 6 did not complete:
the run was stopped by the Claude Code host because the machine ran critically low on memory
(1.8 GiB free) during the 1,000,000-row load. An earlier run's numbers for sections 5 and 6 are
not reported, because a development server sharing the database was rolling up the benchmark's
experiment concurrently, which invalidated them. Rerun `npm run bench` with memory to spare to
fill them in (it rewrites this file).*

## 1. Local SDK evaluation (no network)
- SDK variation(): p50 1.60 µs, p99 5.80 µs (200,000 timed calls, includes exposure dedupe)
- throughput: 625,609 evaluations/s via SDK, 767,786/s raw engine (1,000,000 calls, single thread)

## 2. POST /v1/evaluate (1 flag, sequential requests, keep-alive)
- in-process cache (default): p50 0.42 ms, p99 1.82 ms (2,000 requests)
- Redis cache only: p50 1.68 ms, p99 4.56 ms (2,000 requests)
- no cache (Postgres every request): p50 2.12 ms, p99 4.57 ms (2,000 requests)

*The Redis tier re-parses and re-compiles the whole JSON document on every request, which is why it
is only modestly faster than Postgres here; the in-process tier skips both.*

## 3. Config propagation (publish API call -> SDK has the new version via SSE)
- p50 21.13 ms, p99 72.48 ms over 50 publishes (includes the publish transaction, Redis pub/sub, SSE push)

## 4. Event ingestion (200,000 conversion events, batches of 500, 8 concurrent senders)
- API accepted 111,162 events/s (validated + written to the Redis Stream)
- end to end into Postgres: 19,065 events/s; backlog drained 8691.03 ms after the last request was accepted

## 5. Experiment results with 1,000,000 events
*Not measured cleanly yet (see note above).*

## 6. Change-impact simulation over 50,000 users
*Not measured cleanly yet (see note above). For scale only, not a benchmark: the integration test
simulating 10,000 users across four scenarios completes in about 0.7 s including setup.*
