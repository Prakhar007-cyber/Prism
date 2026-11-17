# Prism benchmarks

Measured 2026-12-01T11:23:57.544Z by `npm run bench`. Raw output; numbers vary run to run.
Machine: 12th Gen Intel(R) Core(TM) i3-1215U (8 logical cores), 15.7 GiB RAM, Windows_NT 10.0.22631, Node v24.12.0
Postgres 16 and Redis 7 in Docker Desktop on the same machine. Config: 20 flags, 3 rules each + percentage rollout.

## 1. Local SDK evaluation (no network)
- SDK variation(): p50 2.20 µs, p99 11.40 µs (200,000 timed calls, includes exposure dedupe)
- throughput: 371,230 evaluations/s via SDK, 516,883/s raw engine (1,000,000 calls, single thread)

## 2. POST /v1/evaluate (1 flag, sequential requests, keep-alive)
- in-process cache (default): p50 0.97 ms, p99 1.86 ms (2,000 requests)
- Redis cache only: p50 2.94 ms, p99 5.52 ms (2,000 requests)
- no cache (Postgres every request): p50 3.75 ms, p99 6.83 ms (2,000 requests)

## 3. Config propagation (publish API call -> SDK has the new version via SSE)
- p50 30.06 ms, p99 55.75 ms over 50 publishes (includes the publish transaction, Redis pub/sub, SSE push)

## 4. Event ingestion (200,000 conversion events, batches of 500, 8 concurrent senders)
- API accepted 73,294 events/s (validated + written to the Redis Stream)
- end to end into Postgres: 1,787 events/s; backlog drained 109207.77 ms after the last request was accepted

## 5. Experiment results: 200,000 exposed users, 1,000,000 events, 2 metrics
- bulk load via SQL (setup, not measured as a feature): 646.9 s
- rollup recompute (both metrics, from raw events): median 16540.87 ms over 3 runs
- results report from rollups (SRM + power + tests): p50 6.88 ms over 20 runs
- diagnostic, one metric's per-unit aggregation (EXPLAIN ANALYZE): work_mem 4MB: 8968.68 ms, spilled to disk: yes; work_mem 64MB: 7537.30 ms, spilled to disk: yes

## 6. Change-impact simulation
- 50,000 users, current vs draft: median 661.07 ms end to end over 5 runs (6,777 users would change variant)

