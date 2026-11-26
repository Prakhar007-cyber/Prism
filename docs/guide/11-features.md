# 13. `src/features/`: chaar original features

Ye wo hissa hai jo Prism ko ek "clone" se zyada banata hai. Chaaron features ek hi foundation pe khade hain: **immutable versions + pure evaluation**.

## 13.1 Feature A: `features/timetravel.ts`

### Kyun kaam karta hai

@code src/features/timetravel.ts 1-31

**Do properties (lines 4–8):**

1. Versions immutable aur timestamped → "time T pe config" = ek simple query.
2. Evaluation pure → aaj dobara chalao, wahi answer jo SDK ne tab nikala tha.

**Imaandar limit (lines 10–13):** Config ki history hai, user attributes ki nahi. `resolveContext` teen sources batata hai:

| `attributesSource` | Matlab |
|---|---|
| `provided` | Caller ne `--attrs` diye (sabse accurate, agar unhe pata hai T pe attributes kya the) |
| `latest-known` | `contexts` table se user ke latest attributes |
| `none` | User kabhi dekha hi nahi; khaali attributes |

Output mein ye label hamesha hota hai, taaki koi galat answer pe aankh band karke bharosa na kare.

### `why`

@code src/features/timetravel.ts 51-78

Sirf teen steps: `getAtTime` (version dhoondo) → `resolveContext` → `evaluate(..., { explain: true })`. Baaki sab formatting. **15 lines ka core**, kyunki mehnat foundation ne pehle hi kar di.

**Asli output (demo data):**

```
flag checkout-v2  user user-42  at 2026-12-01T13:36:21.498Z
config version 8 (published 2026-12-01T11:14:02.481Z by seed: "start experiment nav-test")
attributes: {"plan":"free","country":"BR","appVersion":"2.1.0"} [latest-known]

RESULT: off = false   reason FALLTHROUGH   bucket 5600/10000

reason trail:
  config version 8, flag "checkout-v2", context key "user-42"
  no prerequisites
  rule #1 "india-first" (launch in India first):
    country eq ["IN"] (actual "BR") -> false
  rule #1 did not match
  fallthrough rollout bucket 5600 of 10000
  => FALLTHROUGH: variation "off" (value false)
```

### `timeline`

@code src/features/timetravel.ts 80-115

User ko **har** published version pe evaluate karo, aur sirf wahan record karo jahan variation badla.

- **Line 101:** Pehli baar (`prev === undefined`) sirf tab record jab flag exist karta ho (null se kuch bana). Uske baad har change.
- **Complexity:** O(versions). 1000 versions bhi milliseconds mein (har evaluation ~µs). Har version compile hota hai; bahut zyada versions ke liye compiled-version cache use ho sakta hai.

**Test mein scripted history (features.test.ts):** create → enable at 10% → India rule → ramp to 50% → kill switch → rollback. Test exact timeline transitions check karta hai.

## 13.2 Feature B: `features/simulate.ts`

### Design

@code src/features/simulate.ts 1-16

**Line 7–8 important:** Ye **estimate nahi** hai sampled users ke liye. Evaluation pure hai, toh "draft publish hone ke baad user-42 ko kya milega" ka answer exact hai. Estimate sirf is baat ka hai ki sample future traffic jaisa hoga (line 15).

### Affected flags kaun se

@code src/features/simulate.ts 56-72

Roots = (1) draft mein badle flags, (2) jo flags badle segments use karte hain, (3) jin flags ka experiment badla. Phir har root ke **downstream dependents** (prerequisite graph, `dependentsOf`), before aur after dono documents mein. Sirf inhi flags ko evaluate karte hain, sab flags ko nahi: fast.

### Setup

@code src/features/simulate.ts 79-93

- **Line 81:** Draft ka resulting document **validate** hota hai pehle. Invalid draft simulate nahi hoga.
- **Lines 82–83:** Dono documents compile.
- **Lines 87–93:** Sample: default 50,000, max 2,00,000 newest users (`ORDER BY last_seen DESC`, index se fast).

### Main loop

@code src/features/simulate.ts 111-146

Har user, har affected flag: before aur after evaluate.

- **Lines 117–122: Transition matrix.** `"off\u0000on"` jaisi keys mein count. Baad mein `{from: "off", to: "on", count: 749}`.
- **Lines 123–137: Experiment bookkeeping.** Before mein experiment mein tha? After mein? Dono mein lekin alag variant (`switched`)?
- **Lines 139–145: Segments.** Membership before/after, aur members mein kitne flip hue.

### Warnings aur projected SRM

@code src/features/simulate.ts 148-204

**Projected SRM (lines 155–178), ye sabse "original" hissa hai:**

1. Experiment ke **already exposed** users per variant (Postgres se).
2. Plus sample ke users jo change ke **baad** experiment mein kis variant mein honge.
3. In combined counts pe SRM test, experiment ke original weights ke against.
4. Agar mismatch → warning: "this change skews the variant ratio... results would become untrustworthy".

