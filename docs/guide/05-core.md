# 7. `src/core/`: pure engine (har file detail mein)

Ye folder Prism ka dil hai. Iski sabse khaas baat: **koi I/O nahi**. Na database, na network, na `Date.now()`, na random. Sirf data in, data out. Isi wajah se:

- Server aur Node SDK **same code** use karte hain (SDK isi folder ko import karta hai).
- Har function unit test karna aasaan hai.
- Time-travel, simulator, drift auditor possible hain (same input = same output).

## 7.1 `core/types.ts`: config document ka shape

**Kya karta hai:** Zod schemas define karta hai, aur unse TypeScript types nikaalta hai (`z.infer`). Ek hi jagah se runtime validation aur compile-time types dono.

### Condition: recursive type

@code src/core/types.ts 18-39

**Samjho:**

- **Line 21–25:** Condition chaar tarah ki ho sakti hai: attribute check (`country eq IN`), segment check, `all` (AND), `any` (OR). `all`/`any` ke andar phir conditions, isliye ye **recursive** hai: `(country = IN AND (plan = pro OR segment beta))`.
- **Line 27:** `z.lazy()` zaroori hai kyunki schema khud ko refer karta hai. Bina lazy ke JavaScript "used before defined" error dega.
- **Line 32:** `values` hamesha array hai, kam se kam ek element. `in` operator ke liye kai values, `eq` ke liye pehla.
- **`negate`:** Kisi bhi condition ko ulta karne ke liye (NOT).

### Weights aur serve

@code src/core/types.ts 41-56

- **Line 42–45:** Weights basis points mein (1 bp = 0.01%), aur `refine` ensure karta hai ki total exactly 10000 ho. 99.99% ya 100.01% wala rollout publish hi nahi ho sakta.
- **Line 47:** `Serve` ya toh fixed variation hai (`{variation: "on"}`) ya rollout (`{rollout: [...]}`). Ye **discriminated union** hai: code `'variation' in serve` se pehchanta hai.

### Flag schema

@code src/core/types.ts 58-79

- **`.default(...)`** se purane documents (jinme koi field nahi tha) bhi valid rehte hain. Ye schema evolution ka simple tareeka hai.
- **`key` regex** (line 12–16 mein define): sirf letters, digits, `_ . : -`. Kyunki keys URLs mein, Redis keys mein aur hash input mein jaati hain; spaces ya `/` problem karte.

### Experiment config, ConfigDoc, ChangeSet

@code src/core/types.ts 81-111

- **Line 81 comment:** Document mein experiment ka sirf **evaluation-relevant** hissa hai (flag, salt, unit, layer range, variants). Metrics, MDE, alpha jaise metadata Postgres ke `experiments` table mein hain. Isse SDK ko bhejne wala config chhota rehta hai.
- **Line 105–110: ChangeSet.** Draft poora document nahi, sirf **badlav** store karta hai. `null` ka matlab delete. Publish ke time current version pe apply hota hai. Isse do log alag-alag flags pe draft bana sakte hain bina ek doosre ka kaam overwrite kiye.

### Evaluation result

@code src/core/types.ts 119-140

`reason.kind` har evaluation ka "kyun" hai. `trail` sirf tab bharta hai jab `explain: true` ho (performance ke liye: normal evaluation mein strings banana mehenga hai).

## 7.2 `core/hash.ts`: bucketing

**Kya karta hai:** User ko 0–9999 ka deterministic bucket deta hai, aur bucket ko weighted variation mein map karta hai.

@code src/core/hash.ts

**Line-by-line:**

- **Line 4:** Poora formula comment mein. Doosri language ke SDK ko sirf ye ek line chahiye.
- **Line 12–13:** Bias ka imaandar hisaab. 2³² = 4,294,967,296, jo 10000 se exactly divide nahi hota. Isliye kuch buckets ko 1 extra hash value milti hai: ~0.0002% bias. Koi experiment itna chhota farq detect nahi kar sakta.
- **Line 23:** `${key}:${salt}:${unitKey}`. Separator `:` important hai. Python port mein separator galat kiya toh conformance suite ne 4,700 mismatches pakde (Chapter 19).
- **Line 24:** Pehle 8 hex = 32 bits. JavaScript numbers 53 bits tak exact hain, toh `parseInt` safe hai. (Zyada hex chars lete toh precision issue aata.)
- **Lines 36–44: `pickWeighted`.** Weights ko order mein jodta jaata hai. Weights [on:2000, off:8000]: bucket 1500 < 2000 → on; bucket 5000 → 2000 se bada, 10000 se chhota → off.
- **Line 42 comment:** "Unreachable" fallback. Validation ensure karta hai ki sum 10000 hai, lekin defensive programming ke liye last variation return.
- **Lines 47–56: `resolveServe`.** Fixed variation ke liye hash bhi nahi karta (fast path). Rollout ke liye bucket bhi lautata hai, taaki `why` output mein dikhe.

