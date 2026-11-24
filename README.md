# Prism

A feature-flag and A/B experimentation platform built from scratch in TypeScript, Postgres and
Redis, with an SDK, a CLI, and a hand-written statistics engine. It also has four features I
designed on top of the standard core: **time-travel evaluation**, a **change-impact simulator**,
a **cross-language drift auditor**, and an **experiment interaction detector**.

It is a learning project. The core follows the well-known design used by LaunchDarkly, Unleash,
GrowthBook, Statsig and others; [`docs/ORIGINALITY.md`](docs/ORIGINALITY.md) says honestly
which parts of A–D already exist elsewhere and how mine differ.

## What it does

- Teams define boolean or multivariate **flags** per environment with targeting rules (10
  operators, segments, AND/OR, overrides, prerequisites), percentage rollouts, and a kill switch.
- Apps use the **Node SDK** to evaluate flags **locally** in microseconds from a config snapshot
  kept fresh over SSE.
- **Experiments** attach to flags (weights, traffic allocation, mutually exclusive layers,
  user/org/device units). SDKs send exposures and conversions through a Redis Streams pipeline.
- The **stats engine** reports z-tests / Welch's t-tests with confidence intervals, Bonferroni,
  sample-ratio-mismatch alarms, and a peeking guard that withholds verdicts until the
  power-calculated sample size is reached.
- **Governance:** API keys per environment, an audit log, approval by a second person for
  production, scheduled ramps, rollback.

## Architecture

```mermaid
flowchart LR
  subgraph App["Your service"]
    SDK["Node SDK<br/>local evaluation<br/>event queue"]
  end
  subgraph Prism["Prism server (Express)"]
    API["Admin API<br/>flags, drafts, experiments"]
    SDKAPI["/v1/config (ETag)<br/>/v1/stream (SSE)<br/>/v1/evaluate"]
    ING["/v1/events<br/>validate, backpressure"]
    CONS["Stream consumer<br/>batch insert, dedupe, DLQ"]
    ROLL["Rollups"]
    FEAT["why / timeline / simulate<br/>drift / interactions"]
  end
  PG[("Postgres<br/>immutable config versions<br/>events, exposures, rollups")]
  R[("Redis<br/>config cache, pub/sub<br/>event stream")]
  CLI["prism CLI"] --> API & FEAT
  API -- "publish vN" --> PG
  API -- "SET + PUBLISH" --> R
  R -- "invalidate" --> SDKAPI
  SDKAPI -- "snapshot over SSE" --> SDK
  SDK -- "event batches" --> ING --> R --> CONS --> PG
  ROLL --> PG
  FEAT --> PG
```

The key design decision: **a config version is an immutable, whole-environment document**
(flags + segments + running experiments), and **evaluation is a pure function** of
(version, context). Everything distinctive follows from that:

- **A. Time-travel** replays any user against the version in effect at any past instant.
- **B. The simulator** evaluates real recent users against the current version and a draft.
- **C. The drift auditor** re-evaluates SDK samples at the exact version the SDK used.

## Quickstart

Requirements: Node 20+, Docker. Python 3 is optional (cross-language conformance).

```bash
docker compose up -d          # Postgres :5433 (data in ./.data), Redis :6380
npm install
npm test                      # unit + integration tests on real Postgres/Redis
npm run dev                   # API on http://localhost:4000 (applies migrations)

# in a second terminal
npm run prism -- seed         # demo project, flags, 2 experiments, 5000 users of SDK traffic
npm run prism -- flags list
npm run prism -- why --flag checkout-v2 --user user-7 --attrs '{"country":"US"}'
npm run prism -- simulate --flag checkout-v2 --draft <id printed by seed>
npm run prism -- impact --flag checkout-v2
npm run prism -- results pricing-test --refresh
npm run prism -- interactions
npm run prism -- audit report

npm run test:python           # Python evaluator vs 10,000 conformance vectors
npm run simulate-stats        # statistical honesty simulation (~7 s)
npm run bench                 # benchmarks -> docs/benchmarks.md (~8 min; needs Docker)
```

