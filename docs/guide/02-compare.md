# 3. Doosre platforms se comparison: Prism kahan better hai, kahan nahi

Ye chapter sabse zyada imaandari maangta hai. Interview mein agar aap bologe "mera project LaunchDarkly se better hai", toh interviewer turant pakad lega. Sahi framing ye hai: **"Core design industry-standard hai. Upar ke chaar features (A–D) maine design kiye; unme se kuch ideas doosre platforms mein bhi kisi form mein hain, aur maine documentation padh ke likha hai ki kahan mera version alag hai."**

## 3.1 Market mein kaun-kaun hai

| Platform | Kya hai (short mein) | Kiske liye jaana jaata hai |
|---|---|---|
| **LaunchDarkly** | Commercial feature-flag leader | Bahut saare SDKs, streaming architecture, enterprise governance, experimentation add-on |
| **Unleash** | Open-source feature flags (self-host ya cloud) | Open-source core, activation strategies, client specification test suite |
| **Flagsmith** | Open-source flags + remote config | Self-hosting, simple API |
| **GrowthBook** | Open-source experimentation + flags | Warehouse-native stats (aapke data warehouse pe chalta hai), Bayesian aur frequentist engines |
| **Statsig** | Experimentation-first platform | Bade scale ke experiments, CUPED variance reduction, interaction detection, auto-generated metrics |
| **Optimizely** | Purana A/B testing leader | Web experimentation, stats engine with sequential testing |
| **PostHog** | Product analytics + flags + experiments | Ek hi tool mein analytics, session replay, flags |
| **OpenFeature** | Vendor-neutral **standard** (CNCF) | Common SDK API, taaki aap provider badal sako bina app code badle |

## 3.2 Core features: sab platforms mein common

Ye cheezein **sab** serious platforms mein hain, Prism mein bhi hain, aur Prism ne inhe "standard tareeke" se hi banaya hai:

- Flags, environments, targeting rules, segments, percentage rollouts.
- Deterministic hashing se bucketing (LaunchDarkly, Unleash, GrowthBook sab hash-based bucketing use karte hain; exact hash function aur format alag hai).
- Local evaluation SDKs jo config snapshot rakhte hain, streaming ya polling se update.
- Experiments, exposure logging, metrics, statistical tests.
- Audit log, approvals, scheduled changes.

!> **Interview tip:** Agar poocha jaaye "isme naya kya hai?", toh core ko naya mat bolo. Bolo: "Core standard architecture follow karta hai, jaan-boojh ke, taaki main samajh sakun ki ye systems kaise bante hain. Mera contribution chaar features hain jo ek design decision se nikalte hain: immutable whole-environment versions + pure evaluation."

## 3.3 Feature-by-feature: Prism vs doosre

### A. Time-travel evaluation (`why` / `timeline`)

**Doosre kya karte hain:** Zyaadatar SDKs (aur OpenFeature) **current** evaluation ka reason de dete hain ("RULE_MATCH", "FALLTHROUGH"). LaunchDarkly flag ki change history aur version restore deta hai. Lekin "user X ko kal 6 baje kya mila tha" jaisa per-user historical answer usually tabhi milta hai jab aapne pehle se evaluation events export/store kiye hon.

**Prism kahan alag hai:** Kyunki har version immutable whole-environment document hai aur evaluation pure hai, Prism **kisi bhi** user ko **kisi bhi** past version pe replay kar sakta hai, bina har evaluation store kiye. Output mein version, bucket aur step-by-step trail, plus timeline of changes.

**Imaandari:** Ye standard parts se bana hai (immutable history + deterministic evaluation). Ek limitation: Prism user ke **attributes** ki history nahi rakhta, sirf config ki. Agar user ka country kal IN tha aur aaj US hai, toh `--attrs` diye bina answer "latest-known" attributes se aata hai, aur output mein ye clearly label hota hai.

### B. Change-impact simulator

**Doosre kya karte hain:** LaunchDarkly ka "Test run / preview rules" pending targeting change ka approximate effect dikhata hai, **pichle 7 din ke contexts** ke basis pe: ye same core idea hai. Unleash ka change-request playground diye gaye contexts pe pending change evaluate karta hai. Datadog aur Kameleoon mein bhi testers/simulation modes hain.

**Prism kahan alag hai:** Per-user from→to transition matrix, prerequisite graph ke through dependent flags ke flips, segment effects, aur sabse important: **running experiments pe asar** (leaving/joining/switching users) aur **projected SRM** test. Ye "experiment safety" wala hissa maine public docs mein documented nahi dekha.

**Imaandari:** Core idea LaunchDarkly mein pehle se hai. Originality low-to-moderate.

### C. Drift auditor

