# Originality: what exists, what I built, and how it differs

Prism is a learning project. Its core (flags, targeting, bucketing, experiments, stats) follows
what LaunchDarkly, Unleash, Flagsmith, GrowthBook, Statsig, Optimizely, PostHog and the OpenFeature
standard already do. Features A–D are the parts I designed myself. Before writing this page I
checked public documentation (sources at the bottom) and found that **several of these ideas
already exist in some form**. This page says so plainly. "Not found" means "I did not find it in
the public docs I read", not "it does not exist". Nothing here is a claim of beating or replacing
any product. Prism is a single-machine project with measured numbers only for that machine.

## Summary

| feature | closest existing work I found | how mine differs | honest originality |
|---|---|---|---|
| A. Time-travel `why` / `timeline` | LaunchDarkly: per-flag change history with diffs, restore of versions from the last 30 days; per-context evaluation history is not kept by default (needs Data Export set up in advance). Evaluation reasons exist in most SDKs (and OpenFeature) for the *current* evaluation. | Replays **any** user against **any** past version, because versions are immutable whole-environment documents and evaluation is pure. Returns the version, bucket and a step-by-step trail, plus a timeline of every point where the user's variant would have changed. | Moderate. Built from standard parts (immutable history + deterministic evaluation); I did not find this exact one-step query documented. |
| B. Change-impact simulator | **LaunchDarkly "Test run" / preview rules** shows the approximate share of users per variation for a pending targeting change, **based on contexts seen in the last 7 days**: the same core idea. Unleash has a change-request playground (Enterprise) that evaluates a pending change for given contexts. Datadog, Kameleoon and others offer per-context testers or simulation modes. | Per-user **from→to transition matrix**, flip counts through the **prerequisite graph** (dependent flags), per-segment effects, and per-experiment effects: users leaving/joining/switching variant, plus a **projected SRM** test that combines existing exposures with the post-change assignment. | Low to moderate. The core idea exists in LaunchDarkly. The experiment-safety warnings are the part I have not seen documented. |
| C. Drift auditor | Shared conformance suites are **standard practice**: Unleash client-specification (JSON test cases every SDK runs), GrowthBook's 400+ language-agnostic JSON SDK tests, LaunchDarkly's sdk-test-harness contract tests. | The offline suite is the same idea, made by me (10,000 seeded vectors, plus a Python port written from the spec). The **runtime** half (SDKs send a 0.1% sample of real evaluations; the server re-evaluates each at the exact config version and records mismatches as drift incidents) is the part I did not find documented. | Offline half: **not original**. Runtime sampling auditor: moderate. |
| D. Interaction detector | **Statsig documents Interaction Effect Detection** comparing one experiment's lift across the other's test and control groups: essentially the same method. Microsoft's experimentation team has published on interactions (finding them rare). | Same diff-in-diff idea, implemented by hand: z-test on the difference of effects, Bonferroni across all pairs, explicit "not enough data" below a minimum cell size, and tests with planted and absent interactions plus a measured false-positive rate. | **Low.** Re-implementation of a known technique; its value for me is understanding and testing it. |
| E. Statistical honesty simulation | A/A tests and power simulations are standard practice in experimentation teams. | Ships with the repo and runs in about 7 s: false-positive rate, power, peeking inflation, Bonferroni, and SRM detection vs sample size. | Low, and not claimed as original. |

## Details per feature

### A. Time-travel evaluation
- **What I built:** `prism why --flag F --user U --at T [--attrs JSON]` and `prism timeline`.
  `src/features/timetravel.ts`. It relies on the immutability trigger in `migrations/001_init.sql`
  and the pure engine in `src/core/evaluate.ts`.
- **Tested:** `tests/integration/features.test.ts` scripts six versions (create, enable at 10%,
  India rule, ramp to 50%, kill switch, rollback) and asserts the version, reason, bucket, trail
  text and the exact timeline transitions.
