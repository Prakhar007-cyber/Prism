# 1. Shuruaat: Prism kya hai?

Is guide ka maqsad simple hai: aap is project ko itna achhe se samjho ki koi bhi interviewer, senior engineer ya dost aapse koi bhi sawaal pooche, aap confidently jawab de sako. Hum zero se shuru karenge (feature flag hota kya hai), phir problem samjhenge, phir dekhenge ki doosre bade platforms kya karte hain aur Prism unse kahan alag hai, aur phir ek-ek file kholkar uska important code line-by-line samjhenge.

> **Ek line mein:** Prism ek **feature-flag aur A/B experimentation platform** hai. Iski madad se companies naya feature bina naya code deploy kiye, dheere-dheere, chosen users ko on/off kar sakti hain, aur experiment chalakar statistically sahi tareeke se decide kar sakti hain ki naya version sach mein better hai ya nahi.

## 1.1 Feature flag: bilkul zero se

Maan lijiye aap Swiggy jaisi kisi food delivery app pe kaam karte ho. Aapki team ne ek naya **checkout page** banaya hai (`checkout-v2`). Ab sawaal hai: isko users tak kaise pahunchayein?

Purana tareeka ye tha: code merge karo, deploy karo, aur bhagwan bharose sab users ko naya checkout dikh jaata hai. Agar usme bug nikla (maan lo payment fail ho raha hai), toh poori company ka revenue ruk jaata hai, aur fix karne ke liye phir se code change, review, build, deploy: 30 minute se 2 ghante tak lag sakte hain.

Feature flag ka idea ye hai ki code mein ek **switch** rakh do:

```ts
if (prism.variation('checkout-v2', user, false)) {
  showNewCheckout();
} else {
  showOldCheckout();
}
```

Ab naya code deploy ho chuka hai, lekin **band** hai. Switch ka control code ke bahar, ek server (yaani Prism) ke paas hai. Ab aap:

- Pehle sirf apni internal team ke liye on karo (testing in production).
- Phir 1% users ke liye, phir 10%, phir 50%, phir 100% (isko **percentage rollout** ya **ramp** kehte hain).
- Sirf India ke users ke liye on karo, ya sirf app version 2.1.0 se upar walon ke liye (isko **targeting** kehte hain).
- Agar kuch bhi galat ho, ek button dabao (**kill switch**) aur 1-2 second mein sab users purane checkout pe wapas, bina kisi deploy ke.

Yani **deploy** (code server pe pahunchna) aur **release** (users ko feature dikhna) do alag cheezein ban jaati hain. Ye modern software companies ki sabse important practices mein se ek hai.

## 1.2 Experiment (A/B test): bilkul zero se

Ab maan lijiye naya checkout bug-free hai. Lekin kya ye **better** hai? "Better" ka matlab: kya zyada log order complete kar rahe hain?

Iska jawab andaza laga ke nahi, **experiment** chalakar milta hai:

1. Users ko random tareeke se do groups mein baanto: **control** (purana checkout) aur **treatment** (naya checkout).
2. Dono groups mein dekho ki kitne logon ne purchase kiya (isko **metric** kehte hain, jaise conversion rate).
3. Statistics se check karo ki jo farq dikh raha hai (maan lo 9.6% vs 12.4%) wo **asli** hai ya sirf **luck** (random noise).

Teesra step sabse tricky hai, aur yahin sabse zyada galtiyan hoti hain. Prism ka ek bada hissa isi ko sahi karne ke baare mein hai: z-test, Welch t-test, confidence intervals, sample ratio mismatch (SRM) check, aur "peeking" se bachav. Ye sab Chapter 12 mein detail mein aayega.

## 1.3 Prism mein kya-kya hai (ek nazar mein)

