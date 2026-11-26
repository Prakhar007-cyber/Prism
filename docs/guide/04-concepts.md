# 6. Core concepts: wo ideas jin pe sab kuch tika hai

Code mein jaane se pehle, ye 8 concepts clear hone chahiye. Har file inhi mein se kisi na kisi ko implement karti hai.

## 6.1 Project, environment, API key

- **Project:** Ek product (jaise "Demo shop"). Uski unique `key` hoti hai.
- **Environment:** Project ke andar `dev`, `prod` jaise alag duniya. Har environment ke **apne** flags, versions, experiments aur keys hain. Dev mein kuch bhi karo, prod pe asar nahi.
- **API keys:** Har environment ki teen tarah ki keys:

| Key type | Kaun use karta hai | Kya kar sakta hai |
|---|---|---|
| `server` | Backend services (Node SDK) | Config padhna, stream, events bhejna |
| `client` | Browser/mobile (public) | Evaluate aur events (secrets nahi) |
| `admin` | CLI, dashboard, CI | Flags change, experiments, insights |
| root (`PRISM_ROOT_KEY`) | Setup | Sab kuch, projects banana bhi |

Keys database mein **SHA-256 hash** ke roop mein store hoti hain, plain text nahi. Agar DB leak ho jaaye toh bhi keys use nahi ki ja sakti.

## 6.2 Config document aur immutable versions

Ek environment ka poora state ek JSON document hai:

```json
{
  "flags":       { "checkout-v2": { ...flag... }, "express-pay": { ... } },
  "segments":    { "beta-testers": { "included": ["user-1"], "condition": { ... } } },
  "experiments": { "pricing-test": { "flagKey": "pricing-page", "layer": { ... }, "variants": [ ... ] } }
}
```

Har publish pe ek **naya row** `config_versions` table mein banta hai: `(env_id, version, doc, published_at, created_by, message)`. Purane rows ko koi bhi chhoo nahi sakta, kyunki ek **Postgres trigger** UPDATE aur DELETE pe error throw karta hai. Matlab immutability sirf "code mein dhyaan rakhna" nahi hai, **database guarantee** hai.

> **Analogy:** Git commits jaisa socho. Har commit poore project ka snapshot hai, purane commits badle nahi jaate, aur "revert" bhi ek naya commit hota hai. Prism ka rollback bhi exactly yahi karta hai.

## 6.3 Flag ka anatomy

Ek flag mein ye fields hain (`src/core/types.ts`):

| Field | Matlab | Example |
|---|---|---|
| `key` | Naam | `checkout-v2` |
| `type` | boolean / string / json | `boolean` |
| `variations` | Possible values | `[{key:"on",value:true},{key:"off",value:false}]` |
| `enabled` | Flag chalu hai? | `true` |
| `killSwitch` | Emergency band | `false` |
| `offVariation` | Band hone pe kya serve ho | `off` |
| `salt` | Hashing ke liye | `checkout-v2-salt` |
| `overrides` | Specific users ke liye fixed | `{ "qa-user": "on" }` |
| `prerequisites` | Doosre flags pe dependency | `[{flagKey:"checkout-v2", variation:"on"}]` |
| `rules` | Targeting rules (order matters) | country = IN → on |
| `fallthrough` | Baaki sab ke liye | rollout on 10% / off 90% |

## 6.4 Evaluation order (sabse important 8 steps)

Jab poocha jaata hai "user U ko flag F ka kya variant mile?", engine ye order follow karta hai. **Jo step pehle decide kar de, wahi jeet-ta hai:**

| # | Step | Result | Reason |
|---|---|---|---|
| 1 | Flag exist nahi karta | `null` | `FLAG_NOT_FOUND` |
| 2 | Kill switch on | `offVariation` | `KILL_SWITCH` |
| 3 | Flag disabled | `offVariation` | `OFF` |
| 4 | User ka override hai | override wala variant | `OVERRIDE` |
| 5 | Koi prerequisite fail | `offVariation` | `PREREQUISITE_FAILED` |
| 6 | Pehla matching rule | rule ka serve (fixed ya rollout) | `RULE_MATCH` |
| 7 | Running experiment, user layer range mein | experiment ka weighted variant | `EXPERIMENT` |
| 8 | Kuch match nahi | fallthrough serve | `FALLTHROUGH` |

**Kyun ye order?**

- Kill switch sabse upar, kyunki emergency mein kuch bhi use override na kare.
- Override rules se pehle, taaki QA engineer khud ko force kar sake.
- Prerequisites rules se pehle: agar `express-pay` ke liye `checkout-v2 = on` zaroori hai, aur user ko checkout-v2 nahi mila, toh express-pay ka koi rule matter nahi karta.
- Experiment fallthrough se just pehle: targeting rules (jaise "internal users ko hamesha on") experiment se pehle apply hote hain, aur baaki "normal" traffic experiment mein jaata hai.

## 6.5 Bucketing: random lekin deterministic

Rollout "10% users ko on" ka matlab kaise implement karein? Har request pe `Math.random() < 0.1` nahi kar sakte, kyunki tab same user ko kabhi on kabhi off milega. Chahiye **"random jaisa, lekin har baar same"**. Iske liye hashing:

```
bucket = parseInt( SHA-256("flagKey:salt:userKey").slice(0, 8), 16 ) % 10000
```

