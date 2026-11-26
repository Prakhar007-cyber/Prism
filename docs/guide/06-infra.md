# 8. `src/` ki infrastructure files

Ye wo files hain jin pe baaki sab khada hai: configuration, database, Redis, HTTP errors, authentication, metrics, aur Express app. Har file chhoti hai, lekin har ek mein ek-do important engineering decisions hain.

## 8.1 `config.ts`: validated configuration

**Kya karta hai:** Saari settings environment variables se padhta hai, defaults ke saath, aur Zod se startup pe validate karta hai.

@code src/config.ts 1-35

**Samjho:**

- **"Fail fast" (line 5–6):** Agar `PORT=abc` set hai, toh server **start hi nahi hoga**, saaf error ke saath. Warna ye galti kisi request ke andar, ghanton baad, confusing tareeke se dikhti.
- **`z.coerce.number()`:** Env variables hamesha strings hote hain (`"4000"`). Coerce unhe number banata hai.
- **Defaults local development ke liye:** Postgres port **5433** aur Redis **6380** (standard 5432/6379 nahi), taaki aapke machine pe pehle se chal rahe Postgres/Redis se takraav na ho.
- **Ingestion settings (lines 19–23):** Batch size, stream ki max length (backpressure threshold), consumer batch, kitni baar retry ke baad dead-letter, aur kitni der idle message ko reclaim karna.
- **`PRISM_LOG=silent`:** Tests aur benchmarks mein logs band.

### `repeatWithoutOverlap`: ek asli bug ka fix

@code src/config.ts 37-59

**Kahani:** Pehle rollup job `setInterval(rollupAll, 30000)` se chalta tha. Benchmark mein 1 million events wala experiment bana, rollup query ko 30 second se zyada laga, aur `setInterval` ne purani query khatam hone se pehle hi nayi shuru kar di. Phir ek aur. Database mein **4 queries ek saath** chal rahi thi, sabse purani **1132 second** (19 minute) se, aur sab ek doosre ko slow kar rahi thi.

**Fix:** `setTimeout` chain. Agla run tabhi schedule hota hai jab pichla **khatam** ho jaaye (line 52). Error aaye toh bhi log karke agla run schedule hota hai (loop marta nahi). `stop()` flag set karke timer clear karta hai. Iska regression test `tests/unit/workers.test.ts` mein hai: ek slow task ke saath check karta hai ki kabhi do runs overlap nahi hote.

