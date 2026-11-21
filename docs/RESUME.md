# Resume bullets

Every number below was measured in this repository (see `docs/benchmarks.md`, `docs/STATS.md`
and the test suite). They come from one laptop with synthetic load, so say that if asked.

**Prism: feature-flag and A/B experimentation platform** (TypeScript, Node.js, PostgreSQL, Redis, Python)

- Built a feature-flag platform with immutable, versioned configs and a pure evaluation engine
  (SHA-256 bucketing, segments, prerequisites with cycle detection); the Node SDK evaluates locally
  at 1.6 µs p50 (~626k evals/s) and receives config updates over SSE in 21 ms p50.
- Designed an event pipeline on Redis Streams (consumer groups, batched multi-row Postgres inserts,
  idempotent dedupe, dead-letter retries, 429 backpressure) that accepted ~111k events/s at the
  API and wrote ~19k events/s end to end, and a hand-written stats engine (z-test, Welch's t-test,
  SRM, power analysis) validated by simulation: 4.6% A/A false-positive rate at α = 5%.
- Added time-travel evaluation ("which variant did user U get at time T, and why"), a change-impact
  simulator that replays draft configs on real users, and a cross-language drift auditor: an
  independent Python evaluator matches the reference on 10,000/10,000 conformance vectors, and the
  suite catches injected bugs such as Python's `True == 1`.

Shorter variants:
- Feature-flag/experimentation platform in TypeScript + Postgres + Redis; 1.6 µs local SDK
  evaluation, SSE config propagation in 21 ms p50, 71 integration-tested features.
- Hand-built experiment statistics (z/Welch tests, SRM, power, peeking guard), validated by Monte
  Carlo: false-positive rate 4.6% at α = 5%; peeking measured at 19.6%.
