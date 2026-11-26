# 12. `src/stats/`: haath se likhi statistics

Is folder mein koi library nahi. Normal distribution, t-distribution, chi-square: sab numerical methods se khud implement kiye, aur published tables se test kiye. Ye chapter thoda math-heavy hai, lekin har formula ke saath asli numbers diye hain.

## 12.1 Pehle intuition: A/B test ka sawaal

Control: 4000 users, 400 ne kharida (10.0%). Treatment: 4000 users, 460 ne kharida (11.5%). Farq 1.5 percentage points (15% relative lift). **Kya ye asli hai ya luck?**

Socho agar dono groups asal mein same hain (true rate 10.75%), toh sirf random chance se kitna farq dikh sakta hai? Statistics ye "noise ka size" (standard error) nikalti hai, aur dekhti hai ki observed farq noise ke kitne guna hai (z-score). Bahut zyada guna = luck se hona mushkil = shayad asli.

Prism ka asli code is example pe (ye numbers guide build karte waqt `src/stats` se calculate kiye):

| Cheez | Value |
|---|---|
| z statistic | 2.166 |
| p-value | 0.0303 |
| 95% confidence interval (difference) | +0.14 pp se +2.86 pp |
| Relative lift | +15% |

p = 0.03 < 0.05, aur interval mein 0 nahi hai, toh "significant". **Lekin** Prism ye verdict tabhi dikhayega jab planned sample size poora ho (peeking guard). 10% baseline pe 15% lift ke liye bhi... aage dekhenge.

## 12.2 `stats/math.ts`: distributions

@code src/stats/math.ts 1-15

### erfc aur normal CDF

@code src/stats/math.ts 17-42

- **erfc (complementary error function):** Normal distribution ka CDF isi se banta hai: `Φ(z) = 0.5 × erfc(−z/√2)`. Ye Numerical Recipes ka Chebyshev-fitted formula hai, error < 1.2 × 10⁻⁷.
- **Line 37:** Formula sirf positive z ke liye accurate hai; negative ke liye symmetry `erfc(−x) = 2 − erfc(x)`.
- **Coefficients:** Bahut saare decimal digits wale numbers ESLint ke `no-loss-of-precision` rule ko trigger karte the (JavaScript double itne digits rakh hi nahi sakta). Unhe float precision tak trim kiya gaya.

### Normal quantile (inverse CDF)

@code src/stats/math.ts 44-78

"Kaunsa z hai jiske neeche 97.5% area hai?" Jawab 1.96. Confidence intervals aur sample size ke liye chahiye.

- **Acklam's algorithm:** Teen regions: lower tail (p < 0.02425), center, upper tail. Har region mein rational function (polynomial / polynomial).
- **Lines 75–77: Newton step.** Ek baar refine karo apne hi `normalCdf` ke against. Isse `normalQuantile(normalCdf(x)) ≈ x` bahut precisely, aur dono functions aapas mein consistent.

### Incomplete beta aur t-distribution

@code src/stats/math.ts 125-151

