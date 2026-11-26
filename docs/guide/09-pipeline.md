# 11. Event pipeline aur governance

Ye chapter backend engineering ka "heavy" hissa hai: Redis Streams consumer (at-least-once delivery, idempotency, retries, dead letters), rollup SQL (sufficient statistics), aur scheduler.

## 11.1 Redis Streams: 2 minute mein

**Redis Stream** ek append-only log hai, Kafka topic jaisa (chhota version):

- `XADD stream * field value ...`: naya entry add, Redis ID deta hai jaise `1733050000000-0` (time-sequence).
- **Consumer group:** Kai consumers ek group mein. Har entry group mein **sirf ek** consumer ko milti hai (load sharing).
- `XREADGROUP ... >`: "Mujhe nayi entries do jo kisi ko nahi mili."
- **Pending Entries List (PEL):** Jo entry kisi consumer ko di gayi lekin `XACK` nahi hui, wo pending hai. Consumer crash ho jaaye toh entry khoti nahi.
- `XAUTOCLAIM`: "Jo entries X ms se pending hain (shayad consumer mar gaya), unhe mujhe de do."
- `XACK`: "Is entry ka kaam ho gaya." `XDEL`: stream se hatao.

Iska matlab **at-least-once delivery**: har event kam se kam ek baar process hoga, lekin crash ki situation mein do baar bhi ho sakta hai. Isliye database inserts **idempotent** hone chahiye (do baar insert = ek baar insert). Prism ye `ON CONFLICT DO NOTHING` se karta hai.

## 11.2 `pipeline/consumer.ts`: Stream → Postgres

Project ki sabse lambi file (266 lines), aur sabse zyada "production engineering" isi mein hai.

### Design (header)

@code src/pipeline/consumer.ts 1-18

### Decode aur column arrays

@code src/pipeline/consumer.ts 28-37

- **`decode` (lines 31–35):** Redis entry fields ek flat array hain `[k1, v1, k2, v2]`. Use object mein badalna, aur `events` JSON parse.
- **Column arrays (`writeBatches` ke shuru mein, lines 41–60):** Har column ka ek array: saare ids ek array mein, saare users ek array mein... Ye `unnest` ke liye taiyaari hai.

### Events ko sort karna

@code src/pipeline/consumer.ts 64-101

- **Lines 66–78: Contexts ka bug fix.** Pehle har event user ke attributes update karta tha. Problem: conversion events aksar sirf `{key: "user-42"}` bhejte hain, bina attributes. Toh har purchase pe user ke attributes `{}` ho jaate the, aur simulator ke paas attributes hi nahi bachte (country, plan sab gayab). **Fix:** Sirf `exposure` aur `eval_sample` (jo evaluation ke time poora context bhejte hain) contexts update karte hain. Aur same user ke kai events hon toh **latest timestamp** wala jeet-ta hai.
- **`\u0000` separator (line 69):** Map key `envId + NUL + userKey`. NUL character user key mein nahi aa sakta, toh `"1" + "23"` aur `"12" + "3"` kabhi collide nahi karenge.
- **Line 89:** Sirf experiment wale exposures `exposures` table mein jaate hain (plain flag exposures se sirf context update).
- **Org/device (lines 85–86):** Context attributes se, taaki org-unit experiments ke rollups mein `org_key` se join ho sake.

### `unnest` multi-row inserts

@code src/pipeline/consumer.ts 103-133

**Ye trick interview mein zaroor batao:**

Normal tareeka: 1000 events = 1000 `INSERT` = 1000 network round trips. Bahut slow.

Doosra tareeka: `INSERT ... VALUES ($1,$2,...), ($10,$11,...), ...` = ek query, lekin 9000 parameters, aur Postgres ki parameter limit 65,535 hai. Har batch size pe SQL string alag (prepared statement reuse nahi).

**Prism ka tareeka:** Har column ka **ek array parameter**. `unnest($1::uuid[], $2::int[], ...)` in arrays ko "zip" karke rows bana deta hai. Matlab **9 parameters, chahe 10 events hon ya 10,000**. SQL string hamesha same.