**Asli example** (ye numbers is guide ke build ke waqt calculate kiye gaye):

| Input string | SHA-256 ke pehle 8 hex | Decimal | mod 10000 = bucket |
|---|---|---|---|
| `checkout-v2:checkout-v2-salt:user-42` | `8dbd5550` | 2,377,995,600 | **5600** |
| `checkout-v2:checkout-v2-salt:user-7` | `a9000f94` | 2,835,353,492 | **3492** |
| `checkout-v2:checkout-v2-salt:user-1001` | `4d028130` | 1,292,009,776 | **9776** |

Ab rollout `[on: 1000, off: 9000]` (weights basis points mein, 10000 = 100%) ka matlab: bucket 0–999 → on, 1000–9999 → off. user-42 (5600) → **off**. Ye wahi answer hai jo dashboard mein "bucket 5600/10000, FALLTHROUGH, off" dikha tha.

**Uniform hai ya nahi?** 1,00,000 fake users pe check kiya: 10% rollout mein 9,984 users aaye (expected 10,000), 30% mein 29,821 (expected 30,000). Bilkul sahi.

### Monotonic ramps (bahut important property)

Weights list order mein lagte hain, 0 se shuru. Toh `on` ka weight 1000 → 3000 karne ka matlab hai `on` ki range [0, 1000) se [0, 3000) ho gayi. **Jo users pehle on the (bucket < 1000), wo ab bhi on hain** (bucket < 3000). Ramp up karne se users sirf **jud-te** hain, koi user on se off nahi hota. Ye property test mein 1,00,000 users pe verify ki gayi hai.

> **Kyun zaroori:** Agar ramp 10% → 20% karne pe kuch purane users off ho jaayein, toh unka experience flicker karega (kal naya checkout, aaj purana). Ye users ko confuse karta hai aur experiments ko kharab karta hai.

### Salt kyun?

Agar har flag sirf `userKey` hash kare, toh jo user ek flag ke 10% mein hai, wahi har flag ke 10% mein hoga. Wahi "lucky" users har naye feature ke guinea pig ban jaayenge, aur experiments correlated ho jaayenge. `flagKey:salt` prefix se har flag ka bucket **independent** hai.

## 6.6 Experiments aur layers

Experiment ek flag pe chalta hai, aur do buckets use karta hai:

1. **Layer bucket** = `bucket(layer.key, layer.salt, unitKey)`: decide karta hai ki user experiment mein **hai ya nahi**. Experiment layer ki ek range `[start, end)` own karta hai, jaise [0, 8000) = 80% traffic.
2. **Variant bucket** = `bucket(experiment.key, experiment.salt, unitKey)`: decide karta hai ki **kaunsa variant**.

**Layer** mutually exclusive experiments ke liye hai. Maan lo `checkout-layer` mein do experiments hain: A owns [0, 5000), B owns [5000, 10000). Ek user ka layer bucket ek hi hoga, toh wo ya A mein hoga ya B mein, dono mein kabhi nahi. Isse interaction ka risk hi khatam.

**Unit:** Assignment kis cheez pe ho: `user` (context key), `org` ya `device` (context attributes se). B2B product mein `org` unit lo taaki ek company ke saare employees same variant dekhein.

## 6.7 Events: exposure, conversion, eval sample

| Event | Kab bhejte hain | Kahan jaata hai |
|---|---|---|
| `exposure` | Jab user ko pehli baar flag/experiment ka variant mila | `exposures` table (results ka base) + `contexts` (simulator ke liye) |
| `conversion` / `custom` | Jab user ne metric wala kaam kiya (purchase, click) | `events` table |
| `eval_sample` | 0.1% evaluations ka sample, version ke saath | Drift auditor |

**Rule:** Experiment results mein sirf wahi conversions gine jaate hain jo user ke **pehle exposure ke baad** hue. Pehle wale events ka variant se koi lena-dena nahi.

## 6.8 Statistics: 5 minute mein

- **Conversion metric** (haan/na, jaise purchase kiya?): rate = converters / units. Test: **two-proportion z-test**.
- **Mean metric** (number, jaise revenue): average aur variance. Test: **Welch's t-test** (dono groups ka variance alag maan ke).
- **p-value:** "Agar asli mein koi farq nahi hota, toh itna ya isse bada farq luck se dikhne ka chance." Chhota p (< alpha, jaise 0.05) = farq shayad asli hai.
- **Confidence interval:** Asli farq ki likely range. Agar 0 range mein hai, toh "koi clear farq nahi".
- **Power aur sample size:** Pehle se decide karo ki kitna farq (MDE) pakadna hai, phir formula batata hai kitne users chahiye. Prism isi number tak verdict chhupata hai.
- **SRM:** Users ka split expected ratio se bahut alag (chi-square test, p < 0.001) = pipeline mein bug.
- **Bonferroni:** k comparisons hain toh har ek ke liye alpha/k use karo.

**Sufficient statistics:** Ek variant ke liye sirf `n`, `Σv` (sum), `Σv²` (sum of squares) aur converters store karo, aur in se mean, variance, rate sab nikal aata hai: `mean = Σv/n`, `variance = (Σv² − (Σv)²/n)/(n−1)`. Isliye rollup table chhota rehta hai, chahe events crore mein hon.

Detail Chapter 12 mein.
