# Statistics in Prism, explained

This explains every formula the stats engine uses (`src/stats/`), when each is valid, and where it
breaks. It assumes no statistics background.

## The question an experiment answers

Users are randomly split into **control** (the current experience) and one or more **treatments**.
We measure a metric per user and ask whether the difference between groups is bigger than random
noise would usually produce.

- **Null hypothesis (H0):** the treatment has no effect. Any difference is luck.
- **p-value:** if H0 were true, the probability of seeing a difference at least this large.
  A small p-value means "this would be surprising if nothing were going on".
- **alpha (α, default 0.05):** the p-value cutoff for calling a result significant. It is also
  the **false positive rate** you accept: with α = 0.05, about 1 in 20 experiments with no real
  effect will still look significant.
- **Power (default 0.8):** the probability of detecting an effect when it really exists and is at
  least the **minimum detectable effect (MDE)**.

## Metric types and how a user's value is computed

For each unit (user, org or device) exposed to the experiment, only events **after its first
exposure** count. Events before exposure cannot have been caused by the variant.

| type | value per unit | test used |
|---|---|---|
| conversion | 1 if the unit had at least one matching event, else 0 | two-proportion z-test |
| count | number of matching events | Welch's t-test |
| mean | sum of matching event values (e.g. revenue) | Welch's t-test |

The rollup job stores only `n`, `Σv`, `Σv²` and the number of converters per variant. That is
enough for everything below: `mean = Σv / n`, `variance = (Σv² − (Σv)²/n) / (n − 1)`.

## Two-proportion z-test (conversion metrics)

Control converts `x₁` of `n₁` units (rate `p₁ = x₁/n₁`), treatment `x₂` of `n₂` (`p₂`).

```
pooled p  = (x₁ + x₂) / (n₁ + n₂)
SE₀       = sqrt( p(1−p) · (1/n₁ + 1/n₂) )             standard error if H0 is true
z         = (p₂ − p₁) / SE₀
p-value   = 2 · (1 − Φ(|z|))                            Φ = standard normal CDF
```

The **confidence interval** for the difference uses each group's own rate (unpooled), because
it describes the world where the rates may differ:

```
SE  = sqrt( p₁(1−p₁)/n₁ + p₂(1−p₂)/n₂ )
CI  = (p₂ − p₁) ± z(1−α/2) · SE                         z(0.975) = 1.96
```

**Relative lift** = `(p₂ − p₁) / p₁`. Its interval is shown as the difference CI divided by `p₁`.
This is an approximation that ignores the uncertainty in `p₁`, so treat it as display only. The
decision uses the difference test.

**Valid when** each group has roughly 10+ conversions and 10+ non-conversions (the normal
approximation holds). The peeking guard's minimum of 100 units per variant, plus the
power-derived sample size, keeps us well inside this.

Worked example (also a unit test): 100/1000 vs 130/1000 gives pooled p = 0.115,
SE₀ = 0.014267, z = 2.103, p = 0.0355.

## Welch's t-test (count and mean metrics)

```
SE  = sqrt( s₁²/n₁ + s₂²/n₂ )                           s² = sample variance
t   = (mean₂ − mean₁) / SE
df  = (s₁²/n₁ + s₂²/n₂)² / ( (s₁²/n₁)²/(n₁−1) + (s₂²/n₂)²/(n₂−1) )     Welch–Satterthwaite
p   = 2 · (1 − T_df(|t|))                               T = Student's t CDF
CI  = (mean₂ − mean₁) ± t_df(1−α/2) · SE
```

Unlike Student's t-test, Welch does not assume both groups have the same variance. A treatment
that makes some users spend much more changes the variance too, so Welch is the safe default.

**Valid when** samples are large enough for the central limit theorem to make the mean roughly
normal. Revenue is very skewed (most users spend 0), which needs larger samples. Our simulation
below uses exactly that kind of skewed data and still measures a 4.7% false positive rate.

## Multiple treatments: Bonferroni correction

With 3 treatments each tested at α = 0.05, the chance that *at least one* looks significant by
luck is much higher than 5%. Bonferroni tests each comparison at `α / m` (m = number of
treatment-vs-control comparisons), which keeps the overall (family-wise) error at or below α.
It is conservative (slightly less power) but simple and always valid.

## Sample ratio mismatch (SRM)

If you configured 50/50 but observe 10,000 vs 10,600 units, the split itself is broken: a bug,
bots, a redirect that loses users, a crash in one variant before the exposure is logged. Results
computed on a broken split are biased in unknown ways, **however significant they look**.

```
expected_i = total · weight_i / Σ weights
χ²         = Σ (observed_i − expected_i)² / expected_i
p          = P(χ²_{k−1} > χ²)                           k = number of variants
```

Prism flags SRM when p < 0.001 (a strict threshold, because a false alarm stops a valid
experiment). A flagged SRM marks the whole report `trustworthy: false` with a prominent warning.

