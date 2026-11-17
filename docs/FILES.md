# Every source file, in plain English

46 source files, about 5,050 lines, none over 250. Read them in the order of the sections below:
the core engine first (pure, no I/O), then storage, then the HTTP layer, then pipelines, stats,
the original features, and finally the SDKs and tools.

## 1. Core engine (`src/core/`): pure functions, shared by server and Node SDK

| file | what it does | key functions | connects to |
|---|---|---|---|
| `core/types.ts` (143) | Zod schemas + TS types for the config document: flags, rules, conditions, segments, running experiments, change sets, contexts, evaluation results. | `flagSchema`, `configDocSchema`, `changeSetSchema`, `EvalResult` | everything |
| `core/hash.ts` (56) | Deterministic bucketing: SHA-256 → first 8 hex → mod 10000, and weighted range selection that makes ramps monotonic. | `bucket`, `pickWeighted`, `resolveServe` | evaluate, Python port, docs/BUCKETING.md |
| `core/conditions.ts` (153) | Targeting operators (eq … regex, semver), missing-attribute rule, segment membership, AND/OR trees, regex safety checks, reason-trail lines. | `applyOperator`, `matchCondition`, `matchSegment`, `checkRegex`, `semverGreater` | evaluate, graph, simulate |
| `core/evaluate.ts` (142) | The reference evaluator. Fixed order: kill switch → off → override → prerequisites → rules → experiment (layer range, then variant) → fallthrough. `compile()` precomputes lookups per version. | `compile`, `evaluate`, `evaluateAll`, `unitKeyFor` | cache, SDK, time-travel, simulator, drift |
| `core/graph.ts` (153) | Applies change sets, validates documents (referential integrity, regex, layer overlap), DFS prerequisite-cycle detection, dependents of a flag. | `applyChanges`, `validateDoc`, `findCycle`, `dependentsOf`, `segmentsOfFlag` | versions, simulator |

## 2. Infrastructure (`src/`)

| file | what it does | key functions |
|---|---|---|
| `config.ts` (35) | All settings from env vars, validated by Zod at startup (ports, URLs, root key, cache mode, ingestion limits, worker intervals). | `config`, `log` |
| `db.ts` (55) | Postgres pool, `tx()` helper (commit or rollback), migration runner recording applied files. | `pool`, `tx`, `migrate` |
| `migrate.ts` (8) | `npm run migrate` entry point. | |
| `redis.ts` (26) | Redis clients (separate ones for blocking reads and pub/sub) and every Redis key name. | `redis`, `newRedis`, `keys` |
| `http.ts` (62) | One error class and one JSON error shape; Zod request parsing; Express error handler. | `HttpError`, `parse`, `param`, `errorHandler` |
| `auth.ts` (96) | API keys (server/client/admin + root), stored as SHA-256 hashes, cached lookups, actor identity for audit/approvals. | `requireKey`, `createApiKey`, `envForAdmin`, `envForSdk` |
| `metrics.ts` (44) | Hand-written Prometheus-style counters and latency percentiles, plus live gauges (stream backlog, dead letters, drift). | `inc`, `observe`, `renderMetrics` |
| `app.ts` (46) | Assembles Express: JSON limit, routers, `/health`, `/metrics`, error handler. | `createApp` |
| `server.ts` (69) | Starts pub/sub subscriber, consumer, rollups, scheduler and HTTP; graceful shutdown. Importable by tests/bench. | `startServer` |

## 3. Storage (`src/store/`)

| file | what it does | key functions |
|---|---|---|
| `store/versions.ts` (234) | Immutable numbered config versions (assigned under a row lock), point-in-time lookup, rollback as a new version, drafts, submit/approve/reject, publish. | `publishChanges`, `getAtTime`, `rollback`, `createDraft`, `submitDraft`, `approveDraft`, `publishDraft`, `checkDoc` |
| `store/cache.ts` (121) | Serving config: in-memory → Redis → Postgres tiers; `announce()` after publish (Redis SET + PUBLISH); subscriber invalidates memory and drives SSE; stale-version race guard; historical-version LRU. | `getServing`, `announce`, `startConfigSubscriber`, `getCompiledVersion`, `configEvents` |
| `store/audit.ts` (33) | Append-only audit rows, written in the same transaction as the change. | `audit`, `listAudit` |

## 4. HTTP routes (`src/routes/`)

| file | endpoints |
|---|---|
| `routes/admin.ts` (105) | projects, environments (with version 1 + keys), extra keys, env settings, audit log |
| `routes/flags.ts` (191) | flag CRUD via drafts, create-with-defaults, kill switch, scheduled ramp, segments, versions, rollback, drafts/submit/approve/reject |
| `routes/experiments.ts` (169) | layers, metrics, experiments (create/start/stop with first-fit layer allocation), results, power helper |
| `routes/sdk.ts` (85) | `GET /v1/config` (ETag/304), `GET /v1/stream` (SSE), `POST /v1/evaluate` |
| `routes/events.ts` (72) | `POST /v1/events`: Zod event union, batch limit, backpressure 429, XADD |
| `routes/insights.ts` (91) | why, timeline, simulate, impact, drift, interactions |

