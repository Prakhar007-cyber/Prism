# 20. Project chalana aur demo dena

## 20.1 Setup (ek baar)

Zaroorat: Node 20+, Docker Desktop. Python 3 optional (conformance ke liye).

```
cd "D:\Project 3"
docker compose up -d        # Postgres :5433, Redis :6380 (data D:\Project 3\.data mein)
npm install
npm test                    # 71 tests, asli Postgres/Redis pe (~20 s)
```

## 20.2 Roz ka use

```
npm run dev                 # Terminal 1: server http://localhost:4000 (migrations apne aap)

# Terminal 2:
npm run prism -- seed       # sirf pehli baar: demo project + 5000 users ka traffic
npm run prism -- flags list
```

Dashboard: browser mein `http://localhost:4000/dashboard/`, aur `.prism-cli.json` ki `adminKey` paste karo.

`docker-compose.yml` ka important hissa:

@code docker-compose.yml

- **Ports 127.0.0.1 pe bind:** Sirf aapki machine se access, network pe expose nahi.
- **`./.data/postgres` bind mount:** Data D: drive pe (C: drive bharne se bachane ke liye ye change kiya gaya tha).
- **Redis `--save "" --appendonly no`:** Redis disk pe kuch nahi likhta. Cache aur stream dev ke liye temporary hain; asli data Postgres mein.
- **Healthchecks:** `docker compose ps` mein "healthy" tabhi dikhta hai jab DB sach mein queries le raha ho.

## 20.3 5-minute demo script (interview ya video ke liye)

1. **Flags dikhao:** `npm run prism -- flags list`. "4 flags, config version 8. checkout-v2 10% rollout pe hai, India ke liye rule hai, aur express-pay us pe depend karta hai."
2. **Time-travel:** `npm run prism -- why --flag checkout-v2 --user user-42`. "Ye user Brazil se hai, rule match nahi hua, bucket 5600 hai jo 10% (0–999) ke bahar hai, isliye off." Trail padh ke sunao.
3. **Simulate:** `npm run prism -- drafts list`, phir `simulate --flag checkout-v2 --draft <id>`. "Publish karne se pehle pata chal gaya ki 749 users badlenge, aur dependent flag express-pay bhi."
4. **Impact:** `npm run prism -- impact --flag express-pay`. ASCII dependency tree.
5. **Results:** `npm run prism -- results pricing-test`. "Discount 12.4% vs 9.6% achha dikh raha hai, lekin Prism verdict nahi de raha, kyunki sirf 50% planned sample mila hai. Yahi peeking guard hai."
6. **Live update:** Dashboard Flags tab khula rakho, terminal se `flags rollout checkout-v2 30` chalao, dashboard refresh: naya version aur naya bar.
7. **Kill switch:** `flags kill checkout-v2`, phir `why` dobara: reason `KILL_SWITCH`. Phir `flags unkill checkout-v2`.
8. **Stats proof:** `npm run simulate-stats` (7 s): 4.6% false positives, peeking se 19.6%.

## 20.4 Sab commands ek jagah

| Kaam | Command |
|---|---|
| Tests | `npm test` |
| Python conformance | `npm run test:python` |
| Types / lint / format | `npm run typecheck`, `npm run lint`, `npx prettier --check .` |
| Stats simulation | `npm run simulate-stats` |
| Benchmarks | `npm run bench` (~8 min, RAM chahiye) |
| Conformance vectors dobara banana | `npm run gen-conformance` |
| Ye PDF dobara banana | `node docs/guide/build.mjs` |

# 21. Interview preparation

## 21.1 30-second pitch

> "Maine Prism banaya, ek feature-flag aur A/B experimentation platform, TypeScript, Postgres aur Redis mein, bina kisi flag ya stats library ke. Core LaunchDarkly/Statsig jaisa standard design follow karta hai: SHA-256 bucketing, local-evaluation SDK jo 1.6 microsecond mein flag evaluate karta hai aur SSE se 21 ms mein update leta hai, Redis Streams pe event pipeline, aur haath se likha stats engine jisme SRM check aur peeking guard hai. Ek design decision (har config version immutable whole-environment document, aur evaluation pure function) se maine chaar features nikaale: time-travel debugging, publish se pehle change simulation, SDK drift auditing aur experiment interaction detection. Sab 71 tests aur measured benchmarks ke saath."

