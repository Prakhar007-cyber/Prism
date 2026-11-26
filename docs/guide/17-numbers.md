# 19. Numbers, bugs aur sabak

## 19.1 Measured performance

Machine: Intel i3-1215U laptop (8 logical cores), 15.7 GiB RAM, Windows 11, Node 24. Postgres 16 aur Redis 7 Docker mein, same machine. **Ek laptop, synthetic load**: interview mein ye zaroor batao.

| Benchmark | Result | Kya measure kiya |
|---|---|---|
| SDK `variation()` | **p50 1.60 µs**, p99 5.80 µs | 2,00,000 timed calls, exposure dedupe samet |
| SDK throughput | **625,609 evals/s** (raw engine 767,786/s) | 10 lakh calls, ek thread |
| `/v1/evaluate` memory cache | **p50 0.42 ms**, p99 1.82 ms | 2,000 sequential HTTP requests |
| `/v1/evaluate` Redis only | p50 1.68 ms, p99 4.56 ms | Har request pe Redis GET + JSON parse + compile |
| `/v1/evaluate` Postgres only | p50 2.12 ms, p99 4.57 ms | Har request pe DB query |
| Publish → SDK (SSE) | **p50 21 ms**, p99 72 ms | 50 publishes |
| Ingestion (API accept) | **~111,162 events/s** | 2,00,000 events, batch 500, 8 concurrent senders |
| Ingestion end-to-end | **~19,065 events/s** | Stream se Postgres tak |
| Results with 1M events | *Abhi measure nahi* | Memory kam hone se run ruk gaya |
| Simulation 50k users | *Abhi measure nahi* | Same |

**Redis tier Postgres se sirf thoda fast kyun?** Benchmarks file mein note: Redis tier har request pe poora JSON document parse aur compile karta hai; asli cost wahi hai, network nahi. In-process tier dono skip karta hai, isliye 4–5 guna fast.

## 19.2 Asli bugs jo mile aur kaise fix hue

Ye list interview ki sabse valuable cheez hai. Har ek "tell me about a challenging bug" ka jawab hai.

| # | Bug | Kaise pata chala | Root cause | Fix |
|---|---|---|---|---|
| 1 | Rollup queries pile up (4 concurrent, sabse purani 19 min) | Benchmark numbers ajeeb | `setInterval` async kaam khatam hone ka wait nahi karta | `repeatWithoutOverlap` (self-scheduling setTimeout) + regression test; contaminated numbers discard |
| 2 | SDK chupke se events drop karta tha | Seed ke baad events kam the | Tight loop network ko yield nahi karta, buffer (10k) overflow | `droppedEvents` counter expose; seed har 500 users pe flush aur drop > 0 pe fail |
| 3 | Flaky interaction test (~1 in 3) | Random timeouts | Bulk load ke baad planner stats nahi, nested loop plan | `ANALYZE` after bulk load; temp tables pe proof |
| 4 | Simulator ke paas user attributes nahi | Simulation results ajeeb | Conversion events (sirf key) attributes ko `{}` se overwrite karte the | Sirf exposure aur eval_sample contexts update karein; latest timestamp jeete |
| 5 | Python `True == 1` | Conformance suite: 29 mismatches | Python mein bool int ka subclass | Type-strict `_same()` |
| 6 | Experiment restart pe users variant badalte | Design review | Salt start pe banta tha | Salt create pe (migration 002) |
| 7 | Benchmark ka port doosre project se takraaya | Port 4100 busy | Hardcoded port | OS se free port |
| 8 | Benchmark SQL integer overflow | Error | `generate_series` int4 ke saath bade numbers | `g::bigint` cast |
| 9 | Test file import se hooks dobara chale | Pool double close | Vitest import pe file ke hooks register karta hai | Helpers alag file mein |
| 10 | Dashboard: tabs login pe dikhte, "null" text | Browser mein check | CSS `display` > `hidden`; `replaceChildren(null)` | `[hidden]` rule; wrapper `h()` |

### Bug 1 detail mein (sabse achhi kahani)

1. **Symptom:** Benchmark section 5 (1M events) ka rollup time bahut zyada aur har run alag.
2. **Investigation:** `pg_stat_activity` (Postgres ki "abhi kya chal raha hai" view) mein **4 rollup queries ek saath**, sabse purani 1132 second se chal rahi.
3. **Root cause:** Dev server ka `setInterval(rollupAll, 30s)`. Query 30s se lambi → har 30s ek nayi query → sab ek doosre ke liye CPU/IO compete karti hain → aur slow → aur pile up. Positive feedback loop.
4. **Fix:** Agla run pichle ke **khatam hone ke baad** schedule. Plus benchmark ka experiment `draft` status mein, taaki doosre processes use touch na karein.
5. **Prevention:** `workers.test.ts` ek slow task ke saath verify karta hai ki concurrency kabhi 1 se zyada nahi.
6. **Imaandari:** Us run ke section 5–6 numbers **publish nahi kiye**, kyunki wo contaminated the.

## 19.3 Engineering sabak (summary)

- **Immutability simplifies everything:** time-travel, caching of old versions without invalidation, rollback, drift auditing.
- **Database guarantees > application discipline:** trigger, unique constraints, CHECK constraints, row locks.
- **At-least-once + idempotency** = practical exactly-once effect.
- **Backpressure** har queue mein chahiye, warna slow consumer poore system ko gira deta hai.
- **Measure, don't guess:** har number script se, machine details ke saath, aur galat numbers discard.
- **Statistics ko bhi test karo:** simulation se proof ki 5% claim sach mein 5% hai.
- **Honesty is a feature:** "not enough data", "latest-known attributes", "absence of evidence is not proof of absence" jaise messages output mein.
