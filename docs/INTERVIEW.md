# 25 likely interview questions, with honest short answers

Measured numbers come from `docs/benchmarks.md` (one laptop, Docker Desktop). Quote them with
that context.

### Positioning

**1. Isn't this just LaunchDarkly or GrowthBook?**
The core, yes, deliberately: flags, targeting, deterministic bucketing, experiments, and stats
are the standard design, and I rebuilt them to understand them. The four extra features are where
I made design choices. I checked public docs and found that some already exist in some form:
LaunchDarkly previews a targeting change on contexts from the last 7 days, and Statsig documents
interaction detection with essentially my method. `docs/ORIGINALITY.md` lists what exists and
exactly where mine differs. I don't claim it replaces anything.

**2. What part are you proudest of?**
That the system can explain itself. Because config versions are immutable and evaluation is a
pure function, I could build time-travel (`why` at any past instant), a simulator that replays a
draft against real users, and a drift auditor that re-runs SDK decisions on the server. All three
fall out of one design decision.

**3. What would you do differently at scale?**
Store config history as diffs or periodic snapshots instead of full documents per version, make
rollups incremental instead of full recomputes, run the consumer and rollup workers as separate
deployments, and partition the events table by time.

### Evaluation and bucketing

**4. Why SHA-256 for bucketing?**
Every language ships it in the standard library, so a new SDK has nothing to port incorrectly.
It is uniform enough, and at about 1–2 µs per evaluation it is fast enough locally. MurmurHash is
faster but needs an identical third-party implementation in every SDK.

**5. How does a percentage rollout work?**
`bucket = int(first 8 hex of SHA-256(flag:salt:userKey)) mod 10000`. Weights are basis points laid
out in order from 0: [on: 2000, off: 8000] means buckets 0–1999 get "on". The same user always gets
the same bucket, so no assignment table is needed.

**6. How do you guarantee ramps only add users?**
The target variation is listed first and its range always starts at 0, so going from 10% to 20%
extends [0,1000) to [0,2000). Nobody inside the old range moves. A test checks this on 100,000
users across five ramp steps. Reordering variations or changing the salt breaks the guarantee, and
the simulator shows that before you publish.

**7. How do layers make experiments mutually exclusive?**
A layer has its own hash. Each experiment in the layer owns a disjoint bucket range of it
(allocated first-fit), so a user's layer bucket falls in at most one experiment. A second,
independent hash picks the variant inside the experiment. A test shows 0 shared users out of 20,000.

**8. How do you prevent prerequisite cycles?**
DFS with visiting/done states at publish time; a cycle is rejected with its path. The evaluator
also has a depth limit as a second line of defence.

**9. Why is evaluation done in the SDK and not on the server?**
Latency and availability. Local evaluation is a few microseconds with no network call, and it
keeps working if Prism is down, from the last snapshot on disk. Browsers can't safely hold
targeting rules, so they use `/v1/evaluate` with a client key that never sees rules.

### Consistency

**10. How do you keep SDK and server consistent?**
Three layers: a written spec (`docs/BUCKETING.md`); a 10,000-vector conformance suite that every
SDK must pass in CI, including an independent Python port; and at runtime, SDKs send a 0.1%
sample of real evaluations that the server re-evaluates at the exact config version, recording
mismatches as drift incidents. Mutation testing showed the suite catches Python's `True == 1`
quirk, which is exactly the kind of cross-language bug this exists for.

**11. How does a config change reach SDKs?**
Publish commits a new immutable version, then SETs it in Redis and PUBLISHes on a pub/sub channel.
Every server process drops its in-memory copy and pushes the new snapshot to its SSE connections.
SDKs also poll with ETags as a safety net, getting a cheap 304 when nothing changed.

**12. What cache-invalidation bug did you guard against?**
A slow request reads version 7 from Redis, then the "version 8" invalidation arrives and clears
memory, then the slow request writes version 7 back into memory, and the process would serve
stale config indefinitely. The fix: remember the highest version announced per environment and
never cache anything older.