## 21.2 25 sawaal aur jawab

?> **Q1. Feature flag aur config file mein kya farq hai?** ¶ Config file deploy ke saath badalti hai; flag runtime pe, bina deploy ke, per-user targeting ke saath badalta hai, aur uski history, audit aur rollback hota hai. Flag release ko deploy se alag karta hai.

?> **Q2. Bucketing deterministic kaise hai?** ¶ `SHA-256("flagKey:salt:userKey")` ke pehle 8 hex chars, integer, mod 10000. Same input = same bucket, har machine, har language mein. Koi assignment table store nahi karni padti.

?> **Q3. Rollout 10% se 20% karne pe pehle wale users andar kyun rehte hain?** ¶ Weights list order mein 0 se lagte hain. `on` ki range [0,1000) se [0,2000) ho jaati hai; jo bucket < 1000 tha wo < 2000 bhi hai. 1,00,000 users pe test se verify kiya.

?> **Q4. Har flag ka salt kyun?** ¶ Taaki ek flag ka bucket doosre flag ke bucket se independent ho. Warna wahi users har naye feature ke pehle 10% mein hote aur experiments correlated ho jaate.

?> **Q5. Mod 10000 se bias nahi aata?** ¶ Aata hai, ~0.0002%, kyunki 2³² 10000 ka multiple nahi. Koi experiment itna chhota farq detect nahi kar sakta. Code comment mein likha hai.

?> **Q6. Config versions immutable kaise ensure kiye?** ¶ Postgres trigger jo published rows pe UPDATE/DELETE pe exception throw karta hai. Application bug ya manual SQL bhi history nahi badal sakta. Test seedha SQL chala ke verify karta hai.

?> **Q7. Do log ek saath publish karein toh?** ¶ `insertVersion` environment row pe `SELECT ... FOR UPDATE` lock leta hai, phir MAX(version)+1. Doosra transaction wait karta hai. Backup mein `UNIQUE(env_id, version)` constraint.

?> **Q8. Cache invalidation kaise kiya?** ¶ Publish commit ke baad Redis key overwrite aur pub/sub message `envId:version`. Har process memory entry hatata hai. Race (slow request purana version cache kar de) ke liye `latestSeen` version guard: purana version memory mein jaata hi nahi.

?> **Q9. Redis announce commit ke baad kyun, pehle kyun nahi?** ¶ Agar pehle announce karte aur commit fail hota, toh SDKs ko aisa version mil jaata jo database mein exist nahi karta.

?> **Q10. SSE kyun, WebSocket kyun nahi?** ¶ Update sirf server se client jaate hain. SSE plain HTTP hai (auth headers, proxies normal), simple, reconnect concept built-in. Heartbeat har 15 s, aur SDK mein exponential backoff aur polling safety net.

?> **Q11. SDK local evaluation kyun?** ¶ Har flag check pe network call (0.4+ ms aur failure risk) ki jagah memory mein 1.6 µs. Server down ho toh bhi disk snapshot se chalta hai. Browsers ke liye `/v1/evaluate` hai kyunki snapshot mein targeting rules hain jo public nahi hone chahiye.

?> **Q12. Events seedha Postgres mein kyun nahi?** ¶ API ko fast aur database se decoupled rakhna tha. Redis Stream buffer hai: API 202 deta hai, consumer batches mein likhta hai. DB slow ho toh apps slow nahi hote, aur backpressure 429 deta hai.

?> **Q13. Duplicate events kaise handle kiye?** ¶ Client-generated UUID primary key aur `ON CONFLICT DO NOTHING`. Exposures ki primary key (env, experiment, unit). Consumer ka order: pehle commit, phir XACK. Crash pe redelivery hoti hai, lekin duplicate ignore. At-least-once + idempotency.

?> **Q14. `unnest` insert kyun?** ¶ 1000 rows ke liye 1000 queries ki jagah ek query, aur har column ka ek array parameter, toh parameters fixed (9), batch size kuch bhi ho. Parameter limit aur prepared statement dono problems solve.