| Hissa | Kya karta hai |
|---|---|
| **Flags aur environments** | Har project ke environments (dev, prod), har environment mein flags. Boolean ya multivariate (string/JSON) flags. |
| **Targeting** | 9 operators (eq, neq, in, contains, startsWith, gt, lt, semverGt, regex), segments (users ke groups), AND/OR conditions, per-user overrides, prerequisites (ek flag doosre pe depend kare). |
| **Bucketing** | SHA-256 se har user ko 0–9999 ke beech ek fixed "bucket" milta hai. Isse rollouts deterministic aur **monotonic** hote hain (10% se 20% karne pe pehle wale 10% users hamesha andar rehte hain). |
| **Experiments** | Flag ke upar experiment: variants ke weights, traffic allocation, mutually-exclusive **layers**, user/org/device units. |
| **Event pipeline** | SDK se exposure aur conversion events aate hain, Redis Streams mein jaate hain, consumer unhe batch mein Postgres mein likhta hai, dedupe, retry aur dead-letter queue ke saath. |
| **Stats engine** | Haath se likha gaya: z-test, Welch's t-test, confidence intervals, Bonferroni correction, SRM check, power calculation, peeking guard. Koi stats library nahi. |
| **SDKs** | Node SDK (local evaluation, microseconds mein; SSE se live updates; offline fallback) aur ek chhota Python evaluator. |
| **Governance** | API keys (server/client/admin), audit log, approval flow (prod mein doosra insaan approve kare), scheduled ramps, rollback. |
| **CLI** | `npm run prism -- ...` se sab kuch terminal se. |
| **Dashboard** | Read-only web dashboard (`/dashboard`) jo sab kuch visually dikhata hai. |

Aur iske upar **chaar features** jo maine design kiye (A–D) plus ek simulation (E):

| Feature | Sawaal jiska jawab deta hai |
|---|---|
| **A. Time-travel `why` / `timeline`** | "User X ko pichle Tuesday 3 baje flag F ka kaunsa variant mila tha, aur **kyun**?" |
| **B. Change-impact simulator** | "Agar main ye draft publish karun, toh asli recent users mein se kitno ka experience badlega? Kisi running experiment ka nuksaan toh nahi hoga?" |
| **C. Drift auditor** | "Kya mera SDK (Node, Python, kal ko Go) bilkul wahi answer de raha hai jo server deta? Production mein bhi?" |
| **D. Interaction detector** | "Do experiments ek saath chal rahe hain. Kya ek doosre ke result ko bigaad raha hai?" |
| **E. Stats honesty simulation** | "Mera stats engine sach mein utna hi galat hota hai jitna wo claim karta hai (5% false positives)? Peeking se kitna bigadta hai?" |

## 1.4 Ye project kis cheez ka "resume project" hai

Ye project ek fresher ke resume ke liye banaya gaya hai, lekin "todo app" type nahi. Isme wo cheezein hain jo backend interviews mein poochi jaati hain:

- **Distributed caching** with invalidation (memory → Redis → Postgres, pub/sub, stale-version race).
- **Event streaming** (Redis Streams, consumer groups, at-least-once delivery, idempotency, dead letters, backpressure).
- **Database design** (immutable versions, trigger-level guarantees, raw SQL, batch inserts with `unnest`, query planning issues).
- **Real-time push** (Server-Sent Events, ETag/304).
- **Statistics** (hypothesis testing, power analysis, multiple testing).
- **Testing discipline** (71 tests on real Postgres/Redis, 10,000-vector conformance suite, mutation testing of the Python port).
- **Honest measurement** (har number benchmark se measure kiya gaya, ek bhi number banaya hua nahi).

!> **Interview tip:** Jab koi poochhe "ye project kyun banaya?", toh jawab do: "Mujhe dekhna tha ki LaunchDarkly/Statsig jaise platform andar se kaise kaam karte hain: caching, streaming, deterministic hashing aur statistics. Aur ek cheez mujhe interesting lagi: agar config versions immutable hon aur evaluation pure function ho, toh time-travel debugging almost free mein mil jaata hai."

## 1.5 Is guide ko kaise padhein

- **Chapter 1–3:** Problem, value, comparison. Ye interview ke "tell me about your project" ke liye.
- **Chapter 4–6:** Architecture aur core concepts. Ye system design questions ke liye.
- **Chapter 7–18:** Har folder, har file, important code ke saath. Code boxes ke upar file ka path aur line numbers likhe hain; aap editor mein wahi line khol ke dekh sakte ho.
- **Chapter 19–21:** Numbers, bugs jo mile aur kaise fix kiye, project kaise chalayein, interview Q&A, glossary.

> **Code boxes ke baare mein:** Is PDF ka har code excerpt build ke waqt asli files se automatically uthaaya gaya hai (`docs/guide/build.mjs` ka `@code` directive). Matlab jo aap padh rahe ho wahi exactly project mein hai, line numbers samet.

# 2. Problem: Prism kya solve karta hai?