`prism seed` saves connection settings to `.prism-cli.json`; other commands also accept
`--url --key --env` or `PRISM_URL / PRISM_KEY / PRISM_ENV`. Run `npm link` once to get a global
`prism` command.

### Dashboard

Open <http://localhost:4000/dashboard/> and paste an admin key (from `.prism-cli.json`) or the
root key. It is a **read-only** view over the same REST API, written as plain HTML/CSS/ES modules with no
framework or build step:

- **Flags**: state, rules, fallthrough rollout bars, and each flag's dependency graph.
- **Experiments**: SRM check first, then progress toward the planned sample (the peeking guard), then
  comparisons with confidence-interval bars.
- **Why & timeline** (feature A), **Simulate** a draft (feature B), **History** (versions + audit log),
  **Health** (drift auditor, feature C, and the interaction detector, feature D).

It cannot publish, kill or roll back anything; those stay in the CLI/API where approvals and auditing apply.

## API examples

```bash
ROOT=prism-root-dev-key
# create a project: returns environments with server/client/admin keys (shown once)
curl -s -X POST localhost:4000/api/projects -H "authorization: Bearer $ROOT" \
  -H 'content-type: application/json' -d '{"key":"shop","name":"Shop"}'

# create a flag (disabled, safe defaults), then roll it out to 10%
curl -s -X POST localhost:4000/api/envs/1/flags -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"key":"new-nav"}'

# evaluate for a browser (client key: results only, never rules)
curl -s -X POST localhost:4000/v1/evaluate -H "authorization: Bearer $CLIENT" \
  -H 'content-type: application/json' -d '{"context":{"key":"u1","attributes":{"country":"IN"}}}'

# time travel
curl -s "localhost:4000/api/envs/1/why?flag=new-nav&user=u1&at=2026-11-30T10:00:00Z" -H "authorization: Bearer $ADMIN"
```

```ts
import { PrismClient } from './packages/sdk-node/src/index';
const prism = new PrismClient({ baseUrl: 'http://localhost:4000', sdkKey: SERVER_KEY, snapshotPath: '.prism-snapshot.json' });
await prism.init();                                   // network, else last snapshot on disk
if (prism.variation('checkout-v2', { key: userId, attributes: { country } }, false)) { /* ... */ }
prism.track('purchase', { key: userId }, 49.99);       // conversion with a value
await prism.close();                                  // flush events on shutdown
```

All errors share one shape: `{"error": {"code", "message", "details"?}}`.

| area | endpoints |
|---|---|
| admin | `POST/GET /api/projects`, `POST /api/projects/:key/environments`, `PATCH /api/envs/:id`, `POST /api/envs/:id/keys`, `GET /api/envs/:id/audit` |
| flags | `GET/POST /api/envs/:id/flags`, `GET/PUT/DELETE .../flags/:key`, `POST .../flags/:key/kill`, `POST .../flags/:key/ramp`, segments `GET/PUT/DELETE .../segments/:key` |
| versions | `GET .../versions`, `GET .../versions/:v`, `POST .../rollback`, drafts `POST/GET .../drafts`, `POST .../drafts/:id/submit|approve|reject` |
| experiments | `POST/GET .../layers`, `POST/GET .../metrics`, `POST/GET .../experiments`, `POST .../experiments/:key/start|stop`, `GET .../experiments/:key/results`, `GET /api/power` |
| SDK | `GET /v1/config`, `GET /v1/stream`, `POST /v1/evaluate`, `POST /v1/events` |
| features | `GET .../why`, `GET .../timeline`, `POST .../simulate`, `GET .../impact`, `GET .../drift`, `GET .../interactions` |
| ops | `GET /health`, `GET /metrics` |

## Measured numbers

Measured on one laptop (i3-1215U, 16 GB, Windows, Docker Desktop); full output in
[`docs/benchmarks.md`](docs/benchmarks.md).

| what | result |
|---|---|
| local SDK evaluation | p50 1.6 µs, p99 5.8 µs; ~626,000 evaluations/s on one thread |
| `POST /v1/evaluate` | p50 0.42 ms with the in-process cache, 1.68 ms Redis-only, 2.12 ms Postgres-only |
| publish → SDK has new config (SSE) | p50 21 ms, p99 72 ms |
| ingestion | ~111,000 events/s accepted at the API; ~19,000 events/s end to end into Postgres |
| results with 1M events; simulation of 50k users | not yet measured cleanly (the run was stopped for low memory; see benchmarks.md) |