?> **Q15. Poison message kya hai aur kaise handle kiya?** ¶ Wo entry jo hamesha fail hoti hai. Batch fail pe per-entry retry, taaki achhi entries likhi jaayein. XAUTOCLAIM se pending entries retry, aur 3 deliveries ke baad error ke saath dead-letter stream. Replay function bhi hai.

?> **Q16. z-test mein pooled aur unpooled SE dono kyun?** ¶ Test statistic null hypothesis maanta hai (dono rates same), isliye pooled. Confidence interval asli farq estimate karta hai, isliye har group ka apna rate (unpooled).

?> **Q17. Welch t-test kyun?** ¶ Revenue jaise metrics mein treatment ka variance alag ho sakta hai. Welch equal variance assume nahi karta; df Welch–Satterthwaite formula se (fractional).

?> **Q18. Peeking kya hai aur kaise roka?** ¶ Baar-baar result dekh ke pehle significant pe rukna. Simulation: 10 looks se false positives 5% se 19.6%. Prism power analysis se required sample nikaalta hai aur tab tak comparisons API response mein hi nahi bhejta.

?> **Q19. SRM kya hai?** ¶ Sample Ratio Mismatch: 50/50 configured lekin observed ratio significantly alag (chi-square, p < 0.001). Matlab assignment ya logging bug. Prism ise sabse pehle check karta hai aur report ko untrustworthy mark karta hai.

?> **Q20. Sample size kaise nikaalte ho?** ¶ Baseline, MDE, alpha, power se formula; n ∝ 1/MDE². 10% baseline pe 20% relative lift ke liye 3,841 per variant, 5% lift ke liye 57,763. Bonferroni se alpha chhota hota hai toh n badhta hai.

?> **Q21. Time-travel ki limitation kya hai?** ¶ User attributes ki history nahi rakhte. Bina `--attrs` ke latest-known attributes use hote hain, aur output mein `attributesSource` label hota hai. Plus whole-document versions ka storage cost.

?> **Q22. Simulator ka "projected SRM" kya hai?** ¶ Existing exposures + draft ke baad sample users ka experiment assignment milake, original weights ke against SRM test. Batata hai ki change experiment ka ratio bigaadega ya nahi, publish se pehle.

?> **Q23. Drift auditor offline tests se alag kaise hai?** ¶ Offline suite (10,000 vectors) CI mein known inputs check karta hai. Runtime auditor production ke 0.1% asli evaluations ko exact version pe server se re-check karta hai. Offline half industry-standard hai; runtime half wo hai jo maine documented nahi dekha.

?> **Q24. Ye LaunchDarkly se better hai?** ¶ Nahi, aur claim bhi nahi karta. Wo multi-region, 20+ SDKs, editing UI, sequential/CUPED stats wale products hain. Prism ek learning project hai jo standard architecture khud implement karta hai, aur chaar features ko imaandari se existing work ke saath compare karta hai (ORIGINALITY.md).

?> **Q25. Agar production mein le jaana ho toh kya badlega?** ¶ Workers alag processes mein; incremental rollups aur table partitioning; sequential testing; user attribute history; key revocation instant (cache invalidation); multi-region config distribution (CDN/edge); start/stop experiment ko bhi approval flow mein; aur SSO/RBAC.

## 21.3 Resume bullets (measured numbers ke saath)

**Prism: Feature-flag and A/B experimentation platform** (TypeScript, Node.js, PostgreSQL, Redis, Python)

