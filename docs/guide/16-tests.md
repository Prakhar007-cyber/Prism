# 18. `tests/`: testing strategy

**71 tests, 12 files**, aur integration tests **asli Postgres aur Redis** pe chalte hain (mock nahi). Iska fayda: SQL galat hai, trigger kaam nahi karta, Redis stream ka behaviour alag hai: ye sab tests pakadte hain. Mock karte toh sirf apne assumptions test hote.

## 18.1 Setup

@code vitest.config.ts

- **`fileParallelism: false`:** Saari test files ek shared database use karti hain, isliye ek-ek karke. (Parallel chalti toh ek file ka TRUNCATE doosri ka data mita deta.)
- **Alag database aur Redis DB:** Tests `prism_test` database aur Redis DB 1 use karte hain. Dev data (`prism`, DB 0) ko kabhi nahi chhoote.

@code tests/global-setup.ts

Poore suite se pehle ek baar: migrations, saari tables `TRUNCATE ... RESTART IDENTITY CASCADE` (clean slate, IDs 1 se), Redis `FLUSHDB`. Har run reproducible.

@code tests/helpers.ts

- **`makeEnv`:** Har test apna naya project + environment banata hai (random key). Tests ek doosre ka data nahi dekhte, bina har test ke baad cleanup ke.
- **`boolFlag('a', 10)`:** Ek line mein 10% rollout wala flag. Tests chhote aur readable rehte hain.
- **`waitFor`:** Async cheezon ke liye (consumer ne event likha?) har 50 ms check, 10 s timeout. **Bug fix ki kahani:** Pehle `waitFor` ek doosri test file se import hota tha. Vitest mein import karne se us file ke `beforeAll`/`afterAll` hooks bhi chal gaye, aur pool do baar close hua. Fix: shared helpers ek alag file mein.

## 18.2 Saare tests ek nazar mein

| File | Kya test karta hai |
|---|---|
| `unit/evaluate.test.ts` (17) | Documented bucket vectors; deterministic aur uniform; weighted ranges; **monotonic ramps (1,00,000 users)**; type-strict operators; semver; regex safety; evaluation order; missing attributes; AND/OR; kill switch; explain trail; prerequisites; cycles; layer overlap; same layer = no shared user; org-unit experiments |
| `unit/stats.test.ts` (10) | Normal, t, chi-square vs published tables; z-test 100/1000 vs 130/1000 haath se calculate kiya; Welch classic dataset; Bonferroni; SRM; power (3841 aur textbook ka 63) |
| `unit/interactions.test.ts` (4) | Planted interaction pakadna; no interaction pe flag nahi; not enough data; false-positive rate 300 simulations pe |
| `unit/conformance.test.ts` (1) | Node SDK public API se 10,000 vectors |
| `unit/workers.test.ts` (2) | `repeatWithoutOverlap` kabhi overlap nahi karta; error ke baad bhi chalta rehta hai |
| `integration/versions.test.ts` (6) | Version numbering; **DB trigger UPDATE/DELETE reject**; rollback; point-in-time; invalid docs aur cycles; self-approval block |
| `integration/delivery.test.ts` (5) | Key kinds; ETag/304; SSE push + cache invalidation; kill switch/rollback audit; error shape |
| `integration/sdk.test.ts` (7) | Local eval + SSE + snapshot persist; disk fallback; bootstrap; exposure dedupe; EventQueue batching, interval, 429 retry |
| `integration/pipeline.test.ts` (5) | Invalid events/oversized batch; idempotent writes + exposure dedupe; 429 backpressure; **poison entry → dead letter**; rollups sirf post-exposure events |
| `integration/experiments.test.ts` (6) | First-fit ranges; layer full; **peeking guard**; significant lift; **SRM untrustworthy**; stop + power |
| `integration/governance.test.ts` (3) | Prod changes doosre insaan ka wait; scheduled ramp order mein publish; kill switch approval bypass + audit |
| `integration/features.test.ts` (5) | A: scripted history; B: exact flips/dependents/segments/experiments; C: buggy vs correct SDK; D: real tables pe planted interaction |

## 18.3 Teen sabse interesting tests

### Monotonic ramps

@code tests/unit/evaluate.test.ts 37-51

1,00,000 users, steps 10 → 20 → 35 → 50 → 100%. Har step pe check: **jo pehle on tha, wo ab bhi on hai** (line 47), aur on users ka percentage target ke 1 percentage point ke andar (line 48). Ye ek mathematical property ka empirical proof hai.

### Time-travel scripted history

@code tests/integration/features.test.ts 27-83

Ek production incident ki kahani:

| Version | Kya hua | US user ka variant |
|---|---|---|
| v2 | Flag create (disabled) | off |
| v3 | Enable at 10% | off (bucket 1000–5000 ke beech chuna gaya hai) |
| v4 | India rule | off (US hai) |
| v5 | Ramp to 50% | **on** |
| v6 | Incident: kill switch | **off** |
| v7 | Rollback to v5 | **on** |

- **Lines 31–36:** Test aisa user dhoondta hai jiska bucket [1000, 5000) mein ho: 10% pe off, 50% pe on. Test randomness pe depend nahi karta, wo deliberately chunta hai.
- **Lines 56–73:** Alag-alag times pe `why`: v4 pe India user ko RULE_MATCH, US user ko FALLTHROUGH with exact bucket, v6 time pe KILL_SWITCH.
- **Lines 76–81:** Timeline exactly 4 transitions: `[2, null, off]`, `[5, off, on]`, `[6, on, off]`, `[7, off, on]`.

### Flaky test ki jaanch (ek asli debugging kahani)

Interaction detector ka database test **lagbhag har teesri baar** fail hota tha (timeout). Investigation:

1. Same data, kabhi fast kabhi slow → query plan badal raha hai?
2. `EXPLAIN` se dekha: bulk insert ke turant baad Postgres ke paas table ki **statistics nahi thi**, toh wo maan raha tha table mein 1 row hai, aur **nested loop join** chun raha tha. 20,000 × 20,000 rows pe nested loop = bahut slow.
3. **Proof:** Temp tables pe controlled comparison: `ANALYZE` ke bina slow plan, `ANALYZE` ke saath hash join aur fast.
4. **Fix:** Bulk load ke baad `ANALYZE`. Production mein bhi yahi sabak: bade data load ke baad statistics update karo (autovacuum thodi der baad karta hai).

!> **Interview tip:** "Flaky test kaise debug kiya?" ka ye perfect jawab hai: symptom → hypothesis → evidence (EXPLAIN) → controlled experiment se proof → minimal fix. "Retry laga diya" wala jawab mat dena.