**Example:** Experiment 50/50 chal raha hai. Koi draft weights 50/50 se 70/30 kar de. Naye users 70/30 mein aayenge, purane 50/50 mein the, combined ratio expected 50/50 se door. Ye bina publish kiye pakda gaya.

**Baaki warnings:**
- Users experiment se **bahar** ja rahe hain (`leaving`).
- Enrolled users ka variant **switch** ho raha hai: "contaminates results" (ek user dono variants dekh chuka hoga).
- Experiment band ho jaayega.
- Dependent flags prerequisites ke through badal rahe hain.
- Sample khaali hai (SDKs ne abhi exposures bheje hi nahi).

**Test mein verify (features.test.ts):** 10% → 20% ramp **exactly** wahi users flip karta hai jinka bucket [1000, 2000) mein hai (bucket function se independently gin ke compare). Running experiment se 10,000 mein se 3,000 users nikalna. Mid-experiment weight change se switches aur projected SRM.

## 13.3 Feature C: `features/drift.ts`

@code src/features/drift.ts 1-12

**Flow:**

1. SDK har evaluation pe `Math.random() < auditSampleRate` (default 0.1%) check karta hai. Hit hua toh `eval_sample` event: context, config version, SDK ka variation aur bucket, SDK ka naam.
2. Consumer ye samples `auditSamples` ko deta hai (same transaction).
3. Server **wahi version** load karta hai (immutable, toh exactly wahi document jo SDK ke paas tha), reference engine se evaluate.
4. Variation ya bucket alag = drift incident.

@code src/features/drift.ts 22-66

- **Lines 26–31:** SDK ne aisa version claim kiya jo exist nahi karta (bug ya tampering) → `drift_unverifiable_total` counter, crash nahi.
- **Line 33:** Bucket bhi compare (agar dono ne bucket diya). Variation same ho lekin bucket alag ho, toh bhi hashing bug hai jo kisi aur user pe galat variation dega.
- **Lines 57–65:** Per-environment counters upsert (`ON CONFLICT DO UPDATE SET checked = checked + $2`): atomic increment.

@code src/features/drift.ts 68-94

Report: totals, per-SDK per-flag incident counts, aur latest 20 incidents (poora context ke saath, debugging ke liye). Status teen: `no samples yet`, `no drift detected`, `DRIFT DETECTED`.

**Test:** Integration test ek jaan-boojh ke buggy Node SDK build chalata hai (galat hashing) aur check karta hai ki auditor drift report kare; sahi build pe zero mismatches.

## 13.4 Feature D: `features/interactions.ts`

### Method

@code src/features/interactions.ts 1-19

**Difference-in-differences, simple example:**

| | B = control | B = treatment |
|---|---|---|
| A = control | 10.0% | 10.0% |
| A = treatment | 13.0% | 10.0% |

- A ka effect jab B control: 13.0 − 10.0 = **+3.0 pp**
- A ka effect jab B treatment: 10.0 − 10.0 = **0 pp**
- Difference = 0 − 3.0 = **−3.0 pp**: A ka effect B pe depend karta hai = **interaction**.

Unit test mein exactly yahi plant kiya gaya hai (80,000 simulated users, A +3pp, interaction −3pp), aur detector p < 0.001 deta hai.

### Pure test function

@code src/features/interactions.ts 40-73

- **Line 47:** Sabse chhota cell `minCell` (default 200) se kam → `not_enough_data`. Fake confidence nahi.
- **Line 62: SE.** Chaaron cells independent samples hain, toh variance of difference = Σ (variance / n) over cells.
- **Pure function:** Database ke bina test hota hai (unit tests mein mulberry32 se simulated cells).

### Database se cells

@code src/features/interactions.ts 85-107

SQL: A ke exposures ko B ke exposures se **same unit_key** pe join (`pairs`) = jo users dono experiments mein hain. Phir rollup jaisi hi per-unit value (exposure ke baad events), aur (A variant, B variant) se group: chaar cells ke n, Σv, Σv².

### Saare pairs

@code src/features/interactions.ts 109-174

- **Line 123:** Alag units (user vs org) ko match nahi kar sakte → skip.
- **Line 124:** Same layer = kabhi overlap nahi (mutually exclusive) → skip.
- **Ordered pairs (i, j):** A measured with B as moderator, aur B measured with A as moderator, dono. Har treatment combination ke liye ek test.
- **Bonferroni (line 155):** Jitne tests ready hue, alpha unse divide.
- **Message (line 169):** "no evidence of interaction (absence of evidence is not proof of absence; interaction tests have low power)": statistics ki imaandari, message mein hi.

**Demo data result:** `nav-test` aur `pricing-test` ke 3,580 shared users, p = 0.975: koi interaction nahi.