- Built a feature-flag platform with immutable, versioned configs and a pure evaluation engine (SHA-256 bucketing, segments, prerequisites with cycle detection); the Node SDK evaluates locally at 1.6 µs p50 (~626k evals/s) and receives config updates over SSE in 21 ms p50.
- Designed an event pipeline on Redis Streams (consumer groups, batched multi-row Postgres inserts, idempotent dedupe, dead-letter retries, 429 backpressure) that accepted ~111k events/s at the API and wrote ~19k events/s end to end, and a hand-written stats engine (z-test, Welch's t-test, SRM, power analysis) validated by simulation: 4.6% A/A false-positive rate at α = 5%.
- Added time-travel evaluation ("which variant did user U get at time T, and why"), a change-impact simulator that replays draft configs on real users, and a cross-language drift auditor: an independent Python evaluator matches the reference on 10,000/10,000 conformance vectors, and the suite catches injected bugs such as Python's `True == 1`.

> Resume bullets English mein hi rakho (recruiters ke liye). Har number `docs/benchmarks.md` aur tests se aaya hai; poocha jaaye toh batao ki ye ek laptop pe synthetic load ke numbers hain.

## 21.4 Pehle kaunsi 6 files padhein

1. `src/core/evaluate.ts`: pure evaluator, sab kuch isi pe.
2. `src/core/hash.ts`: bucketing aur monotonic ramps.
3. `src/store/versions.ts` (+ `migrations/001_init.sql`): immutable versions, locks, trigger.
4. `src/store/cache.ts`: teen tiers, pub/sub, race guard.
5. `src/pipeline/consumer.ts`: streams, idempotency, dead letters.
6. `src/stats/results.ts`: SRM, peeking guard, tests.

# 22. Glossary (shabdkosh)

| Term | Matlab |
|---|---|
| **Feature flag** | Code mein switch jo runtime pe server se control hota hai |
| **Variation** | Flag ki possible value (on/off, red/green) |
| **Targeting rule** | Condition (jaise country = IN) + kya serve karna hai |
| **Segment** | Users ka reusable group (list + condition) |
| **Prerequisite** | Ek flag ka doosre flag ke specific variation pe depend karna |
| **Fallthrough** | Koi rule match na ho toh default serve |
| **Kill switch** | Emergency band, sab rules ke upar |
| **Bucket** | User ka 0–9999 number, hash se |
| **Rollout / ramp** | Percentage of users ko feature dena, dheere-dheere badhana |
| **Monotonic ramp** | Ramp badhane pe koi user feature khota nahi |
| **Salt** | Hash input mein extra string taaki buckets independent hon |
| **Layer** | Mutually exclusive experiments ka group (bucket ranges) |
| **Unit** | Kis cheez pe randomize karein: user, org, device |
| **Exposure** | Event: user ne variant dekha |
| **Conversion** | Event: user ne metric wala kaam kiya |
| **MDE** | Minimum Detectable Effect: sabse chhota effect jo pakadna hai |
| **Alpha (α)** | False positive ki accepted probability (0.05) |
| **Power** | Asli effect ho toh pakadne ki probability (0.8) |
| **p-value** | Koi farq na ho toh itna ya bada farq dikhne ka chance |
| **Confidence interval** | Asli effect ki likely range |
| **SRM** | Sample Ratio Mismatch: expected vs observed split ka farq |
| **Peeking** | Baar-baar dekh ke jaldi rokna, jo false positives badhata hai |
| **Bonferroni** | k comparisons pe alpha/k use karna |
| **Sufficient statistics** | n, Σv, Σv²: inse mean aur variance nikal aate hain |
| **Diff-in-diff** | Do effects ka farq; interaction detect karne ke liye |
| **Immutable** | Ek baar likha toh kabhi badla nahi ja sakta |
| **Pure function** | Same input = same output, koi side effect nahi |
| **Idempotent** | Do baar karo toh bhi result ek baar jaisa |
| **At-least-once** | Message kam se kam ek baar deliver, kabhi do baar bhi |
| **Backpressure** | Overload pe producer ko "ruk jao" bolna (429) |
| **Dead-letter queue** | Baar-baar fail hone wale messages ki alag jagah |
| **Consumer group** | Stream ke messages ko kai consumers mein baantna |
| **ETag / 304** | Version tag; kuch nahi badla toh khaali "Not Modified" response |
| **SSE** | Server-Sent Events: server se client ko lagatar push |
| **Drift** | SDK aur server ka same input pe alag answer |
| **Conformance suite** | Test cases jo har SDK ko pass karne hain |
| **ReDoS** | Regex Denial of Service: catastrophic backtracking |
| **IDOR** | Doosre ka resource ID guess karke access karna |
| **XSS** | Page mein attacker ka script chalna |

> **Aakhri baat:** Is project ki asli taakat code ki lines nahi, **decisions aur unki wajah** hai: kyun immutable, kyun pure, kyun at-least-once, kyun peeking guard, kyun "not enough data". Interview mein "kya banaya" se zyada "kyun aise banaya" batao. All the best!
