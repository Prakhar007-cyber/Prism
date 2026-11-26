# 10. `src/routes/`: HTTP API

Routes "patle" (thin) rakhe gaye hain: request validate karo (Zod), auth check karo, store ya feature function bulao, response bhejo. Asli logic store, core aur features mein hai. Isse logic bina HTTP ke bhi test ho sakta hai.

**Common pattern har route mein:**

```ts
router.get('/envs/:envId/...', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId')); // 1. env + project check
  const q = parse(schema, req.query);                             // 2. validate input
  res.json(await someFeature(envId, q));                          // 3. kaam + response
});
```

Express 5 async handlers mein throw hua error apne aap error handler tak jaata hai, isliye har route mein try/catch nahi.

## 10.1 Poori API ek table mein

| Method | Path | Key | Kaam |
|---|---|---|---|
| POST | `/api/projects` | root | Project + environments + keys banao |
| GET | `/api/projects` | admin | Projects list (admin ko sirf apna) |
| POST | `/api/projects/:key/environments` | admin | Naya environment |
| PATCH | `/api/envs/:envId` | admin | `requiresApproval` badlo |
| POST | `/api/envs/:envId/keys` | admin | Nayi API key |
| GET | `/api/envs/:envId/audit` | admin | Audit log |
| GET/POST/PUT/DELETE | `/api/envs/:envId/flags[/:key]` | admin | Flags CRUD (drafts ke through) |
| POST | `/api/envs/:envId/flags/:key/kill` | admin | Kill switch (approval bypass) |
| POST | `/api/envs/:envId/flags/:key/ramp` | admin | Scheduled ramp |
| GET/PUT/DELETE | `/api/envs/:envId/segments[/:key]` | admin | Segments |
| GET | `/api/envs/:envId/versions[/:v]` | admin | Version history |
| POST | `/api/envs/:envId/rollback` | admin | Rollback (approval bypass) |
| * | `/api/envs/:envId/drafts[/:id[/submit\|approve\|reject]]` | admin | Drafts aur approvals |
| * | `/api/envs/:envId/layers`, `/metrics`, `/experiments...` | admin | Experiments |
| GET | `/api/envs/:envId/experiments/:key/results` | admin | Stats report |
| GET | `/api/power` | admin | Sample size calculator |
| GET | `/api/envs/:envId/why`, `/timeline`, `/impact`, `/drift`, `/interactions` | admin | Features A–D |
| POST | `/api/envs/:envId/simulate` | admin | Feature B |
| GET | `/v1/config` | server | Config snapshot (ETag) |
| GET | `/v1/stream` | server | SSE stream |
| POST | `/v1/evaluate` | server, client | Server-side evaluation |
| POST | `/v1/events` | server, client | Event ingestion |

## 10.2 `routes/admin.ts`: projects, environments, keys

@code src/routes/admin.ts 1-34

- **`createEnv` ek transaction ke andar chalta hai:** environment row, version 1 (khaali doc), teen keys, audit row. Kuch bhi fail hua toh sab rollback. Kabhi aisa environment nahi banega jiske paas version 1 ya keys na hon.
- **Plaintext keys sirf ek baar (line 5):** Creation response mein. Uske baad sirf hash bachta hai. (Isiliye seed script keys ko `.prism-cli.json` mein save karta hai.)
- **`slug` regex (line 18):** Lowercase, digits, hyphen; 63 chars tak. URL-safe naam.

@code src/routes/admin.ts 36-74

- **Line 38:** Projects sirf root key bana sakti hai.
- **Line 43–44:** Default environments `dev, staging, prod`, aur approval sirf `prod` mein. Sensible defaults.
- **Line 50: 409 Conflict** agar project key pehle se hai.
- **Lines 65–71: Ek SQL query mein nested JSON.** `json_agg(json_build_object(...))` Postgres se hi har project ke environments ka array bana ke deta hai. `FILTER (WHERE e.id IS NOT NULL)` un projects ke liye jinke environments nahi (LEFT JOIN null row ko ignore). N+1 queries ki jagah ek query.
- **Line 70 `$1::int IS NULL OR p.id = $1`:** Ek hi query root (sab projects) aur admin (sirf apna) dono ke liye.

## 10.3 `routes/flags.ts`: flags, segments, versions, drafts

### Har write ek draft hai

@code src/routes/flags.ts 1-29

**Ye design decision important hai (lines 4–7):** Har flag change pehle draft banta hai, phir turant submit. Agar environment ko approval nahi chahiye toh turant publish (200). Agar chahiye toh `pending_approval` (**202 Accepted**: "request le li, kaam baad mein hoga"). Isse approval rules **ek hi jagah** se lagte hain; koi route galti se approval bypass nahi kar sakta.

**Do jaan-boojh ke exceptions:** kill switch aur rollback. "An emergency brake that waits for a reviewer is not one." Dono audit hote hain, toh baad mein dekha ja sakta hai kisne kiya.