- **Limits:** Prism stores config history, **not user-attribute history**. Without `--attrs` it
  uses the user's latest known attributes and labels the answer `latest-known`. Whole-document
  versions cost storage proportional to config size × number of changes (fine at this scale;
  diffs or snapshots plus deltas would be needed at large scale).

### B. Change-impact simulator
- **What I built:** `prism simulate --flag F --draft ID` and `prism impact --flag F`.
  `src/features/simulate.ts`. Drafts are change sets that are never served.
- **Tested:** exact expected flip counts computed independently from the bucket function (a 10%
  → 20% ramp flips exactly the users with bucket in [1000, 2000)), dependent flags through
  prerequisites, segment membership, users pulled out of a running experiment (3,000 of 10,000),
  and a mid-experiment weight change producing variant switches and a projected SRM.
- **Measured:** 50,000 users in about 0.4 s end to end (see `docs/benchmarks.md`).
- **Limits:** only users who have sent exposure events are in the sample (newest first, capped).
  The projected-SRM check treats the sample as a stand-in for future traffic.

### C. Drift auditor
- **What I built:** `scripts/gen-conformance.ts` → `conformance/vectors.json` (10,000 vectors,
  seeded); `packages/sdk-python/prism_eval.py` (156 lines, standard library, written from
  `docs/BUCKETING.md`); the runtime auditor `src/features/drift.ts`; `prism audit report`;
  `prism_drift_*` counters in `/metrics`.
- **Tested:** Node SDK and Python both pass 10,000/10,000. A mutation check on the Python port
  showed the suite catches a wrong hash separator (4,700 mismatches), coarse buckets (4,700) and
  Python's `True == 1` loose equality (29). An integration test runs a deliberately buggy Node SDK
  build and confirms the auditor reports drift, while a correct build reports zero mismatches.
- **Limits:** the Node SDK shares the server's engine code, so for Node the suite mainly guards
  packaging and SDK-path bugs; the Python port is the real independent check. Vectors cover rules,
  segments, rollouts, overrides, kill switch and on/off, not prerequisites or experiments (the
  Python evaluator does not implement them). Regex is tested only on the common JS/Python subset.

### D. Interaction detector
- **What I built:** `prism interactions`, `src/features/interactions.ts`.
- **Tested:** planted interaction detected (p < 0.001); no interaction not flagged; "not enough
  data" for small cells; false-positive rate over 300 null simulations within the binomial range
  for α = 0.05; a database-level test with 20,000 shared users and a planted effect.
- **Limits:** low power (each cell holds about a quarter of the overlap); experiments with
  different assignment units are skipped; only each experiment's primary metric is checked;
  Bonferroni is conservative.

## Sources checked (December 2026)

- LaunchDarkly, preview rules / test run: https://launchdarkly.com/docs/home/flags/preview-rules
- LaunchDarkly, version restore and change history: https://launchdarkly.com/docs/home/releases/version-restore ,
  https://launchdarkly.com/docs/home/releases/change-history.md
- LaunchDarkly, viewing contexts served a flag (Data Export): https://support.launchdarkly.com/hc/en-us/articles/37547187342491-How-to-view-contexts-that-were-served-a-feature-flag
- LaunchDarkly sdk-test-harness: https://github.com/launchdarkly/sdk-test-harness
- Unleash client specification: https://www.npmjs.com/package/@unleash/client-specification
- Unleash playground (and change request playground): https://docs.getunleash.io/reference/playground ,
  https://docs.getunleash.io/api/get-change-request-playground
- GrowthBook, build your own SDK (JSON test suite): https://docs.growthbook.io/lib/build-your-own
- Statsig interaction detection: https://docs.statsig.com/experiments-plus/interaction-detection ,
  https://statsig.com/blog/interaction-effect-detection
- Datadog evaluation tester: https://docs.datadoghq.com/feature_flags/concepts/evaluation_tester/
- Kameleoon simulation mode: https://docs.kameleoon.com/user-manual/experimentation/feature-experimentation/using-the-rollout-planner/validation-and-rollback/using-simulation-mode
