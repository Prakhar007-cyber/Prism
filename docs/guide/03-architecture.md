# 4. Architecture: poora system ek nazar mein

Is chapter mein hum dekhenge ki Prism ke pieces kaun se hain, wo aapas mein kaise baat karte hain, aur chaar sabse important "flows" (publish, evaluate, events, results) step-by-step kaise chalte hain.

## 4.1 Bade blocks

<figure>
<svg width="680" height="390" viewBox="0 0 680 390" xmlns="http://www.w3.org/2000/svg">
  <defs><marker id="ar" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#4a5578"/></marker></defs>
  <rect x="10" y="20" width="170" height="130" rx="8" fill="#eef3ff" stroke="#3b5bdb"/>
  <text x="95" y="42" text-anchor="middle" font-size="13" font-weight="700" fill="#17204a">Aapki service</text>
  <rect x="25" y="55" width="140" height="80" rx="6" fill="#fff" stroke="#8fa3e8"/>
  <text x="95" y="77" text-anchor="middle" font-size="12" font-weight="600">Node SDK</text>
  <text x="95" y="95" text-anchor="middle" font-size="10.5">local evaluation (~1.6 µs)</text>
  <text x="95" y="111" text-anchor="middle" font-size="10.5">snapshot + SSE</text>
  <text x="95" y="127" text-anchor="middle" font-size="10.5">event queue</text>
  <rect x="10" y="190" width="170" height="60" rx="8" fill="#fff5e6" stroke="#e8890c"/>
  <text x="95" y="215" text-anchor="middle" font-size="12" font-weight="600">prism CLI</text>
  <text x="95" y="233" text-anchor="middle" font-size="10.5">+ read-only dashboard</text>
  <rect x="230" y="10" width="250" height="300" rx="10" fill="#f6f7fb" stroke="#17204a"/>
  <text x="355" y="32" text-anchor="middle" font-size="13" font-weight="700" fill="#17204a">Prism server (Express)</text>
  <rect x="245" y="45" width="220" height="38" rx="5" fill="#fff" stroke="#aab"/>
  <text x="355" y="68" text-anchor="middle" font-size="11">Admin API: flags, drafts, experiments</text>
  <rect x="245" y="90" width="220" height="38" rx="5" fill="#fff" stroke="#aab"/>
  <text x="355" y="113" text-anchor="middle" font-size="11">/v1/config (ETag) · /v1/stream (SSE)</text>
  <rect x="245" y="135" width="220" height="38" rx="5" fill="#fff" stroke="#aab"/>
  <text x="355" y="158" text-anchor="middle" font-size="11">/v1/events: validate + backpressure</text>
  <rect x="245" y="180" width="220" height="38" rx="5" fill="#fff" stroke="#aab"/>
  <text x="355" y="203" text-anchor="middle" font-size="11">Consumer · Rollups · Scheduler</text>
  <rect x="245" y="225" width="220" height="38" rx="5" fill="#fff" stroke="#aab"/>
  <text x="355" y="248" text-anchor="middle" font-size="11">why · timeline · simulate · drift · interactions</text>
  <text x="355" y="290" text-anchor="middle" font-size="10.5" fill="#556">stats engine + pure core engine (src/core)</text>
  <rect x="530" y="30" width="140" height="120" rx="10" fill="#e3f5e8" stroke="#2b8a3e"/>
  <text x="600" y="55" text-anchor="middle" font-size="13" font-weight="700">Redis</text>
  <text x="600" y="78" text-anchor="middle" font-size="10.5">config cache</text>
  <text x="600" y="96" text-anchor="middle" font-size="10.5">pub/sub invalidation</text>
  <text x="600" y="114" text-anchor="middle" font-size="10.5">event stream + DLQ</text>
  <text x="600" y="132" text-anchor="middle" font-size="10.5">drift counters</text>
  <rect x="530" y="180" width="140" height="130" rx="10" fill="#fdeaea" stroke="#c92a2a"/>
  <text x="600" y="205" text-anchor="middle" font-size="13" font-weight="700">Postgres</text>
  <text x="600" y="228" text-anchor="middle" font-size="10.5">immutable versions</text>
  <text x="600" y="246" text-anchor="middle" font-size="10.5">drafts · audit · keys</text>
  <text x="600" y="264" text-anchor="middle" font-size="10.5">events · exposures</text>
  <text x="600" y="282" text-anchor="middle" font-size="10.5">rollups · contexts</text>
  <line x1="180" y1="100" x2="243" y2="108" stroke="#4a5578" stroke-width="1.6" marker-end="url(#ar)"/>
  <line x1="180" y1="125" x2="243" y2="152" stroke="#4a5578" stroke-width="1.6" marker-end="url(#ar)"/>
  <line x1="180" y1="220" x2="243" y2="70" stroke="#e8890c" stroke-width="1.6" marker-end="url(#ar)"/>
  <line x1="465" y1="110" x2="528" y2="90" stroke="#2b8a3e" stroke-width="1.6" marker-end="url(#ar)"/>
  <line x1="465" y1="155" x2="528" y2="120" stroke="#2b8a3e" stroke-width="1.6" marker-end="url(#ar)"/>
  <line x1="465" y1="200" x2="528" y2="230" stroke="#c92a2a" stroke-width="1.6" marker-end="url(#ar)"/>
  <line x1="465" y1="62" x2="528" y2="200" stroke="#c92a2a" stroke-width="1.6" marker-end="url(#ar)"/>
  <text x="340" y="345" text-anchor="middle" font-size="11" fill="#333">Saare workers sirf Redis aur Postgres ke through coordinate karte hain,</text>
  <text x="340" y="362" text-anchor="middle" font-size="11" fill="#333">isliye inhe alag processes mein bhi chalaya ja sakta hai bina code badle.</text>