- **`ON CONFLICT (id) DO NOTHING`:** Same UUID dobara aaya (retry, redelivery) toh chupchap ignore. Idempotency.
- **Exposures `ON CONFLICT (env_id, experiment_key, unit_key) DO NOTHING`:** User ka pehla exposure hi rehta hai (`first_ts` nahi badalta). Exposure dedup database karta hai.
- **Contexts `DO UPDATE ... WHERE contexts.last_seen <= EXCLUDED.last_seen` (lines 126–127):** Upsert, lekin sirf agar naya data zyada recent hai. Purana event late aaye toh naye attributes overwrite nahi karega.
- **Line 121 comment:** Ek hi statement mein same row do baar `ON CONFLICT DO UPDATE` ho toh Postgres error deta hai ("command cannot affect row a second time"). Isliye pehle JS Map mein dedupe kiya.
- **Line 131:** Eval samples drift auditor ko (same transaction).

### Batch, phir fallback

@code src/pipeline/consumer.ts 135-166

- **Happy path (lines 145–150):** Poore batch ek transaction mein. Commit hua toh `XACK` + `XDEL`.
- **Failure path (lines 151–163):** Agar ek bhi entry kharab hai (jaise ek "poison" entry jo database constraint todti hai), toh poora transaction rollback. Ab **ek-ek entry alag transaction mein** try karo. Achhi entries likh di jaati hain, sirf kharab wali pending rehti hai. Ek kharab event poore pipeline ko nahi rokta.
- **`lastErrors`:** Error message yaad rakhte hain taaki dead-letter mein bata sakein kyun fail hua.
- **Order: commit, phir ack.** Agar ack ke baad crash ho toh koi problem nahi. Agar commit ke baad aur ack se pehle crash, toh entry dobara aayegi, aur `ON CONFLICT` usse ignore karega. Ulta order (ack, phir commit) mein crash = **data loss**.

### Reclaim aur dead letters

@code src/pipeline/consumer.ts 168-219

- **`XAUTOCLAIM` (lines 170–178):** Jo entries 5 second se zyada pending hain, unhe claim karo. Ye crashed consumers ki entries bhi utha leta hai.
- **Delivery count (lines 182–189):** `XPENDING` se pata chalta hai entry kitni baar deliver hui. 3 se zyada (`CONSUMER_MAX_DELIVERIES`) = ye entry kabhi succeed nahi karegi (poison).
- **Dead letter (lines 190–202):** Original fields + `error` + `originalId` ko `prism:events:dead` stream mein, aur main stream se ack+delete. Ab ye pipeline ko block nahi karegi, lekin **khoyi bhi nahi**. Engineer baad mein dekh sakta hai.
- **`replayDeadLetters` (lines 209–219):** Bug fix karne ke baad dead letters wapas main stream mein (error fields hata ke).

### Consumer loop

@code src/pipeline/consumer.ts 221-266

- **`ensureGroup` (lines 221–227):** Group banao; `MKSTREAM` se stream bhi ban jaata hai agar nahi hai. `BUSYGROUP` error = pehle se hai, theek hai. (Idempotent setup.)
- **Line 232:** Alag connection kyunki `BLOCK` connection ko pakad ke rakhta hai.
- **Line 233: Unique consumer name** (`pid` + random). Kai server processes ek group mein, har ek alag consumer.
- **`BLOCK 500` (line 246):** Nayi entry ka 500 ms tak wait. Busy-polling (CPU jalana) se bachav, aur stop flag har 500 ms check ho jaata hai.
- **Reclaim har ~2.5 s (line 252).**
- **Stop function (lines 261–265):** `running = false`, phir **current batch khatam hone ka wait** (`await loop`), phir disconnect. Graceful shutdown: adha batch nahi chhoota.

**Measured:** ~19,000 events/s end-to-end (stream se Postgres tak, single consumer).

## 11.3 `pipeline/rollup.ts`: sufficient statistics