### Flag create: safe defaults

@code src/routes/flags.ts 46-89

- **Safe defaults (line 53):** Naya flag `enabled: false`, aur sabko last variation (`off`) serve. Flag banate hi production mein kuch nahi badalta.
- **Line 69: Random salt.** Har flag ka apna salt (8 hex chars). Do flags ke buckets independent.
- **`allEnvironments`:** Ek call se dev, staging, prod sab mein flag ban jaata hai (har ek mein apne approval rules ke saath).
- **`parse(flagSchema, ...)` (line 62):** Server khud bhi apne banaye object ko validate karta hai: defensive.

### Update, delete, kill switch, ramp

@code src/routes/flags.ts 91-134

- **PUT (line 91):** Poora flag body mein, key URL se. `{ ...req.body, key: param(req, 'key') }`: URL ki key jeet-ti hai, taaki body mein galat key se doosra flag overwrite na ho.
- **DELETE:** Change set mein `null` = delete.
- **Kill (lines 103–118):** `publishChanges` seedha (draft nahi). `{ on: false }` se kill switch hatao. Audit action `kill_switch_on/off`.
- **Ramp (lines 121–134):** Body jaise `{target: "on", steps: [{percent: 25, at: "..."}, {percent: 50, at: "..."}]}`. Har step ek scheduled draft banta hai (Chapter 11).

### Versions, rollback, drafts

@code src/routes/flags.ts 167-171

@code src/routes/flags.ts 198-204

- **Versions list (line 159, file mein):** `doc` ko response se nikaal ke sirf flag count (`({ doc, ...meta })` destructuring). List chhoti rehti hai; poora doc `/versions/:version` se.
- **`ownedDraft` (lines 199–204):** Draft ID URL mein hai, lekin check karo ki draft **isi environment** ka hai. Warna project A ka admin project B ka draft approve kar sakta tha (ID guess karke). Isko **IDOR** (Insecure Direct Object Reference) bug kehte hain, aur ye check usse bachata hai. Wrong env → 404 (403 nahi, taaki ye bhi na pata chale ki draft exist karta hai).

## 10.4 `routes/experiments.ts`: layers, metrics, experiments

### Layers aur metrics

@code src/routes/experiments.ts 27-77

Layer ka apna random salt (12 hex). Metric ek event key se juda hai: jaise metric `purchase` (conversion) = event `purchase`; metric `revenue` (mean) = event `purchase` ki `value`.

### Experiment create

@code src/routes/experiments.ts 79-138

- **Validation (lines 97–109):** Flag exist kare, variants flag ke variations hon, metrics exist karein, layer exist kare. Sab **422** with clear message.
- **Defaults:** MDE 5%, alpha 0.05, power 0.8: industry-standard.
- **Line 120:** `allocationPercent` 80 → 8000 basis points.
- **Status `draft`:** Create karne se kuch serve nahi hota. Start alag step hai.

### First-fit range allocation

@code src/routes/experiments.ts 156-164

Ek layer mein pehle se experiments ki ranges hain, jaise [0, 3000) aur [5000, 8000). Naye experiment ko 2000 buckets chahiye.

- Sort by start. Cursor 0. Pehli range [0,3000): gap 0−0 = 0, kam hai. Cursor = 3000.
- Doosri range [5000,8000): gap 5000−3000 = 2000 ≥ 2000. **Start = 3000.** Naya experiment [3000, 5000).
- Koi gap nahi mila toh end mein check (10000 − cursor), nahi toh `null` → 409 "layer full".

Ye OS ke memory allocator wala classic **first-fit** algorithm hai.

### Start aur stop

@code src/routes/experiments.ts 166-218

- **Line 171: Implicit layer.** Agar experiment ne layer nahi di, toh uski apni private layer `exp:<key>`, experiment ke salt ke saath.
- **Line 191: Start = naya config version.** Experiment config document mein jaata hai, toh SDKs ko SSE se milta hai, aur time-travel mein bhi dikhta hai ("v7: start experiment pricing-test").
- **Line 197 `COALESCE(started_at, now())`:** Restart karne pe original start time bacha rehta hai.
- **Stop (line 209):** Experiment document se hatao (`null`), phir **final rollup** (line 216), taaki stop ke time tak ka data report mein ho.

> **Note:** Start/stop approval flow se nahi guzarte (seedha `publishChanges`). Ye ek simplification hai; production mein inhe bhi approval mein daalna chahiye. Interview mein poocha jaaye toh ye imaandari se batao.

### Results aur power

@code src/routes/experiments.ts 220-242

- **`?refresh=1`:** Report se pehle turant rollup (warna background job ka wait).
- **`/power`:** "Mere paas 10% baseline conversion hai, 5% relative lift pakadni hai, kitne users chahiye aur kitne din?" Chapter 12 mein formula.

