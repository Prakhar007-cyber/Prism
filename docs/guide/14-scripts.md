# 16. `scripts/`: seed, conformance, simulation, benchmarks

Ye files product ka hissa nahi, lekin project ki **credibility** inhi se aati hai: demo data, cross-language test suite, stats verification, aur measured performance.

## 16.1 `scripts/seed.ts`: realistic demo data

@code scripts/seed.ts 1-48

**Important design (line 2):** Seed **public API aur asli SDK** se data banata hai, database mein seedha INSERT nahi karta. Isse seed khud ek end-to-end test ban jaata hai: project creation, flags, segments, experiments, SDK evaluation, event pipeline, sab real path se.

- **Line 34: `demo-${Date.now().toString(36)}`:** Har seed naya project (purana data nahi bigadta).
- **Line 39:** Prod mein approval on, dev mein off: real-world setup.

### Simulated traffic

@code scripts/seed.ts 140-175

- **Line 143 comment:** Discount variant purchase rate 10% se 13% karta hai (planted effect). Results mein yahi dikhta hai: discount 12.4% vs control 9.6%.
- **`auditSampleRate: 0.01`:** Demo mein 1% drift samples (default 0.1%), taaki drift report mein data dikhe.
- **Lines 169–171: Bug fix comment.** Synchronous loop network ko yield hi nahi karta, toh SDK ka buffer overflow hota tha. Real apps per-request evaluate karte hain; seed mein har 500 users pe `flush()`.
- **Line 174:** Agar phir bhi events drop hue toh seed **fail** ho jaata hai. Chupchap adhoora data nahi.
- **Line 177 ke baad:** Ek unpublished draft (checkout-v2 → 30%), taaki `simulate` ke liye kuch ready ho.

## 16.2 `scripts/gen-conformance.ts`: 10,000 test vectors

@code scripts/gen-conformance.ts 1-27

- **Seed 20261201:** Har baar same file. Vectors ka git diff sirf tab dikhega jab engine ka behaviour badle.
- **"Awkward cases" (lines 10–12):** Missing attributes, numbers strings ki tarah (`"25"` vs `25`), booleans vs numbers, prerelease semver, negations, nested AND/OR. Yahi wo jagah hain jahan alag languages ke implementations galti karte hain.

### Random conditions aur contexts

@code scripts/gen-conformance.ts 29-57

Har condition type, har operator random mix mein, max depth 2 tak nesting. `randomServe`: 40% fixed variation, 60% random weights (jo exactly 10000 tak jodte hain; `randomServe` lines 59–66 mein rounding ka bacha hissa pehle weight mein jodta hai).

@code scripts/gen-conformance.ts 109-143

- **Line 115:** 15% baar `age` **string** mein (`"25"`), taaki `gt`/`lt` ka type-strict behaviour test ho.
- **Line 117:** 15% baar `beta` **0/1** number mein, boolean ki jagah. Yahi case Python ka `True == 1` bug pakadta hai.
- **Line 119:** Aadhe users 0–499 range se, jo overrides aur segment lists mein use hote hain, taaki wo paths bhi test hon.
- **Output:** Reasons ka distribution: RULE_MATCH 4,423, FALLTHROUGH 4,212, OFF 729, KILL_SWITCH 504, OVERRIDE 132. Har evaluation path cover.

## 16.3 `scripts/simulate-stats.ts`: Feature E

@code scripts/simulate-stats.ts 1-54

- **Same functions jo API use karti hai (line 4):** Simulation koi alag "test version" nahi chalati.
- **Box-Muller (lines 32–36):** Do uniform random numbers se ek normal random number. Revenue simulate karne ke liye.
- **Skewed revenue (lines 38–48):** 90% users 0, 10% buyers lognormal (median ~$20, lamba tail). Real e-commerce jaisa. Welch test aise data pe bhi sahi chalna chahiye.
- **Monte Carlo margin (line 51):** Har measured rate ke saath ±margin, taaki "4.58%" ko "exactly 5% nahi hai, bug hai!" na samjha jaaye. 4000 simulations pe ±0.65% normal noise hai.

### Peeking aur multiple comparisons simulation

@code scripts/simulate-stats.ts 105-162

- **Peeking (lines 106–131):** 10 looks, har look pe 500 users aur. Pehle significant result pe ruk jao. Result: ~19.6% false positives.
- **Multiple comparisons (lines 134–162):** 4 identical treatments vs ek shared control. **Target "below 18.5%"**: independent tests hote toh 1 − 0.95⁴ = 18.5% hota; shared control ki wajah se tests correlated hain, isliye thoda kam (16.73% measured). Ye correction pehle docs mein galat tha ("18.5% expected") aur baad mein theek kiya.

## 16.4 `scripts/bench.ts`: benchmarks

@code scripts/bench.ts 1-64

**Measurement hygiene (interview mein batane layak):**

- **Line 4–5: Server alag child process mein.** Agar benchmark client aur server same process mein hon, toh dono ek hi event loop share karte, aur client ka kaam server ke numbers mein mil jaata.
- **Lines 27–32: Free port OS se.** Pehle fixed port 4100 tha, jo user ke doosre project ka tha. Ab port 0 se OS free port deta hai.
- **Line 50: `ROLLUP_INTERVAL_MS: 3600000`:** Benchmark ke dauraan background rollups band (warna wo numbers bigaadte).
- **Line 55:** Crash pe bhi child server kill. Orphan processes nahi bachte.

### Section 1: SDK evaluation

@code scripts/bench.ts 131-165

- **Warm-up (line 142):** Pehle 50,000 SDK calls nahi gine jaate (section 2 mein pehle 300 HTTP requests). JavaScript JIT compiler ko optimize karne ka time milta hai; warna pehle slow calls average bigaadte.
- **`process.hrtime.bigint()` (line 145):** Nanosecond precision. Microsecond-level timing ke liye `Date.now()` (millisecond) bekaar hai.
- **SDK vs raw engine (lines 149–155):** Dono measure: SDK 625,609/s vs engine 767,786/s. Farq = exposure dedupe ka cost (Set lookup + string key banana).
- **Section 2 (lines 167–189):** Har cache mode ke liye 2,300 requests (300 warm-up). `?cache=` se tier force.

## 16.5 `scripts/bench-data.ts`: data-volume benchmarks

@code scripts/bench-data.ts 1-8

Sections 4–6. **Line 6–7 ek bug ka sabak:** Benchmark experiment `draft` status mein rehta hai (`running` nahi), taaki **doosra Prism process** (jaise chalta hua dev server) uska rollup na chalaaye. Pehle aisa hua tha: dev server ka rollup aur benchmark ka rollup ek saath 1M events pe chale, aur section 5–6 ke numbers invalid ho gaye. Wo numbers discard kiye gaye, publish nahi.

**Current status (imaandari se):** Sections 1–4 clean measured hain. Sections 5 (1M events results) aur 6 (50k users simulation) machine ki memory kam hone ki wajah se abhi tak clean run nahi hue. `docs/benchmarks.md` mein ye saaf likha hai, aur `npm run bench` dobara chalane se file update ho jaayegi.