**Doosre kya karte hain:** Shared conformance test suites industry ka **standard practice** hain: Unleash ka client-specification (JSON test cases), GrowthBook ke 400+ language-agnostic tests, LaunchDarkly ka sdk-test-harness.

**Prism kahan alag hai:** Offline suite wahi idea hai (10,000 seeded vectors). **Runtime** hissa: production mein SDK evaluations ka sample server pe exact version pe re-evaluate karna aur mismatch ko incident banana. Ye maine documented nahi dekha.

**Imaandari:** Offline half bilkul original nahi. Runtime half moderate.

### D. Interaction detector

**Doosre kya karte hain:** Statsig "Interaction Effect Detection" document karta hai, jo ek experiment ka lift doosre ke test aur control groups mein compare karta hai: essentially same method. Microsoft ki experimentation team ne publish kiya hai ki asli interactions kaafi rare hain.

**Prism kahan alag hai:** Haath se implement kiya, tests ke saath (planted interaction pakadna, false-positive rate measure karna), aur "not enough data" ka explicit state.

**Imaandari:** Low originality, re-implementation. Value seekhne aur test karne mein hai.

### E. Stats honesty simulation

A/A tests aur power simulations experimentation teams ka standard kaam hai. Prism ise repo ke saath ship karta hai (7 second mein chalta hai). Original claim nahi kiya.

## 3.4 To phir Prism "better" kahan hai?

Practical sense mein, ek **learning aur portfolio** project ke roop mein, Prism ki ye cheezein unique ya mazboot hain:

| Point | Kyun matter karta hai |
|---|---|
| **Time-travel ek query mein** | Config versions immutable hain, toh historical debugging ke liye alag se evaluation logs store nahi karne padte. |
| **Simulator experiment-aware hai** | Rollout badalne se pehle hi bata deta hai ki experiment ka SRM bigdega ya nahi. Ye "experiment data barbaad hone" wali bahut mehengi galti rokta hai. |
| **Runtime drift auditing** | Sirf CI mein test nahi, production mein bhi SDK correctness check. |
| **Stats engine safe-by-default** | Verdict tab tak chhupa jab tak planned sample na mile; SRM pehle; Bonferroni default. Galat jeet declare karna mushkil banaya gaya hai. |
| **Poori tarah transparent** | ~6,200 lines, har file ke upar comment block, koi black box nahi. Stats functions haath se likhe, tests ke saath. Ek insaan poora system padh sakta hai. |
| **Har claim measured** | Har performance number benchmark script se aaya hai, `docs/benchmarks.md` mein. |

## 3.5 Aur doosre platforms kahan bahut aage hain

Ye bhi utna hi zaroori hai. Interview mein ye bolna aapko mature dikhata hai:

- **Scale aur reliability:** Wo platforms multi-region, edge-cached, bahut zyada traffic sambhalte hain. Prism ek machine pe chalta hai.
- **SDK coverage:** Unke paas 20+ languages, mobile, browser, edge SDKs. Prism mein ek Node SDK aur ek minimal Python evaluator.
- **UI:** Unke paas poore editing dashboards hain. Prism ka dashboard read-only hai.
- **Advanced statistics:** CUPED (variance reduction), sequential testing (jo peeking ko mathematically allow karta hai), Bayesian analysis, warehouse-native metrics. Prism sirf fixed-horizon frequentist tests karta hai.
- **Security aur enterprise:** SSO, RBAC, SOC2 compliance, data residency. Prism mein simple API keys hain.
- **Integrations:** Slack, Jira, Datadog, data warehouses, analytics tools.

> **Sahi framing:** "Prism production replacement nahi hai. Ye ek seekhne wala project hai jisme maine standard architecture khud implement kiya, aur ek design decision (immutable versions + pure evaluation) se chaar debugging/safety features nikaale, jinhe maine imaandari se existing work ke saath compare kiya hai."

## 3.6 Architecture comparison (high level)

| Design choice | Common industry approach | Prism |
|---|---|---|
| Evaluation kahan hoti hai | SDK mein locally (server-side SDKs) | Same: Node SDK local evaluation, plus `/v1/evaluate` server-side |
| Config delivery | Streaming (SSE) + polling fallback | Same: SSE + ETag polling |
| Config storage | Per-flag versions ya change history | **Whole-environment immutable versions** (time-travel ke liye) |
| Bucketing | Hash(flag key + salt + user) → bucket | SHA-256, first 8 hex chars, mod 10000 |
| Event ingestion | Kafka / Kinesis / proprietary pipelines | Redis Streams (single machine ke liye simple aur kaafi) |
| Stats | Sequential, Bayesian, CUPED (advanced) | Fixed-horizon z/Welch tests + peeking guard |
| Storage of metrics | Data warehouse (GrowthBook) ya own store | Postgres with rollup tables (sufficient statistics) |