</svg>
<figcaption>Figure 4.1: Prism ke main components aur data flow</figcaption>
</figure>

| Block | Kaam | Kahan hai |
|---|---|---|
| **Core engine** | Pure functions: hashing, conditions, evaluation, graph validation. Koi I/O nahi. Server aur SDK dono yahi code use karte hain. | `src/core/` |
| **Store** | Postgres mein versions, drafts, audit; Redis + memory cache. | `src/store/` |
| **Routes** | HTTP endpoints (Express routers). | `src/routes/` |
| **Pipeline** | Event consumer aur rollups. | `src/pipeline/` |
| **Stats** | Haath se likhi statistics. | `src/stats/` |
| **Features** | A–D original features. | `src/features/` |
| **Governance** | Scheduler (scheduled publish aur ramps). | `src/governance/` |
| **CLI** | Terminal client. | `src/cli/` |
| **SDKs** | Node SDK, Python evaluator. | `packages/` |
| **Dashboard** | Read-only web UI. | `dashboard/` |

## 4.2 Ek process, chaar background workers

`npm run dev` ek hi Node process chalata hai, lekin uske andar ye sab chalte hain:

@code src/server.ts 1-53

**Samjho:**

- **Line 30:** `startConfigSubscriber()` Redis pub/sub channel subscribe karta hai, taaki kisi bhi process mein publish ho toh is process ka cache invalidate ho jaaye.
- **Lines 32–36:** `workers` option se tests aur benchmarks workers band kar sakte hain (jaise SDK test ko consumer ki zaroorat nahi).
- **Har worker ek `stop` function lautata hai.** `close()` mein sab ko order mein band kiya jaata hai: pehle workers, phir HTTP connections, phir subscriber. Isse **graceful shutdown** hota hai (Ctrl+C pe adha-likha batch nahi chhootta).
- **Line 39:** `opts.port` 0 ho toh OS free port deta hai. Tests isi se parallel servers chalate hain bina port clash ke.

## 4.3 Flow 1: Publish (flag change karna)

Jab aap `npm run prism -- flags rollout checkout-v2 30` chalate ho:

1. CLI `PUT /api/envs/3/flags/checkout-v2` bhejta hai (admin key ke saath).
2. Route ek **change set** banata hai `{ flags: { "checkout-v2": newFlag } }`.
3. Agar environment ko approval chahiye (prod), toh ye **draft** ban ke ruk jaata hai. Warna seedha publish.
4. **Publish transaction** (`store/versions.ts`): environment row pe lock (`FOR UPDATE`), current version padho, change set apply karo (`core/graph.ts: applyChanges`), poora document validate karo (unknown variations, prerequisite cycles, regex safety, layer overlap), naya row `version = current + 1` insert karo, audit row likho. Sab ek transaction mein.
5. Commit ke baad `announce()`: Redis key overwrite + pub/sub message `"3:9"`.
6. Har server process ka subscriber message pakadta hai: memory cache clear, aur `configEvents.emit('changed')`.
7. SSE route ye event sunta hai aur har connected SDK ko naya snapshot push karta hai.
8. SDK naya config compile karta hai; agla `variation()` call naye rules se chalta hai.

**Measured:** publish se SDK update tak median **21 ms**, p99 72 ms (local machine).

## 4.4 Flow 2: Evaluate (flag ka answer nikalna)

Do raaste hain:

**(a) SDK local evaluation (recommended):** SDK ke paas poora config snapshot memory mein hai. `client.variation('checkout-v2', user, false)` sirf CPU kaam hai: hash, rules check, done. **1.6 µs median**, ~626k evaluations/second ek thread pe. Network call zero.

**(b) Server-side `/v1/evaluate`:** Jo clients local evaluation nahi kar sakte, wo server se poochte hain. Server `getServing(envId)` se compiled config leta hai, teen tiers se:

@code src/store/cache.ts 79-98

| Mode | Kya hota hai | Median latency (measured) |
|---|---|---|
| `memory` | Process ke Map mein compiled config | 0.42 ms (HTTP overhead samet) |
| `redis` | Har request pe Redis GET + compile | 1.68 ms |
| `none` | Har request pe Postgres query + compile | 2.12 ms |

**Line 96 ka race guard** Chapter 9 mein detail se samjhenge: ek slow request purana version memory mein na daal de, isliye `latestSeen` se compare.

## 4.5 Flow 3: Events (exposures aur conversions)

1. SDK har pehli baar ki evaluation pe **exposure** event queue karta hai (same user+flag+variant dobara nahi; client-side dedupe).
2. App `client.track('purchase', user, { value: 499 })` se **conversion/custom** events bhejta hai.
3. SDK batch (default 100 events ya interval) `POST /v1/events` pe bhejta hai.
4. Route Zod se validate karta hai, backlog check karta hai (zyada ho toh 429), phir `XADD` se Redis Stream mein daalta hai.
5. Consumer group (`XREADGROUP`) batch padhta hai, type ke hisaab se alag tables mein `unnest` multi-row INSERT, `ON CONFLICT DO NOTHING` (event id se dedupe), phir `XACK` + `XDEL`.
6. Fail hone pe per-entry fallback; jo baar-baar fail ho, `XAUTOCLAIM` ke baad delivery count dekh ke dead-letter stream mein.

**Measured:** ~111k events/s accept (API tak), ~19k events/s end-to-end (Postgres mein likha hua).

## 4.6 Flow 4: Results (experiment ka report)

1. **Rollup job** (har kuch seconds, overlap ke bina) har running experiment ke liye per-variant, per-metric **sufficient statistics** nikalta hai: `n`, `Σv`, `Σv²`, converters. Sirf wahi events gine jaate hain jo user ke **pehle exposure ke baad** aaye.
2. `GET /results` (`stats/results.ts: buildReport`): pehle SRM check, phir har metric ke liye required sample (power analysis), agar kam hai toh verdict chhupa ("not enough data"), warna z-test (conversion) ya Welch t-test (mean), Bonferroni-adjusted alpha ke saath.
3. CLI ya dashboard ye report dikhata hai.

## 4.7 Sabse important design decision

> **Config version = immutable, whole-environment document.** Ek version mein us environment ke saare flags, segments aur running experiments hote hain. Aur **evaluation ek pure function hai**: `evaluate(compiledVersion, flagKey, context)`. Same input = same output, hamesha, har machine pe.