### Idea

@code src/pipeline/rollup.ts 1-16

**Teen metric types ka per-unit value (lines 6–8):**

| Metric type | Ek user ka value | Example |
|---|---|---|
| conversion | 1 agar kam se kam ek event, warna 0 | Kya purchase kiya? |
| count | Events ki ginti | Kitni baar search kiya? |
| mean | Event values ka sum | Kitna revenue diya? |

**Trade-off (lines 13–15):** Har run poora recompute karta hai (incremental nahi). Simple aur hamesha sahi (late events bhi gine jaate hain). Cost: bade experiments pe slow, isliye `repeatWithoutOverlap` aur `work_mem` tuning.

### Rollup query

@code src/pipeline/rollup.ts 20-76

**SQL samjho, andar se bahar:**

1. **`per_unit` CTE (lines 45–51):** Har exposed user ke liye, uske matching events gino aur values jodo. **`LEFT JOIN`** isliye ki jinhone koi event nahi kiya (cnt = 0) wo bhi gine jaayein; warna conversion rate galat (sirf converters gine jaate). Condition `ev.ts >= x.first_ts`: **sirf exposure ke baad** wale events. `$5` (stopped_at): stop ke baad ke events nahi.
2. **`valued` CTE (lines 52–56):** Metric type ke hisaab se per-user value `v`.
3. **Final SELECT (lines 57–59):** Per variant: `COUNT(*)` = n, `SUM(v)`, `SUM(v*v)`, converters.

- **Line 37: SQL injection safety.** Column name parameter (`$1`) nahi ho sakta, string mein daalna padta hai. Lekin `unitCol` ek **whitelist** map se aata hai (`user_key`/`org_key`/`device_key`), user input se nahi. Comment explicitly ye batata hai.
- **Line 42: `SET LOCAL work_mem = '64MB'`.** Postgres default 4 MB memory deta hai sorting/hashing ke liye. 1M events pe GROUP BY ka hash table 4 MB se bada, toh disk pe spill hota hai (slow). `SET LOCAL` sirf **is transaction** ke liye setting badalta hai; baaki connections pe asar nahi. Benchmark mein `EXPLAIN` se 4MB vs 64MB compare kiya gaya.
- **Delete + insert ek transaction mein (lines 62–73):** Results padhne wala kabhi adha-updated rollup nahi dekhega.

### rollupAll aur scheduling

@code src/pipeline/rollup.ts 78-90

Running experiments + pichle ek din mein stop hue (late-arriving events ke liye). `repeatWithoutOverlap` se (Chapter 8 ka bug fix).

## 11.4 `governance/scheduler.ts`: scheduled publishes aur ramps

@code src/governance/scheduler.ts

**Samjho:**

- **Multi-process safety (lines 6–7):** Agar 3 server processes chal rahe hain, teeno scheduler same due draft dekhenge. Lekin `publishDraft` draft row pe `FOR UPDATE` lock leta hai aur status check karta hai; pehla jeet-ta hai, baaki do ko "not found open draft" error milta hai (line 61 comment), jo log hoke ignore. **Exactly once** publish, bina kisi distributed lock service ke.
- **`scheduleRamp` (lines 21–49):** "25% kal, 50% parso, 100% next week": har step ek scheduled draft. Target variation **pehle** list mein (line 37), toh har step monotonic hai (bucket ranges sirf badhti hain).
- **Line 32:** Target aur offVariation same nahi ho sakte (warna ramp ka koi matlab nahi).
- **Lines 17–19: Documented limitation.** Har draft flag ka **abhi** ka snapshot leta hai. Agar ramp ke beech koi aur flag edit kare (jaise naya rule), toh agla ramp step use overwrite kar dega. Ye honestly comment mein likha hai, aur simulator publish se pehle ye dikha deta.
- **Loop alive rakhna (lines 58–64):** Ek draft fail ho (validation ab fail karta hai, ya kisi aur ne publish kar diya), toh log karke agle pe. Ek kharab draft scheduler ko nahi maarta.
