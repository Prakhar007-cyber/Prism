# 15. `packages/`: SDKs

SDK wo library hai jo aapki application import karti hai. Prism ke paas do hain: ek poora **Node SDK** aur ek chhota **Python evaluator** (sirf evaluation, conformance check ke liye).

## 15.1 Node SDK ka design

@code packages/sdk-node/src/index.ts 1-17

**Teen important ideas:**

1. **Local evaluation (line 4–5):** `variation()` call pe **koi network nahi**. Config memory mein hai, evaluation server wala hi code (`src/core`) karta hai. Isliye 1.6 µs. Agar har flag check pe HTTP call hota (0.4+ ms), toh ek page jo 20 flags check karta hai 8+ ms slow ho jaata.
2. **Snapshot ke teen sources (lines 7–12):** bootstrap → network → disk. Server down ho toh bhi app last known config se chalti hai.
3. **Events automatic (lines 14–16):** Exposure tracking, conversions, aur drift samples.

## 15.2 `sdk-node/src/index.ts`: PrismClient

### Options aur constructor

@code packages/sdk-node/src/index.ts 50-66

- **`evaluator` test hook (options mein, lines 38–39; constructor line 51 pe use hota hai):** Drift test ek jaan-boojh ke buggy evaluator inject karta hai, aur check karta hai ki server drift pakad le.
- **Defaults:** flush har 5 second ya 100 events; poll har 60 second (streaming on) ya 10 second (streaming off); audit sample 0.1%.
- **Line 65:** Bootstrap diya toh constructor mein hi config ready. `init()` ka wait kiye bina evaluation ho sakti hai.

### init(): kabhi throw nahi karta

@code packages/sdk-node/src/index.ts 68-107

- **"Never throws" (line 68):** SDK ka sabse important rule: **flag system ki wajah se app crash nahi honi chahiye.** Server down ho toh `init()` disk snapshot pe fall back, aur kuch na ho toh `source: 'none'` (sab flags fallback value denge).
- **Return value (line 69):** App jaan sakti hai config kahan se aaya (`network`, `disk`, `bootstrap`, `none`) aur log/alert kar sakti hai.
- **`apply` (lines 97–107):**
  - **Line 98:** Purana ya duplicate version ignore (SSE aur polling dono same version de sakte hain).
  - **Lines 100–105: Atomic write.** Pehle `.tmp` file mein likho, phir `rename`. Rename OS level pe atomic hai. Agar likhte waqt process crash ho, toh purani snapshot file sahi-salamat rehti hai; kabhi aadhi likhi JSON file nahi milegi.
  - **Line 106:** `onUpdate` listeners ko batao (test isi se check karta hai ki SSE update aaya).

### detail() aur variation()

@code packages/sdk-node/src/index.ts 109-135

- **Line 111–113:** Config nahi hai toh `ERROR` reason, crash nahi.
- **Line 115:** Variation mila toh exposure track.
- **Lines 116–127: Drift sampling.** `Math.random() < 0.001`: har 1000 mein ~1 evaluation ka poora input + output server ko. Cost negligible, lekin production mein lagatar correctness check.
- **`variation<T>(key, ctx, fallback)`:** Sabse common API. Generic type `T` se TypeScript ko pata hai return type kya hai. Flag missing ho toh `fallback`.

### Exposure dedupe aur track

@code packages/sdk-node/src/index.ts 137-178

- **Dedupe key (line 138):** flag + variation + user + experiment. Same user ko 100 baar same flag evaluate karo, sirf **ek** exposure event jaata hai. Test: 100 calls same user + 1 doosra user = exactly 2 pending events.
- **Memory bound (line 142):** 50,000 keys ke baad Set clear. Simple aur safe: server-side dedupe (primary key) phir bhi correctness guarantee karta hai; client dedupe sirf bandwidth bachata hai. (Comment lines 140–141 mein ye reasoning likhi hai.)
- **`droppedEvents` (lines 165–167):** Buffer overflow ya invalid batch se gire events ka count. **Ye ek bug ki wajah se add hua:** seed script tight loop mein events generate karta tha, buffer (10,000) overflow hota tha, aur events chupchap gayab. Ab drops dikhte hain, aur seed har 500 users pe `flush()` karta hai aur drops > 0 pe error deta hai.
- **`close()`:** Updater band, bache events flush. App shutdown pe call karna chahiye.

## 15.3 `sdk-node/src/stream.ts`: live updates

@code packages/sdk-node/src/stream.ts 1-40

- **`fetchSnapshot` (lines 28–40):** `If-None-Match` ke saath; 304 pe `notModified`. **`AbortSignal.timeout(5000)`:** 5 second mein jawab nahi toh abort. Bina timeout ke hung server pe `init()` hamesha atka rehta.

@code packages/sdk-node/src/stream.ts 42-71