Isse kya milta hai:

- **A (time-travel):** Purana version + user = purana answer, exactly.
- **B (simulator):** Current version vs draft-applied version, dono pe same users evaluate karo, diff nikalo.
- **C (drift auditor):** SDK ne bola "version 8 pe maine `on` diya"; server version 8 pe khud evaluate karke compare karta hai.
- **Rollback:** Purana document copy karke naya version, bas.
- **Caching simple:** Ek environment ka ek number (version) hi poora state batata hai; ETag = version.

**Trade-off:** Har chhote change pe poora document naya row ban jaata hai. Storage = config size × number of changes. Is scale pe ye kuch KB hai, koi dikkat nahi. Bahut bade scale pe snapshots + diffs chahiye honge (README "Limitations" mein likha hai).

# 5. Tech stack: kya use kiya aur kyun

| Cheez | Choice | Kyun |
|---|---|---|
| Runtime | **Node 20+** | Async I/O ke liye natural; `node:crypto` mein SHA-256; built-in `fetch`, `parseArgs`. |
| Language | **TypeScript (strict)** | Config document ka shape complex hai; types bugs pakadte hain. `tsx` se bina build step ke chalta hai. |
| HTTP | **Express 5** | Simple, sab jaante hain; Express 5 async errors khud error handler tak bhejta hai. |
| DB | **Postgres + `pg` (raw SQL)** | ORM nahi, jaan-boojh ke: `unnest` batch inserts, `FOR UPDATE` locks, triggers, `SET LOCAL work_mem`, EXPLAIN. Ye sab ORM ke peeche chhup jaate. |
| Cache/stream | **Redis (ioredis)** | Ek hi tool se cache, pub/sub aur streams (consumer groups ke saath). Single machine ke liye Kafka overkill. |
| Validation | **Zod** | Ek schema se runtime validation aur TypeScript type dono (`z.infer`). Har request body aur env config validate. |
| Tests | **Vitest** | Fast, TS native. Integration tests asli Postgres/Redis pe (mock nahi). |
| Infra | **Docker Compose** | Postgres 16 (port 5433) aur Redis 7 (port 6380), data D: drive pe bind mount. |
| Quality | **ESLint + Prettier** | Ek consistent style, recommended rules. |

**Jo use nahi kiya (aur kyun):**

- **Koi feature-flag library nahi:** Pura point hi khud banana tha.
- **Koi stats library nahi:** erfc, normal quantile, incomplete beta (t-distribution), incomplete gamma (chi-square) haath se, numerical tests ke saath.
- **ORM nahi:** Upar bataya.
- **Kafka nahi:** Redis Streams same concepts (consumer groups, acks, pending entries, claiming) deta hai, ek container mein.

## 5.1 Folder structure

```
D:\Project 3
├── src/
│   ├── core/          pure engine (types, hash, conditions, evaluate, graph)
│   ├── store/         versions, drafts, cache, audit
│   ├── routes/        admin, flags, experiments, sdk, events, insights
│   ├── pipeline/      consumer, rollup
│   ├── stats/         math, tests, power, results
│   ├── features/      timetravel, simulate, drift, interactions
│   ├── governance/    scheduler
│   ├── cli/           prism, commands, render
│   └── config.ts db.ts redis.ts http.ts auth.ts metrics.ts app.ts server.ts migrate.ts
├── packages/
│   ├── sdk-node/src/  index.ts, stream.ts, events.ts
│   └── sdk-python/    prism_eval.py, test_conformance.py
├── dashboard/         index.html, style.css, components.css, js/*.js
├── migrations/        001_init.sql, 002_experiment_salt.sql
├── conformance/       vectors.json (10,000 test vectors)
├── scripts/           seed, gen-conformance, simulate-stats, bench, bench-data
├── tests/             unit/ + integration/ + helpers
└── docs/              BUCKETING, STATS, ORIGINALITY, FILES, INTERVIEW, RESUME, benchmarks
```