!> **Interview tip:** "SHA-256 kyun, MurmurHash kyun nahi?" Jawab: SHA-256 har language ki standard library mein hai (Node `crypto`, Python `hashlib`, Go `crypto/sha256`), toh naye SDK ko koi dependency nahi chahiye, aur output har jagah bit-for-bit same. Speed ka farq yahan matter nahi karta: poora evaluation 1.6 µs hai.

## 7.3 `core/conditions.ts`: targeting operators

**Kya karta hai:** Ek condition tree ko user context pe evaluate karta hai, aur optional `trail` mein human-readable steps likhta hai.

### Semantics (comment block)

@code src/core/conditions.ts 1-13

Ye comment ek **spec** hai, jise Python evaluator ne exactly copy kiya. Teen important rules:

1. **Missing attribute = false, negate ke baad bhi.** Agar `country` pata hi nahi, toh `country != IN` bhi false. Kyun? Kyunki "jinka country IN nahi hai" bolte waqt hum un users ko include nahi karna chahte jinka country unknown hai.
2. **Type-strict equality.** `"1"` aur `1` alag. `true` aur `1` alag. Python mein `True == 1` true hota hai, aur ye bug conformance suite ne pakda (29 vectors fail hue).
3. **Regex safety.** ReDoS (Regular expression Denial of Service) se bachav.

### Regex safety check

@code src/core/conditions.ts 27-49

- **Line 31:** Ek regex jo dusre regex ko check karta hai: `(…+…)+` jaisa pattern, yaani quantified group ke andar quantifier. Ye "catastrophic backtracking" ka classic shape hai: `(a+)+$` input `aaaaaaaaaaaaaaaaaaaaaaaa!` pe exponential time leta hai aur server hang.
- **Line 33:** Invalid regex compile karke dekho.
- **Line 40–49: Cache.** Har evaluation pe `new RegExp()` mehenga hai, toh compile karke Map mein rakho. 1000 se zyada patterns ho jaayein toh clear (memory bound).

### Operators

@code src/core/conditions.ts 51-100

- **Line 52 `sameValue`:** `typeof a === typeof b && a === b`. Type-strict.
- **`in` (line 81):** Kisi bhi value se match ho toh true.
- **`contains`, `startsWith`:** Sirf strings pe; number pe false (crash nahi).
- **`gt`/`lt`:** Sirf numbers. `"10" > 9` jaise JavaScript ke weird coercion se bachne ke liye.
- **`semverGt` (lines 55–72):** `2.1.0 > 2.0.9`. String comparison galat hota (`"10.0.0" < "9.0.0"` as strings). Pre-release: `1.0.0 > 1.0.0-beta`.
- **`regex` (line 92):** Input 1024 chars tak; zyada lamba input pe false. Ye bhi DoS se bachav.
- **`default: false`:** Unknown operator pe false, crash nahi.

### Condition tree evaluation

@code src/core/conditions.ts 102-153

- **Line 103:** Special attribute `key` = context ki key. Isse `key startsWith "test-"` jaise rules bante hain.
- **Line 117:** `MAX_DEPTH = 16`. Bahut deep nesting (ya segments ka loop) se stack overflow nahi hoga.
- **Line 118–119:** `every` aur `some` short-circuit karte hain: AND mein pehla false milte hi ruk jaata hai.
- **Line 128:** Missing attribute ka rule yahan implement hai: `undefined`/`null` pe seedha `false`, negate apply hi nahi hota.
- **Line 133–136:** Trail line, jaise `country eq ["IN"] (actual "BR") -> false`. `trail?.push`: agar trail undefined hai (normal evaluation) toh kuch nahi hota, zero cost.
- **Lines 140–153 `matchSegment`:** Order: excluded list (hamesha bahar) → included list (hamesha andar) → segment ki condition. Excluded sabse pehle taaki "beta testers mein sab, sirf is ek user ko chhod ke" possible ho.

## 7.4 `core/evaluate.ts`: reference evaluator

**Kya karta hai:** Poora evaluation algorithm. Ye file pure system ki sabse important 147 lines hain.

### Compile step

@code src/core/evaluate.ts 23-46

- **`compile` (line 31):** Ek version ke liye ek baar chalta hai, har evaluation pe nahi. Segment ki `included`/`excluded` arrays ko `Set` mein convert karta hai (lookup O(1) instead of O(n)), aur `experimentByFlag` map banata hai.
- **Kyun zaroori:** Agar segment mein 10,000 users included hain, toh har evaluation pe array search 10,000 comparisons. Set se ek hash lookup.
- **`unitKeyFor` (line 42):** Experiment unit `user` ho toh context key; `org`/`device` ho toh attribute. Agar attribute missing hai toh `null`, aur user experiment mein enroll nahi hota (galat unit pe assign karne se behtar).