## 10.5 `routes/sdk.ts`: SDKs ke endpoints

@code src/routes/sdk.ts 1-34

**ETag/304 (lines 26–32):** ETag = `"envId-version"`. SDK agla poll `If-None-Match: "3-8"` header ke saath karta hai. Kuch nahi badla toh **304 Not Modified**, body khaali. Polling bahut sasti ho jaati hai: hazaron SDKs har 30 second poll karein toh bhi bandwidth almost zero.

**Kyun sirf server keys (line 5–6)?** Snapshot mein targeting rules aur user lists hain (jaise "in users ko free premium do"). Browser mein ye leak ho jaata. Browsers client key se `/v1/evaluate` use karte hain jo sirf results deta hai.

### SSE stream

@code src/routes/sdk.ts 36-63

**Server-Sent Events** ek simple protocol hai: HTTP response kabhi khatam nahi hota, server `event: ... data: ...\n\n` likhta rehta hai.

- **Line 42 `X-Accel-Buffering: no`:** Nginx jaise proxies response buffer karte hain; ye header buffering band karta hai, warna update der se pahunchta.
- **Line 47: Out-of-order guard.** Agar do notifications aayein (v9, v8 late), toh `lastSent` se purana version dobara nahi bhejte.
- **Line 49 `id: version`:** SSE ka `id` field. Reconnect pe browser `Last-Event-ID` bhejta hai.
- **Line 57: Heartbeat.** Har 15 second `: ping` (colon se shuru = comment, client ignore karta hai). Load balancers idle connections ~60 s pe kaat dete hain; heartbeat connection zinda rakhta hai.
- **Lines 58–61: Cleanup.** Client disconnect pe listener hatao aur timer band. Warna **memory leak**: har purana connection ka listener hamesha ke liye.
- **Line 62:** Connect hote hi current snapshot.

**SSE vs WebSocket?** SSE one-way (server → client) hai, jo yahan chahiye. Plain HTTP pe chalta hai (proxies, auth headers sab normal), aur auto-reconnect concept built-in hai. WebSocket two-way hai, jiski yahan zaroorat nahi.

### Server-side evaluate

@code src/routes/sdk.ts 65-87

- **`flags` max 500:** Ek request mein bahut zyada flags evaluate karke CPU na khaaye.
- **`?cache=` (lines 76–78):** Sirf benchmarks ke liye: har request pe cache tier force karo, taaki memory vs Redis vs Postgres compare ho sake.
- **`performance.now()`:** High-resolution timer; handler latency `/metrics` mein jaati hai.

## 10.6 `routes/events.ts`: ingestion ka darwaza

@code src/routes/events.ts 1-56

- **Discriminated union (line 24):** `type` field dekh ke Zod sahi schema chunta hai. Exposure mein `flagKey`, `variation` chahiye; conversion mein `key`, `value`. Error messages bhi precise aate hain.
- **`id: uuid` (line 22):** Idempotency ke liye client-generated ID.
- **`ts` with offset:** ISO timestamp timezone ke saath, taaki "exposure ke baad conversion" sahi compare ho.
- **`value: finite`:** `Infinity` ya `NaN` revenue stats ko barbaad kar dete. Zod pehle hi rok deta hai.

@code src/routes/events.ts 58-88

- **Order of checks:** Shape (400) → size (413) → content (400) → backpressure (429) → accept (202). Saste checks pehle.
- **Backpressure (lines 73–83):** `XLEN` se stream ki length. 2,00,000 se zyada pending = consumer peeche hai. **429 + `Retry-After: 2`**. SDK events buffer mein rakhta hai aur 2 second baad retry karta hai. Bina iske Redis ki memory bhar jaati aur sab kuch crash.
- **Line 85: Poora batch ek stream entry.** 1000 events = 1 `XADD`, 1000 nahi. Isliye ~111k events/s accept ho paate hain.
- **202 Accepted:** "Le liya, process baad mein hoga." Database slow ho toh bhi apps slow nahi hote.

## 10.7 `routes/insights.ts`: features A–D ka HTTP access

@code src/routes/insights.ts 1-62

- **`attrsParam` (lines 28–41):** Query string mein JSON (`?attrs={"country":"US"}`) parse karta hai, Zod `transform` ke andar. Galat JSON pe saaf validation error. `z.NEVER` TypeScript ko batata hai ki is branch se value nahi aati.
- **`why`:** `at` na diya toh "abhi". `attrs` diye toh wo use honge (historical attributes manually de sakte ho).

@code src/routes/insights.ts 63-108

- **Simulate:** Ya toh `draftId` (saved draft) ya `changes` (ad-hoc change set, bina draft banaye "kya hoga agar..."). `sample` max 2,00,000 users.
- **Line 77:** Draft doosre environment ka hai toh 404 (IDOR protection, upar jaisa).
- **Impact:** Current version pe `impactOf`, version number ke saath.