!> **Interview tip:** Ye ek perfect "tell me about a bug you found" story hai: symptom (benchmark numbers weird), investigation (`pg_stat_activity` mein 4 concurrent queries), root cause (`setInterval` doesn't wait for async work), fix (self-scheduling `setTimeout`), aur prevention (regression test + contaminated benchmark numbers discard kiye).

## 8.2 `db.ts`: Postgres pool, transactions, migrations

@code src/db.ts

**Samjho:**

- **Lines 14–15: Type parsers.** Postgres `BIGINT` (type id 20) aur `NUMERIC` (1700) ko `pg` library default mein **string** lautati hai, kyunki JavaScript number 2⁵³ se bade integers exact nahi rakh sakta. Hamare counts us limit se bahut chhote hain, isliye number mein parse karte hain. Warna `"5" + 1 = "51"` jaise bugs aate.
- **Line 17:** Pool of max 20 connections. Har request naya connection nahi kholti (connection banana mehenga hai, ~ms).
- **Lines 21–34: `tx()` helper.** Ye pattern poore project mein use hota hai:
  1. Pool se ek **dedicated client** lo (transaction ek hi connection pe honi chahiye).
  2. `BEGIN`.
  3. Callback chalao.
  4. Success → `COMMIT`, koi bhi error → `ROLLBACK` aur error dobara throw.
  5. `finally` mein client **hamesha** pool ko wapas (warna connection leak, aur 20 leaks ke baad server hang).
- **Lines 37–58: Migration runner.** `schema_migrations` table mein record rakhta hai ki kaunsi `.sql` file lag chuki hai. Nayi files naam ke order mein (`001_`, `002_`) lagti hain, **har file apne transaction mein**. Agar migration beech mein fail ho, toh adha schema nahi bachta.

> **Kyun khud ka migration runner?** 20 lines ka hai aur poora samajh aata hai. Production mein log `node-pg-migrate` ya Flyway use karte hain, lekin concept exactly yahi hai.

## 8.3 `migrate.ts`

@code src/migrate.ts

`npm run migrate` ka entry point. Top-level `await` (ES modules) use karta hai. `npm run dev` bhi startup pe `migrate()` chalata hai, toh manually chalana zaroori nahi.

## 8.4 `redis.ts`: connections aur key names

@code src/redis.ts

**Samjho:**

- **Teen tarah ke Redis connections kyun?** Redis protocol ka rule: jo connection `SUBSCRIBE` kar chuka hai, wo baaki commands nahi chala sakta. Aur `XREADGROUP ... BLOCK` connection ko block karke rakhta hai. Isliye pub/sub aur consumer ke liye `newRedis()` se alag connections, aur normal kaam ke liye shared `redis`.
- **`maxRetriesPerRequest: null`** (line 14): Blocking aur subscriber connections ke liye, taaki lamba wait error na bane.
- **Lines 17–26: `keys` object.** Poora Redis "schema" ek jagah. Kisi ko jaanna ho ki Redis mein kya-kya store hai, toh sirf ye 10 lines padho.

| Key | Type | Kya hai |
|---|---|---|
| `prism:config:<envId>` | String (JSON) | Serving config `{version, doc}` |
| `prism:config-changed` | Pub/sub channel | `"envId:version"` messages |
| `prism:events` | Stream | Incoming events |
| `prism:events:dead` | Stream | Dead letters |
| `prism-ingest` | Consumer group | Consumer group ka naam |

## 8.5 `http.ts`: errors aur validation

@code src/http.ts

**Samjho:**

- **Ek error shape (line 4):** `{"error": {"code", "message", "details"}}`. SDK, CLI aur dashboard sab sirf `error.message` padhte hain. Har route apna format banata toh clients mein if-else ka jungle hota.
- **`HttpError` mein `headers` (line 17):** Backpressure ke liye `429` ke saath `Retry-After` header bhejna padta hai. Error class mein headers rakhne se route sirf `throw` karta hai, aur handler header set karta hai.
- **`parse()` (lines 26–32):** Har route body ya query ko Zod schema se parse karta hai. Galat input = 400 with exact issues (kaunsa field, kya problem). Iske baad TypeScript ko pata hai ki data ka type sahi hai.
- **Error handler (lines 36–57):** Order mein check: apni `HttpError` → `ZodError` → body bahut badi (413) → invalid JSON (400) → baaki sab 500. **500 mein internal details nahi bhejte** (security), sirf log karte hain.
- **Line 34–35:** Express error handler ko pehchanta hai **4 arguments** se. `_next` use nahi hota lekin hona zaroori hai, isliye ESLint rule disable.
- **`param()` (lines 60–62):** Express 5 ke types mein `req.params.x` ka type `string | string[]` hai. Ye helper hamesha string deta hai.

## 8.6 `auth.ts`: API keys aur authentication

@code src/auth.ts 30-59

**Samjho:**

- **Line 33: Key format** `prism_server_<32 hex>`. Prefix se dekhte hi pata chal jaata hai kaunsi key hai (GitHub ke `ghp_` tokens jaisa). `randomBytes(16)` = 128 bits randomness: guess karna practically impossible.
- **Line 38: Sirf hash store.** Key user ko ek hi baar dikhti hai (create ke time). Database mein `SHA-256(key)`. Lookup ke time aayi hui key ka hash nikaal ke match karte hain.
- **Kyun SHA-256 aur bcrypt nahi?** Passwords chhote aur guessable hote hain, isliye slow hash (bcrypt) chahiye. API keys 128-bit random hain; inhe brute-force karna waise hi impossible hai, toh fast hash kaafi hai. Aur har request pe bcrypt (~100 ms) chalana API ko maar deta.
- **Lines 43–59: 30-second cache.** Har request pe Postgres query na ho. Trade-off: key revoke karne pe 30 second tak wo kaam kar sakti hai (documented limitation).

@code src/auth.ts 61-109

- **`requireKey(...kinds)` middleware:** Har router batata hai kaunsi key types allowed hain, jaise `requireKey('admin')`. Root key hamesha allowed.
- **401 vs 403:** Key missing/galat = **401 Unauthorized** (aap kaun ho, pata nahi). Key sahi lekin is endpoint ke liye nahi (client key se admin API) = **403 Forbidden**.
- **`X-Prism-Actor` header:** CLI user ka naam bhejta hai, taaki audit log mein "admin key" ki jagah asli insaan dikhe. Approval flow mein yahi check hota hai ki requester khud approve na kare.
- **`envForAdmin` (lines 92–100):** Admin key ek project ki hai. Wo us project ke kisi bhi environment ko manage kar sakti hai, lekin **doosre project** ko nahi (403). Ye multi-tenant isolation ka basic level hai.
- **`envForSdk` (lines 103–109):** SDK keys ka environment key se hi pata chalta hai. Root key ke saath `?env=` dena padta hai.

## 8.7 `metrics.ts`: hand-written Prometheus metrics

@code src/metrics.ts

**Samjho:**

- **Counters:** `inc('http_requests_total')` jaise simple numbers.
- **Latencies (line 19):** Har naam ke liye last 2048 samples ka ring buffer. `/metrics` pe sort karke p50 aur p99. Memory bounded.
- **`percentile` (line 26):** Nearest-rank method. `ceil(p/100 × n) − 1` index.
- **Live gauges (lines 39–44):** Stream mein kitne events pending hain, dead letters kitne, drift checks/mismatches kitne. Ye ek nazar mein pipeline ki health batate hain. Agar `prism_event_stream_length` badhta ja raha hai, matlab consumer peeche hai.
- **Format:** Prometheus text format (`name{label="x"} value`), toh asli Prometheus/Grafana isse seedha scrape kar sakta hai.

## 8.8 `app.ts`: Express app assembly

@code src/app.ts

**Samjho:**

- **`createApp()` aur `server.ts` alag kyun (line 5–6):** Tests ko app chahiye bina background workers ke, random port pe. Ek function app banata hai, doosra use chalata hai.
- **Line 23:** `x-powered-by: Express` header band. Chhoti si security hygiene: attacker ko framework ka naam mat batao.
- **Line 29: 1 MB body limit.** 1000 events ka batch aaraam se fit hota hai; isse bada = 413. Isse koi 1 GB JSON bhej ke server ki memory nahi bhar sakta.
- **`/health` (lines 31–35):** Postgres aur Redis dono ko ping karta hai. `Promise.allSettled` (all nahi), taaki ek fail ho toh bhi doosre ka status mile. Load balancer 503 dekh ke traffic hata sakta hai.
- **Line 41: Dashboard** static files. `new URL('../dashboard', import.meta.url)` se path file ki location ke relative hai, current directory ke nahi.
- **Line 46: Router order.** SDK aur events routes root pe (`/v1/...`), management `/api` ke neeche. Last mein 404 handler, aur sabse last error handler (Express mein order matter karta hai).