**13. Why immutable versions instead of updating rows?**
History you can trust. A Postgres trigger rejects UPDATE/DELETE of published versions, and
rollback publishes a new version equal to an old one. That is what makes time-travel and auditing
correct.

### Pipeline

**14. Walk me through event ingestion.**
Validate with Zod → reject oversized batches (413) → if the stream backlog is too long return 429
with Retry-After → XADD the batch as one stream entry → 202. A consumer group reads batches and
inserts them in one transaction with `unnest` multi-row inserts. Event-id primary keys make it
idempotent, and a unique (experiment, unit) key deduplicates exposures.

**15. What happens to a bad event batch?**
The batch transaction fails, so we retry entry by entry and the good entries still commit. The bad
entry stays pending; XAUTOCLAIM retries it, and after N deliveries it moves to a dead-letter
stream with the error. It can be replayed after a fix.

**16. Why Redis Streams rather than Kafka?**
It is already in the stack for caching and pub/sub, and it has consumer groups, acknowledgements
and pending-entry reclaim, which is enough for one machine. Kafka would bring partitioned scaling
and long retention, but a lot more to operate.

### Statistics

**17. What is SRM?**
Sample ratio mismatch: the observed split differs from the configured one (say 10,000 vs 10,600 on
50/50). It means assignment or logging is broken, and the results are biased in unknown ways. I
test it with chi-square at p < 0.001 and mark the whole report untrustworthy. My simulation showed
its limit: a 2% loss is invisible at 20k units and caught about 90% of the time at 200k.

**18. Why not peek at results?**
The p-values assume one look at a planned sample size. Looking repeatedly and stopping at the
first p < 0.05 gives noise many chances. My simulation measured a 19.6% false-positive rate with
10 looks instead of 5%. So Prism hides verdicts until the power-calculated sample size is reached,
and labels results fixed-horizon.

**19. z-test vs Welch's t-test: when do you use which?**
z-test for conversion (0/1 per user); Welch's t-test for counts and means such as revenue, because
it doesn't assume equal variances. Revenue is skewed; my A/A simulation on skewed revenue still
measured a 4.7% false-positive rate at 5,000 users per arm.

**20. Why Bonferroni?**
With several treatments, the chance of some false positive grows. Simulation: 16.7% uncorrected
with 4 treatments, 4.0% with Bonferroni. It is conservative, but simple and always valid.

**21. How do you know your stats code is right without a stats library?**
Unit tests against published normal, t and chi-square table values and hand-worked examples, a
cross-check with Python's statistics module, and Monte Carlo simulations showing the
false-positive rate near alpha and power near the planned 80%. One check caught my own wrongly
remembered textbook value.

**22. How does the interaction detector work, and what are its limits?**
Split shared users into 4 cells by both experiments' variants, compare A's effect within B-control
versus B-treatment, and z-test the difference (diff-in-diff) with Bonferroni across pairs. Limits:
low power, since each cell has about a quarter of the overlap, so "no interaction" is weak evidence.

### Engineering

**23. What was the hardest bug?**
A flaky test of the interaction detector: about 1 run in 3 timed out. Postgres activity looked idle
during a passing run, which misled me. The real cause was missing planner statistics right after a
bulk load into freshly truncated tables, so Postgres estimated 1 row and chose nested loops. I
proved it with temp tables (`rows=1` Nested Loop before ANALYZE, Hash Join after) and fixed it by
analyzing after bulk loads.

**24. How did you test it?**
Unit tests for the engine and stats, integration tests on real Postgres and Redis for every
feature (no mocks of the database), the conformance suite in two languages, a simulation script,
and a benchmark script that only reports measured numbers.

**25. What are the main limitations?**
Single machine; the Postgres data directory sits on a Windows bind mount, which makes I/O-heavy
numbers pessimistic. No sequential testing (only fixed-horizon). Rollups are full recomputes.
Time-travel knows config history but not user-attribute history. The Python SDK is minimal (no
prerequisites or experiments). No UI. No real-world production traffic.