### Public functions

@code src/core/evaluate.ts 48-71

- **`evaluate` (line 50):** `explain` true ho toh trail ki pehli line: version, flag, user.
- **`evaluateAll` (line 55):** Ek context ke liye saare flags ek saath, bina trail. Abhi code mein koi ise call nahi karta (`/v1/evaluate` route aur simulator `evaluate` ko loop mein bulate hain); ye "all flags for a user" API ke liye rakha gaya public helper hai. Interview mein imaandari se: unused export.
- **`result` helper (line 61):** Variation key se value dhoondta hai, trail mein final line (`=> RULE_MATCH: variation "on"`) likhta hai, aur result object banata hai.

### Main algorithm

@code src/core/evaluate.ts 73-147

Ab 8 steps code mein:

- **Lines 80–84 (step 1):** Flag nahi mila toh `FLAG_NOT_FOUND`. SDK isi pe user ka default value return karta hai.
- **Line 85 (step 2):** Kill switch.
- **Line 86 (step 3):** Disabled.
- **Lines 88–89 (step 4):** Override: `flag.overrides[ctx.key]`. Object lookup, O(1).
- **Lines 93–104 (step 5):** Har prerequisite flag ko **recursively** evaluate karo (`depth + 1`). Agar uska variation required wale se alag hai, toh off. `MAX_PREREQ_DEPTH = 10` ek "second line of defence" hai; asli protection publish ke time cycle detection (graph.ts) hai.
- **Lines 106–118 (step 6):** Rules order mein. Pehla match jeet-ta hai. Rule ka serve fixed ya rollout ho sakta hai (jaise "India users ko 50% rollout").
- **Lines 120–142 (step 7):** Experiment. Pehle layer bucket (line 128), range check (line 129), phir alag variant bucket (line 134). Do alag buckets kyun? Agar same bucket use karte toh layer ke andar ki position variant decide karti, aur layer range ke saath variant ratio skew ho jaata. Do independent hashes = do independent decisions.
- **Lines 144–146 (step 8):** Fallthrough.

> **Note karo:** Rules ka rollout `flag.key` + `flag.salt` se bucket karta hai (line 110), aur experiment `exp.key` + `exp.salt` se. Matlab experiment start/stop karne se flag ke normal rollout buckets nahi badalte.

## 7.5 `core/graph.ts`: validation aur dependency graph

**Kya karta hai:** Publish se pehle document check karta hai, prerequisite cycles dhoondta hai, aur dependency graph (kaun kis pe depend karta hai) nikaalta hai.

### applyChanges

@code src/core/graph.ts 12-27

Draft ka change set current document pe lagata hai. **Naya object banata hai** (spread `{...doc.flags}`), original ko mutate nahi karta. Ye zaroori hai kyunki original document cache mein bhi ho sakta hai; mutate karte toh live config chupke se badal jaata.

### Cycle detection (DFS)

@code src/core/graph.ts 50-72

Classic **three-color DFS**:

- `visiting` = abhi stack pe hai (grey), `done` = poora explore ho gaya (black), map mein nahi = unvisited (white).
- **Line 56:** Agar `visiting` node dobara mila, toh cycle hai. `stack.slice(stack.indexOf(key))` exact cycle path lautata hai, jaise `a -> b -> c -> a`, taaki error message useful ho.
- Complexity O(V + E): har flag aur har prerequisite edge ek baar.

### dependentsOf (BFS)

@code src/core/graph.ts 74-89

"Agar `checkout-v2` badle toh kaun-kaun affect hoga?" Queue-based BFS: pehle direct dependents, phir unke dependents (transitive). `express-pay` checkout-v2 pe depend karta hai, toh checkout-v2 ka rollout badalna express-pay ko bhi badal dega. Simulator yahi use karta hai.

### validateDoc

@code src/core/graph.ts 95-154

Ye function errors ki **list** lautata hai (pehli error pe rukta nahi), taaki user ek baar mein saari problems dekh le:

- Har referenced variation exist kare (offVariation, fallthrough, overrides, rules).
- Duplicate variation keys nahi.
- Rules mein referenced segments exist karein.
- Har regex safe ho (rules aur segments dono mein).
- Prerequisite flag aur uska variation exist kare.
- Koi cycle nahi.
- Ek flag pe ek hi running experiment.
- Layer range khaali na ho, aur ek layer mein do experiments ki ranges overlap na karein (line 149: classic interval overlap check `a.start < b.end && b.start < a.end`).

### impactOf

@code src/core/graph.ts 156-192

`prism impact` aur dashboard ka "dependency graph" panel. Upstream prerequisite **tree** (recursive, `seen` set se loop protection), downstream dependents (direct ya indirect), segments, aur experiments with layer ranges.