Ek accha project wo hota hai jo ek asli problem solve kare. Is chapter mein hum wo problems dekhenge jo companies ko feature releases aur experiments mein aati hain, aur Prism har ek ko kaise handle karta hai.

## 2.1 Problem 1: Risky deploys aur slow rollback

**Problem:** Bina flags ke, har release ek "all or nothing" bet hai. Bug aaya toh rollback ka matlab hai poora deploy wapas lena, jisme time lagta hai aur doosre teams ke changes bhi wapas chale jaate hain.

**Prism ka solution:**

- Flags se feature code mein rehta hai lekin band. Release = config change, deploy nahi.
- **Kill switch** (`POST /api/envs/:envId/flags/:key/kill`) turant flag band karta hai. Ye approval flow ko bypass karta hai, kyunki emergency mein kisi ka approve karne ka wait nahi kar sakte.
- **Rollback** kisi bhi purane version pe, ek naya version publish karke (purana history kabhi delete nahi hota).
- **SSE push** se ye change SDKs tak median **21 ms** mein pahunchta hai (measured, local machine pe).

## 2.2 Problem 2: "Ye user ko ye kyun dikha?" (debugging)

**Problem:** Customer support ko complaint aati hai: "Mujhe kal naya checkout dikha, aaj purana dikh raha hai, aur kal mera payment fail hua." Ab engineer ko pata karna hai ki **kal shaam 6 baje** us user ko kaunsa variant mila tha. Zyaadatar platforms aapko **abhi** ka answer (evaluation reason) bata dete hain, lekin "kal 6 baje" ka nahi, jab tak aapne pehle se har evaluation ka log export setup na kiya ho.

**Prism ka solution (Feature A):** Har published config version **immutable** hai (database trigger UPDATE/DELETE rokta hai), aur evaluation ek **pure function** hai: same (version, user) = same answer, hamesha. Isliye:

```
prism why --flag checkout-v2 --user user-42 --at 2026-11-30T18:00:00Z
```

Ye us time pe live version dhoondta hai, user ko dubara evaluate karta hai, aur step-by-step **reason trail** deta hai: kaunsa rule match hua, kaunsa nahi, bucket kya tha, final variant kya aaya. `prism timeline` batata hai ki history mein kab-kab us user ka variant badla aur kis publish ki wajah se.

## 2.3 Problem 3: "Publish karne se pehle pata kaise chale ki kya hoga?"

**Problem:** Ek engineer rollout 10% se 30% karta hai. Lekin us flag pe doosra flag depend karta hai (prerequisite), aur ek running experiment bhi usi flag pe hai. Publish ke baad pata chalta hai ki experiment ke users ka ratio bigad gaya, aur 2 hafte ka experiment data ab bekaar hai.

**Prism ka solution (Feature B):** Har change pehle ek **draft** banta hai. `prism simulate` us draft ko recent asli users (jinke exposure events aaye hain) pe chala ke batata hai:

- Kitne users ka variant badlega (from → to matrix).
- Kaunse **dependent flags** prerequisites ke through badlenge.
- Kaunse segments affect honge.
- Running experiments mein kitne users nikal jayenge, kitne aayenge, kitne variant switch karenge, aur **projected SRM**: kya ye change experiment ka sample ratio itna bigaadega ki results untrustworthy ho jayein.

Demo data pe: draft #30 (rollout 10% → 30%) ko 5,000 users pe replay kiya, 61 ms mein result: 749 users `off → on`, aur warning ki `express-pay` (dependent flag) bhi 749 users ke liye badlega.

## 2.4 Problem 4: SDK aur server alag-alag answer dein (drift)

**Problem:** Companies ke paas kai languages ke SDKs hote hain (Node, Python, Go, Java, iOS...). Har SDK flag logic khud implement karta hai (local evaluation ke liye, taaki har request pe network call na ho). Agar Python SDK ke hashing mein chhoti si galti hai, toh Python services aur Node services same user ko alag variant dikhayengi. Experiment ka data chupke se kharab ho jaata hai, aur kisi ko pata nahi chalta.

**Prism ka solution (Feature C), do hisson mein:**

1. **Offline:** 10,000 test cases (`conformance/vectors.json`) jo har SDK ko pass karne hain. Node SDK aur independent Python evaluator dono 10,000/10,000 pass karte hain.
2. **Runtime (production mein):** SDK apni 0.1% evaluations ka sample server ko bhejta hai (kis version pe, kya answer diya). Server us **exact version** pe dubara evaluate karta hai; mismatch = drift incident, `/metrics` mein counter, aur `prism audit report` mein dikhta hai.