**Limit (measured below):** SRM detection power depends on sample size. Losing 2% of treatment
units is invisible at 20,000 units (detected 3.5% of the time) but caught 89.5% of the time at
200,000 units.

## Power analysis and the peeking guard

How many units per variant are needed to detect a relative lift `MDE` with power `1−β`?

```
conversion:  p₁ = baseline, p₂ = baseline · (1 + MDE), p̄ = (p₁ + p₂)/2
             n = ( z(1−α/2)·sqrt(2p̄(1−p̄)) + z(1−β)·sqrt(p₁(1−p₁) + p₂(1−p₂)) )² / (p₂ − p₁)²
mean:        n = 2 · (z(1−α/2) + z(1−β))² · σ² / δ²      δ = baseline mean · MDE
duration:    days = n · variants / (daily units · allocation)
```

Textbook checks (unit tests): 10% baseline, +20% MDE → 3,841 per variant; σ = 1, δ = 0.5 → 63.

**Peeking guard.** All the tests above are *fixed-horizon*: their error rates hold only if you
look once, at a sample size decided in advance. Checking every day and stopping as soon as
p < 0.05 gives the noise many chances to cross the line. Our simulation measured a **19.6% false
positive rate** with 10 looks, four times the promised 5%. So Prism computes the required sample
size from the control's observed baseline (or variance) and the experiment's MDE, and **withholds
comparisons** until every variant reaches it (and at least 100 units). The API labels every
report `"method": "fixed-horizon"`.

Limit: the required n is estimated from the control's *observed* baseline, which is itself noisy
early on. Sequential methods (always-valid p-values, alpha spending) would allow safe early
stopping. They are not implemented; see the README's limitations.

## Interaction test (feature D)

For experiments A and B sharing units, split A's units into 4 cells by (A variant, B variant):

```
effect₀ = mean(A=T, B=C) − mean(A=C, B=C)        A's effect among B-control users
effect₁ = mean(A=T, B=T) − mean(A=C, B=T)        A's effect among B-treatment users
DiD     = effect₁ − effect₀
SE      = sqrt( Σ over the 4 cells of variance/n )
z       = DiD / SE,  p = 2(1 − Φ(|z|)),  Bonferroni across all pairs tested
```

Limit: each cell holds only about a quarter of the overlap, so interaction tests have much less
power than main-effect tests. "No interaction detected" is weak evidence. Cells under 200 units
report "not enough data".

## How the distributions are computed

No stats library is used. `src/stats/math.ts` implements `erfc` (Chebyshev approximation, error
< 1.2e-7), the normal quantile (Acklam's algorithm plus one Newton step), the Student's t CDF via
the regularized incomplete beta function (continued fraction), and the chi-square tail via the
regularized incomplete gamma function. `tests/unit/stats.test.ts` checks them against published
normal, t and chi-square table values. The Welch example's t and df were cross-checked with
Python's `statistics` module.

## Measured behaviour (feature E)

`npm run simulate-stats` runs Monte Carlo simulations through the same functions the API uses
(seeded, reproducible). Measured on this machine (12th Gen Intel i3-1215U, Node 24, 7.4 s):

| scenario | setup | measure | measured (95% MC margin) | target |
|---|---|---|---|---|
| A/A conversion, z-test | 4000 sims × 5000/arm, p=10% | false positive rate | 4.58% (±0.65) | 5% |
| A/A revenue, Welch's t | 4000 sims × 5000/arm, skewed | false positive rate | 4.72% (±0.66) | 5% |
| A/B +10% lift, z-test | 2000 sims × 14751/arm (power calc) | power | 78.50% (±1.80) | 80% |
| A/A with peeking (10 looks) | 4000 sims, stop at first p<0.05 | false positive rate | 19.60% (±1.23) | 5% if no peeking |
| 4 treatments vs control, uncorrected | 4000 sims × 3000/arm | family-wise error | 16.73% (±1.16) | below 18.5% (shared control) |
| 4 treatments vs control, Bonferroni | 4000 sims × 3000/arm | family-wise error | 4.03% (±0.61) | ≤ 5% |
| SRM, correct 50/50 split | 4000 sims × 20000 units | false alarm rate | 0.05% (±0.07) | 0.1% |
| SRM, 2% of treatment lost | 4000 sims × 20000 units | detection rate | 3.48% (±0.57) | grows with n |
| SRM, correct 50/50 split | 1000 sims × 200000 units | false alarm rate | 0.10% (±0.20) | 0.1% |
| SRM, 2% of treatment lost | 1000 sims × 200000 units | detection rate | 89.50% (±1.90) | grows with n |

How to read it:
- False positive rates sit at or slightly under 5%, as they should.
- Power is 78.5% against a planned 80%, within Monte Carlo error of the target. The sample-size
  formula is an approximation.
- Peeking roughly quadruples false positives. That is the reason for the peeking guard.
- "Uncorrected" is below the naive 1 − 0.95⁴ = 18.5% because all comparisons share one control
  group, which correlates them. Bonferroni brings it under 5%.
- SRM rarely false-alarms, but small losses need large samples to detect.