- **logGamma (lines 80–93, yahan nahi dikhaya):** Lanczos approximation se Γ(x) ka log. Gamma function factorial ka generalization hai (Γ(n) = (n−1)!); log mein isliye ki bade numbers overflow na hon.
- **Incomplete beta (lines 125–133):** t-distribution ka CDF incomplete beta function se nikalta hai. Andar continued fraction (Lentz's method, lines 95–123, file mein dekho) chalti hai; `tiny = 1e-300` division-by-zero se bachata hai. Lines 130–132: continued fraction sirf ek side jaldi converge hota hai, doosri side symmetry `I_x(a,b) = 1 − I_{1−x}(b,a)`.
- **`tCdf` (line 136):** `df` fractional ho sakta hai (Welch test mein hota hai, jaise 24.99).
- **`tQuantile` (lines 142–151):** Bisection: −1000 se 1000 ke beech 100 baar aadha karo. CDF monotonic hai, toh hamesha converge. Simple aur bulletproof (fancy Newton ki zaroorat nahi).

### Chi-square tail

@code src/stats/math.ts 188-191

Chi-square distribution ka tail = `1 − P(k/2, x/2)` jahan P regularized lower incomplete gamma hai. x chhota ho toh series, bada ho toh continued fraction (dono ka convergence region alag). SRM test ka p-value isi se.

### mulberry32 PRNG

@code src/stats/math.ts 193-203

`Math.random()` ko seed nahi de sakte, toh simulations har baar alag result deti. **mulberry32** ek chhota, fast, seeded random generator hai. Same seed = same sequence, hamesha. Conformance vectors (seed 20261201), stats simulation aur tests sab isi se reproducible hain. `>>> 0` se 32-bit unsigned integer arithmetic, `Math.imul` se 32-bit multiplication.

## 12.3 `stats/tests.ts`: hypothesis tests

@code src/stats/tests.ts 1-37

**Fixed-horizon (lines 9–11):** Ye tests tabhi valid hain jab aap result **ek baar** dekho, planned sample pe. Ye limitation code ke header mein hi likhi hai.

**Lift bounds (lines 32–37):** Relative lift ka interval approx hai (control ki apni uncertainty ignore). Comment imaandari se kehta hai: "Good enough for display; the decision uses the difference test."

### Two-proportion z-test

@code src/stats/tests.ts 39-70

**Formulas:**

- p₁ = control conversions / n₁, p₂ = treatment / n₂, diff = p₂ − p₁.
- **Pooled p** = (c₁ + c₂)/(n₁ + n₂). Null hypothesis (koi farq nahi) maanta hai dono ka ek hi rate hai, toh test ke liye pooled SE: `√(p̂(1−p̂)(1/n₁ + 1/n₂))`.
- **z = diff / SE_pooled.** p-value = `2 × (1 − Φ(|z|))` (two-sided: farq dono direction mein ho sakta hai).
- **Confidence interval unpooled SE se:** `√(p₁(1−p₁)/n₁ + p₂(1−p₂)/n₂)`. Kyun alag? Interval asli farq ki range estimate karta hai, toh har group ka apna rate use hota hai. (Ye detail interview mein impress karti hai.)
- **Line 54:** SE zero (dono 0% ya 100%) toh z = 0, division by zero nahi.

### Sufficient statistics se mean aur variance

@code src/stats/tests.ts 72-83

`variance = (Σv² − (Σv)²/n) / (n−1)`. Ye rollup table ke `total` aur `total_sq` se seedha. **`Math.max(0, ...)`**: floating point rounding se kabhi variance thoda negative aa sakta hai (jaise −1e−12); zero pe clamp.

### Welch's t-test

@code src/stats/tests.ts 85-110

- **Kyun Welch, Student's t nahi?** Student's t maanta hai dono groups ka variance same hai. Revenue jaise metrics mein treatment ka variance alag ho sakta hai (discount se kuch log bahut zyada khareed lete hain). Welch ye assumption nahi karta.
- **Welch–Satterthwaite df (line 91):** `(v₁+v₂)² / (v₁²/(n₁−1) + v₂²/(n₂−1))`, jo fractional hota hai. Test mein ek known example ka df 24.99 hai.
- **Line 93 `safeDf`:** Degenerate cases (variance 0) mein NaN/Infinity se bachav.

### Bonferroni aur SRM

@code src/stats/tests.ts 112-141

- **Bonferroni:** 3 treatments vs control = 3 comparisons. Har ek alpha 0.05/3 = 0.0167 pe. Overall "kam se kam ek false positive" ka chance ≤ 5%.
- **SRM chi-square (lines 132–141):** `χ² = Σ (observed − expected)² / expected`, df = variants − 1. Threshold **0.001** (0.05 nahi): SRM check har experiment pe hamesha chalta hai, toh false alarms kam rakhne ke liye strict threshold. Industry convention.

**SRM example:** 50/50 configured, observed 5000 vs 5400. χ² = 15.38, p = 8.8 × 10⁻⁵ < 0.001 → **mismatch**. 400 users ka farq chhota lagta hai, lakin 10,400 mein ye random se hona bahut unlikely hai. Demo experiment `pricing-test` mein 1990 vs 2012: χ² = 0.12, p = 0.728, sab theek.

## 12.4 `stats/power.ts`: kitne users chahiye

@code src/stats/power.ts 1-42

**Formula (line 15)** conversion metric ke liye. Intuition: `n ∝ 1/MDE²`. MDE aadha karo toh **4 guna** users chahiye.

**Asli numbers (Prism ke function se):**

| Baseline | Relative MDE | Users per variant (α=0.05, power=0.8) |
|---|---|---|
| 10% | 20% (10% → 12%) | **3,841** |
| 10% | 5% (10% → 10.5%) | **57,763** |

Isliye chhote effects detect karna mehenga hai, aur isliye "do din mein experiment khatam" usually galat hota hai.

- **`durationDays`:** Total required / (daily traffic × allocation). "Is experiment ko 12 din lagenge."

@code src/stats/power.ts 44-75

`planExperiment` Bonferroni bhi lagata hai (line 63): zyada variants = har comparison ka alpha chhota = zyada users. Ye `/api/power` aur CLI `prism power` ke peeche hai.

## 12.5 `stats/results.ts`: imaandar report

### Report ka order

@code src/stats/results.ts 1-14

Order hi philosophy hai: **"Kya main kisi cheez pe bharosa kar sakta hoon?" se shuru, "effect kya hai?" pe khatam.**

### SRM pehle

@code src/stats/results.ts 56-86

- **`MIN_UNITS = 100` (line 56):** Power analysis kuch bhi bole, 100 se kam users pe kabhi verdict nahi.
- **Line 63–64:** Pehla variant = control. Bonferroni alpha.
- **Lines 66–77: SRM counts rollup se.** Pehle ye `exposures` table scan karta tha (1M rows pe slow). Ab rollup ke `units` se (rollup pehle hi gin chuka hai). Rollup abhi tak nahi hua toh fallback to exposures. Ye ek performance fix tha.
- **Lines 83–86:** SRM fail pe clear warning: "Assignment or logging is broken; do not trust these results."

### Peeking guard aur comparisons

@code src/stats/results.ts 101-161

- **Lines 110–116: Required sample control ke observed data se.** Conversion: control ka rate baseline; mean: control ka standard deviation. Matlab Prism experiment ke apne data se power calculation karta hai.
- **Line 117:** `max(required, 100)`.
- **Line 125 `progress`:** Har variant kitna poora hua (0 se 1). Dashboard isi se progress bar banata hai.
- **Line 128 `ready`:** **Har** variant ko required units chahiye. Ek bhi peeche hai toh not ready.
- **Line 131: Comparisons sirf `ready` pe.** Warna `comparisons: null`. Ye peeking guard hai: verdict data mein hai hi nahi, toh UI galti se bhi nahi dikha sakta.
- **Line 134–140:** Conversion → z-test, count/mean → Welch.
- **Lines 144–150 message:** Teen states: ready; not enough data (progress ke saath, jaise "need 3999 units per variant, have 1990"); ya baseline signal hi nahi (control mein 0 conversions, toh sample size estimate nahi ho sakta).
- **Line 146:** Ready lekin SRM fail = "computed, but invalid because of sample ratio mismatch".

### Final report

@code src/stats/results.ts 163-174

`analysis.note` har report mein: "p-values and intervals assume ONE look...". User ko har baar yaad dilaya jaata hai.

## 12.6 Peeking kyun khatarnak hai (simulation se proof)

Feature E (`scripts/simulate-stats.ts`) hazaaron fake experiments chalata hai jahan **koi asli farq nahi** (A/A tests), aur ginta hai kitni baar "significant" aaya:

| Scenario | False positive rate | Matlab |
|---|---|---|
| z-test, ek baar dekha | **4.58%** | ~5% expected: engine sahi hai |
| Welch test, ek baar | **4.72%** | Sahi |
| 10 baar dekha, pehle significant pe ruke | **19.6%** | Peeking ne galti 4 guna kar di |
| 4 comparisons, bina correction | **16.73%** | Multiple testing problem |
| 4 comparisons, Bonferroni | **4.03%** | Correction kaam karta hai |
| SRM false alarm, sahi 50/50 split (20k / 200k units) | **0.05% / 0.10%** | Threshold 0.001 ke barabar |

Aur jab asli effect **hai** (+10% relative lift, power calculation wale sample pe: 14,751 users per arm): **78.5%** baar detect hua, target 80% ke kareeb (±1.8 Monte Carlo margin).

**SRM detection sample size pe depend karta hai:** Jab treatment ke 2% users chupke se kho jaayein (jaise exposure log hone se pehle crash), toh 20,000 units pe ye sirf **3.48%** baar pakda gaya, aur 2,00,000 pe **89.5%**. Matlab chhote experiments mein SRM check kamzor hai, ye bhi docs mein likha hai.

> Poori table `npm run simulate-stats` se 7.1 second mein aati hai (seed 12345, 4000 simulations per scenario), aur ye numbers is guide ke build ke din dobara chala ke verify kiye gaye.

!> **Interview tip:** "Aapne peeking kaise handle kiya?" → "Fixed-horizon tests ke saath sabse simple safe tareeka: power analysis se required sample nikaalo, aur tab tak verdict API response mein hi mat bhejo. Maine simulation se dikhaya ki 10 looks se false positives 5% se ~20% ho jaate hain. Production platforms sequential testing (always-valid p-values) use karte hain jo continuous monitoring allow karta hai; wo mere out-of-scope list mein hai."