- **`unref()` (line 54):** Timer Node process ko zinda nahi rakhega. Agar app ka baaki kaam khatam, toh SDK ka poll timer process ko exit hone se nahi rokega. Library ke liye ye bahut important etiquette hai.
- **Polling safety net:** Streaming on hai toh bhi har 60 s poll. Agar SSE chupke se toot gaya (proxy ne kaat diya, koi event miss hua), toh polling pakad lega. Do independent paths = zyada reliable.

@code packages/sdk-node/src/stream.ts 73-115

- **Exponential backoff (lines 74, 83, 91–92):** Fail hone pe 1s, 2s, 4s, 8s... max 30s wait. Connect ho jaaye toh delay wapas 1s. Kyun? Agar server restart ho raha hai aur 10,000 SDKs har 100 ms reconnect karein, toh server ko uthte hi DDoS jaisa load milega ("thundering herd"). Backoff isse bachata hai.
- **Minimal SSE parser (lines 97–114):** Bytes ko text mein decode (`stream: true` se multi-byte UTF-8 characters chunks ke beech toote toh bhi sahi), `\n\n` pe messages split, `data:` lines nikaalo, JSON parse. 18 lines mein poora SSE client, koi library nahi.

## 15.4 `sdk-node/src/events.ts`: event batching

@code packages/sdk-node/src/events.ts 1-56

- **Teen flush triggers (lines 4–7):** batch full, timer, close.
- **Line 39:** Har event ko client-side **UUID** aur timestamp. UUID server pe idempotency deta hai (retry pe duplicate nahi).
- **Lines 40–44: Bounded buffer.** Max 10,000. Overflow pe **sabse purane** events drop (naye zyada relevant). Server lambe time down rahe toh bhi app ki memory nahi bharegi.
- **`flush()` (lines 53–56):** Ek time pe ek hi flush chalta hai. Do jagah se flush call ho (timer + batch full) toh dono same promise share karte hain; double-send nahi.

@code packages/sdk-node/src/events.ts 58-88

- **429 ya 5xx (lines 67–72):** Batch wapas buffer ke **aage** (`unshift`, order bacha rahe), `Retry-After` tak pause. Server ki backpressure ka respect.
- **Baaki 4xx (line 73–75):** Batch hi galat hai (validation fail). Retry karne se kabhi theek nahi hoga, toh drop aur `dropped` count. Infinite retry loop se bachav.
- **Network error (line 76–78):** Wapas buffer mein, agle flush pe retry.
- **`close()`:** Pause hatao aur aakhri flush.

**Tests (sdk.test.ts):** fake `fetch` inject karke: 25 events maxBatch 10 = 3 requests (10+10+5); interval flush; 429 pe event buffer mein rehta hai aur agle flush pe chala jaata hai.

## 15.5 Python evaluator: `sdk-python/prism_eval.py`

@code packages/sdk-python/prism_eval.py 1-47

**Line 3–4 sabse important:** Ye TypeScript se **translate nahi kiya**, `docs/BUCKETING.md` spec padh ke likha. Isse conformance suite **spec** ko test karta hai: agar do independent implementations 10,000 cases pe agree karti hain, toh spec itna clear hai ki koi bhi team naya SDK bana sake.

**`_same` aur `_is_number` (lines 33–46): Python vs JavaScript ka farq.** Python mein `bool` `int` ka subclass hai, toh `True == 1` → `True`. JavaScript mein `true === 1` → `false`. Pehle version mein ye check nahi tha, aur conformance suite ne **29 vectors** mein mismatch pakda (jahan attribute `true` tha aur rule value `1`). Fix: booleans ko pehle alag handle karo.

@code packages/sdk-python/prism_eval.py 73-156

- **Regex (line 96):** JavaScript `RegExp.test()` string mein **kahin bhi** match dhoondta hai; Python mein `re.match` sirf shuru se. Isliye `search` use kiya. Aise subtle farq hi drift ke asli sources hote hain.
- **Line 149–150:** Prerequisites ya experiments wala config mile toh saaf `NotImplementedError`. Galat answer dene se behtar hai mana kar dena.

## 15.6 `sdk-python/test_conformance.py`

@code packages/sdk-python/test_conformance.py 15-49

- **`DOC_VECTORS`:** `BUCKETING.md` mein likhe 5 bucket examples (jaise `bucket("checkout-v2", "checkout-v2", "user-1") = 3608`). Pehle ye, phir 10,000 vectors.
- **Exit code 1 on failure:** CI mein use ho sakta hai.

**Abhi ka result** (guide build ke waqt chalaya): `python conformance: 10000/10000 vectors passed in 30 ms (+5 bucket vectors)`.

**Mutation testing** (suite kitna strong hai, ye check karne ke liye Python code mein jaan-boojh ke bugs daale):

| Daala gaya bug | Kitne vectors fail hue |
|---|---|
| Hash separator `:` ki jagah kuch aur | 4,700 |
| Coarse buckets (precision kam) | 4,700 |
| Python ki `True == 1` loose equality | 29 |

Teeno bugs pakde gaye. Matlab suite sirf "happy path" nahi, edge cases bhi cover karta hai.