## 5. Pipelines and governance

| file | what it does | key functions |
|---|---|---|
| `pipeline/consumer.ts` (202) | Redis Stream consumer group → Postgres with `unnest` multi-row inserts, idempotent/deduplicated inserts, per-entry fallback, XAUTOCLAIM retries, dead-letter stream and replay, XDEL after ack. Routes eval samples to the drift auditor. | `startConsumer`, `writeBatches`, `replayDeadLetters` |
| `pipeline/rollup.ts` (84) | Per-variant sufficient statistics (n, Σv, Σv², converters) per metric, counting only post-exposure events. | `rollupExperiment`, `rollupAll` |
| `governance/scheduler.ts` (69) | Publishes due scheduled drafts; builds scheduled monotonic ramps. | `publishDueDrafts`, `scheduleRamp` |

## 6. Statistics (`src/stats/`), all hand-written

| file | what it does | key functions |
|---|---|---|
| `stats/math.ts` (174) | erfc / normal CDF and quantile, log-gamma, incomplete beta (t CDF/quantile), incomplete gamma (chi-square tail), seeded PRNG. | `normalCdf`, `normalQuantile`, `tCdf`, `tQuantile`, `chiSquareSf`, `mulberry32` |
| `stats/tests.ts` (126) | Two-proportion z-test, Welch's t-test, CIs, lift, Bonferroni, SRM chi-square. | `twoProportionZTest`, `welchTTest`, `srmTest`, `summarize` |
| `stats/power.ts` (75) | Sample size for proportions and means, duration, Bonferroni-aware plan. | `sampleSizeProportion`, `sampleSizeMean`, `planExperiment` |
| `stats/results.ts` (135) | Experiment report: SRM first, then peeking guard, then comparisons; fixed-horizon label. | `buildReport` |

## 7. Original features (`src/features/`)

| file | feature | key functions |
|---|---|---|
| `features/timetravel.ts` (89) | A: version in effect at time T + explain trail; timeline of variant changes. | `why`, `timeline` |
| `features/simulate.ts` (177) | B: draft vs current on sampled real users: flips, transitions, segments, dependents, experiment effects, projected SRM; dependency neighbourhood. | `simulate`, `impact` |
| `features/drift.ts` (84) | C: re-evaluates sampled SDK evaluations at their config version; records incidents and counters. | `auditSamples`, `driftReport` |
| `features/interactions.ts` (133) | D: diff-in-diff z-test per pair of overlapping experiments, Bonferroni, not-enough-data. | `interactionTest`, `detectInteractions` |

## 8. CLI (`src/cli/`)

| file | what it does |
|---|---|
| `cli/prism.ts` (103) | Arg parsing (`node:util` parseArgs), connection settings (flags → env → `.prism-cli.json`), HTTP helper, dispatch, help text. |
| `cli/commands.ts` (130) | One handler per command; `--json` returns raw responses. |
| `cli/render.ts` (109) | Tables, ASCII dependency tree, why/timeline/simulation/results/drift/interaction renderers. |

## 9. SDKs (`packages/`)

| file | what it does |
|---|---|
| `sdk-node/src/index.ts` (168) | `PrismClient`: bootstrap / network / disk-snapshot init, local evaluation, exposure dedupe, eval sampling, `track`, `flush`, `close`, `droppedEvents`. |
| `sdk-node/src/stream.ts` (111) | SSE client with exponential-backoff reconnect, ETag polling safety net, snapshot fetch with timeout. |
| `sdk-node/src/events.ts` (88) | Bounded event buffer; flush on size/interval/close; retry on 429/5xx honouring Retry-After. |
| `sdk-python/prism_eval.py` (156) | Independent Python evaluator from the spec (bucketing, operators, segments, rules, rollouts). |
| `sdk-python/test_conformance.py` (49) | Runs the 10,000 vectors + documented bucket vectors; exits 1 on any mismatch. |

## 10. Scripts (`scripts/`)

| file | what it does |
|---|---|
| `seed.ts` (100) | Demo project through the real API + real SDK traffic + an unpublished draft. |
| `gen-conformance.ts` (119) | Seeded generator of `conformance/vectors.json`. |
| `simulate-stats.ts` (142) | Feature E: FPR, power, peeking, Bonferroni, SRM Monte Carlo. |
| `bench.ts` (240) | All benchmarks against a child-process server; writes `docs/benchmarks.md`. |

## Non-code files worth knowing

`migrations/001_init.sql` (whole schema + immutability trigger), `migrations/002_experiment_salt.sql`,
`docker-compose.yml`, `conformance/vectors.json`, and `tests/` (unit: engine, stats, conformance,
interactions; integration: versions, delivery, SDK, pipeline, experiments, governance, features).