## 2.5 Problem 5: Experiments ke galat conclusions

Ye sabse mehenga problem hai, kyunki galat experiment result ki wajah se company galat product decision leti hai. Teen common galtiyan:

**(a) Peeking:** Experiment roz dekhna aur jis din p < 0.05 aaye, "jeet gaye!" bol ke rok dena. Prism ki simulation (Feature E) dikhati hai ki 10 baar dekhne se false positive rate 5% se badh ke **19.6%** ho jaata hai. Prism ka **peeking guard**: jab tak har variant ko power-calculated sample size nahi milta, verdict chhupa rehta hai.

**(b) Sample Ratio Mismatch (SRM):** 50/50 split tha, lekin data mein 45/55 aa raha hai. Matlab kahin bug hai (assignment, logging, bots). Aise experiment ka result trust nahi kar sakte. Prism results mein **sabse pehle** chi-square SRM check chalata hai (threshold p < 0.001), aur fail hone pe report pe "untrustworthy" laga deta hai.

**(c) Multiple comparisons:** 3 variants aur 4 metrics = 12 comparisons. Har ek pe 5% galti ka chance = kahin na kahin ek "significant" result milna almost pakka. Prism **Bonferroni correction** lagata hai. Simulation mein: bina correction 16.73% false positives, correction ke saath 4.03%.

## 2.6 Problem 6: Ek saath chalte experiments ka takraav

**Problem:** Pricing team discount test kar rahi hai, navigation team naya sidebar test kar rahi hai, dono same users pe. Agar sidebar wale users ke liye discount ka effect alag hai, toh dono teams ke results misleading hain.

**Prism ka solution (Feature D):** Har overlapping pair ke liye 2×2 table (A control/treatment × B control/treatment), aur **difference-in-differences** z-test: "kya A ka effect B ke dono arms mein same hai?" Bonferroni across pairs, aur jab data kam ho toh seedha "not enough data" bolta hai, fake confidence nahi.

Saath hi, **layers** se aap experiments ko mutually exclusive bana sakte ho (ek user ek layer mein sirf ek experiment mein), jo prevention hai; interaction detector detection hai.

## 2.7 Problem 7: Scale par events sambhalna

**Problem:** Har flag evaluation ek "exposure" event hai. Bade apps mein ye lakhon events per minute ho sakte hain. Seedha har event pe Postgres INSERT kiya toh database baith jayega. Aur agar server busy hai toh client ko kya karna chahiye?

**Prism ka solution:**

- `POST /v1/events` events ko validate karke **Redis Stream** mein daalta hai (fast, ~111k events/s accept measured).
- Background **consumer** batches mein padhta hai aur `unnest` se multi-row INSERT karta hai, `ON CONFLICT DO NOTHING` se duplicate events ignore.
- Fail hua toh per-entry retry, phir bhi fail toh N tries ke baad **dead-letter stream**.
- Backlog zyada ho gaya toh API **429 + Retry-After** deta hai (backpressure), aur SDK us waqt tak events apne buffer mein rakh ke baad mein bhejta hai.

## 2.8 Summary table: problem → solution → kahan code hai

| Problem | Prism ka jawab | Main files |
|---|---|---|
| Risky release | Flags, kill switch, rollback, SSE push | `routes/flags.ts`, `store/versions.ts`, `store/cache.ts` |
| "Kyun dikha?" | Time-travel why/timeline | `features/timetravel.ts`, `core/evaluate.ts` |
| Publish ka asar | Draft + simulator + impact graph | `features/simulate.ts`, `core/graph.ts` |
| SDK drift | Conformance suite + runtime auditor | `features/drift.ts`, `scripts/gen-conformance.ts`, `sdk-python/` |
| Galat stats | SRM, peeking guard, Bonferroni, power | `stats/*.ts` |
| Experiment takraav | Layers + interaction detector | `features/interactions.ts`, `routes/experiments.ts` |
| Event scale | Redis Streams pipeline, backpressure | `routes/events.ts`, `pipeline/consumer.ts` |
| Governance | Keys, audit, approvals, schedules | `auth.ts`, `store/drafts.ts`, `governance/scheduler.ts` |