Correctness numbers:

| what | result |
|---|---|
| tests | 71 vitest tests (unit + integration on real Postgres/Redis) |
| conformance | Node SDK and an independent Python evaluator each pass 10,000/10,000 vectors |
| A/A false positive rate | 4.58% (z-test) and 4.72% (Welch, skewed revenue) at α = 5% |
| power at planned sample size | 78.5% (target 80%) |
| peeking (10 looks) | 19.6% false positives, the reason the peeking guard exists |
| ramp monotonicity | 0 users lost across 10→20→35→50→100% on 100,000 users |

## Design decisions and trade-offs

Decisions made where the brief was ambiguous (simplest option that satisfies it):

- **Whole-environment versions.** Every change stores the full document. This is simple and
  makes time-travel trivial; storage grows with config size × changes. At scale I would store diffs.
- **Drafts are change sets**, applied on top of whatever is current at publish time, so drafts of
  unrelated flags never conflict. They are re-validated at publish.
- **Every write goes through a draft**, so approval rules apply uniformly. The **kill switch and
  rollback bypass approval** on purpose (emergency brakes), and both are audited.
- **Experiments take over the fallthrough**: targeting rules run first (e.g. internal users),
  then enrolled units get the experiment's variant, then everyone else gets the fallthrough.
  One running experiment per flag. An experiment without a layer gets a private layer.
- **Evaluation-relevant experiment fields live in the config document**, so starting and stopping
  experiments is versioned. Metrics and analysis settings live in Postgres.
- **Exposures and eval samples update the simulator's user population**; conversions do not,
  because they often carry only the user key and would wipe attributes.
- **Missing attributes never match, even negated**, and equality is type-strict (`1 ≠ "1"`,
  `true ≠ 1`); both are written into the spec so other languages agree.
- **Regex safety** by length caps and rejecting nested quantifiers, not by a timeout: JavaScript
  regex cannot be interrupted without a worker thread.
- **The Node SDK shares the server's engine source**, the realistic choice for a same-language
  SDK. The Python evaluator is written independently from the spec, so cross-language drift is
  actually tested.
- **Rollups are full recomputes** per experiment: always correct (including late events), but
  cost grows with data. See the benchmark.
- **The SRM threshold is p < 0.001**, a common industry convention that keeps false alarms rare.
- **Hand-written Prometheus text** for `/metrics` instead of a client library, to keep
  dependencies minimal.
- **Postgres data is bind-mounted into `./.data`**, not a Docker volume, so it stays on the
  project's drive. On Windows this makes disk-heavy operations noticeably slower.

## Limitations (intentionally out of scope)

- Only a read-only dashboard (no editing UI); single-region, single-machine deployment; no multi-tenant isolation beyond API keys.
- Fixed-horizon statistics only: no sequential testing, CUPED variance reduction, or Bayesian analysis.
- Rollups are recomputed, not incremental; the events table is not partitioned.
- Time-travel replays config history, not user-attribute history (it labels which attributes it used).
- The Python SDK is a minimal evaluator (no networking, prerequisites or experiments).
- The simulator only sees users who have sent exposures; it cannot predict brand-new users.
- No real production traffic: all numbers come from synthetic load on one laptop.

## Documentation

- [`docs/BUCKETING.md`](docs/BUCKETING.md): the exact algorithm and test vectors (the SDK contract)
- [`docs/STATS.md`](docs/STATS.md): every formula, when it is valid, its limits, and simulation results
- [`docs/ORIGINALITY.md`](docs/ORIGINALITY.md): what exists elsewhere vs what I built
- [`docs/FILES.md`](docs/FILES.md): every source file explained
- [`docs/benchmarks.md`](docs/benchmarks.md): raw benchmark output with machine specs
- [`docs/INTERVIEW.md`](docs/INTERVIEW.md) and [`docs/RESUME.md`](docs/RESUME.md)
