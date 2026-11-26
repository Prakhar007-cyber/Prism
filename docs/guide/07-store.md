# 9. Database schema aur `src/store/`

Is chapter mein do cheezein: pehle **database ka design** (migrations), phir wo code jo is data ko padhta-likhta hai (versions, drafts, cache, audit).

## 9.1 `migrations/001_init.sql`: poora data model

Ek hi migration file mein poora schema hai, taaki data model ek jagah padha ja sake. Tables ko groups mein dekhte hain.

### Projects, environments, API keys

@code migrations/001_init.sql 1-32

- **`ON DELETE CASCADE`:** Project delete karo toh uske environments, aur environment delete karo toh uski keys, sab apne aap delete.
- **`UNIQUE (project_id, key)`:** Ek project mein ek hi `prod` environment.
- **`CHECK (kind IN (...))`:** Database level pe sirf teen key types allowed. Application mein bug ho toh bhi galat data nahi ghus sakta.
- **`key_hash UNIQUE`:** Hash pe unique index, jisse lookup fast (index scan) aur duplicate keys impossible.

### config_versions aur immutability trigger (sabse important)

@code migrations/001_init.sql 34-68

**Samjho:**

- **Ek hi table mein drafts aur published versions (line 34).** `status` column batata hai kaunsa kya hai. Drafts ke paas `changes` (change set) hota hai, published ke paas `doc` (poora document) aur `version` number.
- **Status lifecycle:** `draft` → `pending_approval` → `scheduled` → `published` (naya row) aur draft khud `applied` ban jaata hai; ya `rejected`.
- **Line 51 `UNIQUE (env_id, version)`:** Ek environment mein version 8 do baar nahi ho sakta. Ye concurrency ka **last line of defence** hai (pehla line row lock hai, aage dekhenge).
- **Line 52 CHECK:** Published row ke paas version, doc aur published_at hona hi chahiye. Adha-adhoora published row impossible.
- **Line 54: Partial index** `(env_id, published_at) WHERE status = 'published'`. Time-travel query ("time T pe kaunsa version tha?") isi index se fast chalti hai, aur drafts index mein jagah nahi lete.
- **Lines 57–68: Trigger.** Har UPDATE ya DELETE se **pehle** chalta hai. Agar purana row `published` hai, toh exception: `config version 8 is published and immutable`. Drafts update ho sakte hain (unka status badalta hai), published nahi.

> **Kyun trigger, sirf application code kyun nahi?** Kyunki koi bhi (ek bug, ek migration, ek developer `psql` mein) published history badal sakta hai. Time-travel ka poora vaada isi pe tika hai ki history sach hai. Trigger ye guarantee database ke andar deta hai, jisko application bypass nahi kar sakti. Test (`versions.test.ts`) seedha SQL `UPDATE` aur `DELETE` chala ke check karta hai ki dono reject hote hain.

### Layers, metrics, experiments

@code migrations/001_init.sql 70-107

- **`metrics.type`:** `conversion` (user ne event kiya ya nahi), `count` (kitni baar), `mean` (value ka average, jaise revenue).
- **`experiments`:** Metadata (MDE, alpha, power, metrics) yahan. Evaluation wala hissa (weights, layer range) experiment start hone pe config document mein copy hota hai, toh wo bhi versioned ho jaata hai. Matlab time-travel experiments ke liye bhi kaam karta hai.
- **`allocation` 1–10000:** Basis points mein traffic (8000 = 80%).

### Events, exposures, contexts

@code migrations/001_init.sql 109-147

- **`events.id uuid PRIMARY KEY` (line 111):** Event id **client generate karta hai** (SDK). Agar network timeout pe SDK same batch dobara bheje, toh `ON CONFLICT DO NOTHING` duplicate ignore kar deta hai. Isko **idempotency** kehte hain: ek kaam do baar ho toh bhi result ek baar jaisa.
- **Indexes (lines 122–124):** Rollup query "is experiment ke users ke purchase events, exposure ke baad" ke liye `(env_id, event_key, user_key, ts)`. Org aur device ke **partial indexes** sirf wahi rows index karte hain jinme org/device key hai.
- **`exposures` PRIMARY KEY `(env_id, experiment_key, unit_key)` (line 135):** Ek user ka ek experiment mein **ek hi** exposure row. Primary key hi dedup hai. `first_ts` = pehli baar kab dekha.
- **`contexts` (lines 140–147):** Har user ke latest known attributes aur `last_seen`. Simulator (Feature B) isi table se "recent real users" ka sample leta hai, aur time-travel bhi attributes yahin se leta hai. Index `last_seen DESC` se newest users jaldi milte hain.

### Rollups, drift, audit

@code migrations/001_init.sql 149-194

- **`experiment_rollups`:** Sufficient statistics: `units` (n), `total` (Σv), `total_sq` (Σv²), `converters`. Ek row per (experiment, metric, variation). Lakhon events ki jagah kuch rows.
- **`drift_incidents`:** Har mismatch ka poora record: kaunsa SDK, kaunsa version, context, SDK ne kya bola, server ne kya, dono ke buckets. Debugging ke liye sab kuch.
- **`drift_checks`:** Per-environment counters (kitne check kiye, kitne mismatch).
- **`audit_log`:** Append-only. Index `(env_id, created_at DESC)` se latest entries fast.

## 9.2 `migrations/002_experiment_salt.sql`

@code migrations/002_experiment_salt.sql

**Kyun ye alag migration?** Pehle experiment ka salt start ke time banta tha. Problem: experiment stop karke dobara start kiya toh **naya salt = naye buckets = users dusre variants mein**. Jo user pehle "discount" dekh raha tha, ab "control" dekhega. Uska data dono variants mein contaminate. Fix: salt experiment **create** hote hi ek baar ban jaata hai aur kabhi nahi badalta.

`ALTER TABLE ... DEFAULT substr(md5(random()::text), 1, 12)`: Existing rows ko bhi random 12-char salt mil jaata hai. Ye dikhata hai ki migrations "append-only" hoti hain: purani file edit nahi karte, nayi file add karte hain.

## 9.3 `store/versions.ts`: immutable version store

### Header rules aur read functions

@code src/store/versions.ts 1-55

- **Line 30–31 `SELECT_PUBLISHED`:** Ek shared SQL prefix. `AS "publishedAt"` se snake_case columns camelCase JS properties ban jaate hain.
- **`getAtTime` (lines 46–50):** Time-travel ki **core query**: `published_at <= T ORDER BY version DESC LIMIT 1`. "Jo version T se pehle ya T pe publish hua, unme se latest". Partial index ki wajah se fast.
- **`db: Db` parameter:** Har function pool ya transaction client dono le sakta hai. Isse wahi function transaction ke andar bhi use ho sakta hai (consistent read) aur bahar bhi.

### checkDoc: do-layer validation

@code src/store/versions.ts 57-64

Pehle Zod (shape sahi hai?), phir `validateDoc` (meaning sahi hai? variations exist, cycles nahi...). Status **422 Unprocessable Entity**: JSON valid hai lekin content publishable nahi. Saari problems `details` mein.

### insertVersion: concurrency-safe publish

@code src/store/versions.ts 66-114

Ye function interview mein bahut kaam aayega. **Race condition** samjho:

1. Do admins ek hi time pe publish karte hain. Dono `MAX(version)` padhte hain = 7. Dono version 8 insert karna chahte hain.
2. Bina lock ke: ek ko unique constraint error, ya (agar constraint na hota) do "version 8".

**Fix (line 77):** `SELECT ... FROM environments WHERE id = $1 FOR UPDATE`. Ye environment ke row pe **row-level lock** leta hai. Doosra transaction yahin **ruk jaata hai** jab tak pehla commit/rollback na kare. Phir doosra `MAX` padhta hai = 8, aur 9 insert karta hai. Serial, safe.

- **Line 84:** Document lock ke **baad** validate hota hai, latest state pe.
- **Line 88 `clock_timestamp()`:** `now()` transaction start ka time deta hai; `clock_timestamp()` asli current time. Lock ke liye wait kiya ho toh `now()` purana hota, aur time-travel mein do versions ka order galat ho sakta tha.
- **Line 101–112:** Audit row **same transaction** (`c`) mein. Publish commit hua toh audit bhi; rollback hua toh audit bhi gaya. Kabhi "audit mein hai lekin change nahi hua" nahi hoga.
- **Line 75 comment:** "Caller must announce() after commit." Redis ko announce transaction ke **bahar**, commit ke **baad**. Kyun? Agar commit se pehle announce karte aur commit fail ho jaata, toh SDKs ko ek aisa version mil jaata jo database mein exist hi nahi karta.

### publishChanges, rollback, initEnvironment

@code src/store/versions.ts 116-149

- **`publishWith` (lines 116–123):** Common pattern: transaction mein document banao + insert, commit ke baad announce. `build` callback alag-alag cheezein karta hai.
- **`publishChanges`:** Current doc + change set.
- **`rollback` (lines 134–139):** Purane version ka document, **naye** version number ke saath. History mein dikhega: "v12: rollback to v8". Kuch delete nahi hota.
- **`initEnvironment`:** Naye environment ka version 1 = khaali document. Isse `getCurrent` hamesha kuch lautata hai.

## 9.4 `store/drafts.ts`: drafts aur approval flow

@code src/store/drafts.ts 1-48

**State machine (lines 8–11):**

```
            submit                         approve (doosra insaan)
 draft ──────────────► pending_approval ───────────────────────► scheduled / published
   │  (no approval)          │                                        │
   └──────────────► scheduled / published                           (scheduler)
   │                         │                                        ▼
   └── reject ──► rejected ◄─┘                                  published (naya version)
                                                                draft → 'applied'
```

### createDraft

@code src/store/drafts.ts 50-71

- **Line 56:** Draft banate waqt hi validate (fail early). Agar change galat hai toh abhi pata chale, publish ke din nahi.
- **`base_version`:** Draft kis version pe bana tha. Simulator aur UI dikhate hain ("Base v8").

### publishDraft: lock ke saath

@code src/store/drafts.ts 73-96

- **Line 77 `FOR UPDATE`:** Draft row pe lock. Agar scheduler aur ek insaan ek hi second mein same draft publish karein, toh ek wait karega, aur jab uski baari aayegi tab status `applied` ho chuka hoga (line 78 check fail) toh wo error dega. Draft do baar publish nahi hoga.
- **Line 81:** Change set **current** version pe apply hota hai, `base_version` pe nahi. Matlab agar draft v8 pe bana aur abhi v11 chal raha hai, toh v11 + changes = v12. Doosre logon ke v9–v11 ke changes khoye nahi jaate.
- **Line 90:** Draft `applied` mark hota hai (ye draft row hai, published nahi, isliye trigger allow karta hai).

### submit, approve, reject

@code src/store/drafts.ts 98-144

- **`submitDraft`:** Environment `requires_approval` (prod) hai toh `pending_approval`. Warna `scheduleOrPublish`.
- **`scheduleOrPublish`:** Future `scheduledAt` hai toh `scheduled` (scheduler baad mein publish karega). Warna abhi publish.
- **Line 132: Self-approval block.** `createdBy === approver` → 403. "Four-eyes principle": production change ke liye do insaan chahiye. Test: alice draft banati hai, alice approve nahi kar sakti, bob kar sakta hai.
- **409 Conflict:** Galat state mein action (jaise already published draft ko approve). Ye HTTP ka sahi status hai "request valid hai lekin resource ki current state mein nahi ho sakti".

## 9.5 `store/cache.ts`: teen-tier cache aur race guard

### Header: design aur race condition

@code src/store/cache.ts 1-37

**Race (lines 13–16) step by step:**

1. Request R1 Redis se version 7 padhta hai (abhi tak 7 hi tha). R1 slow hai (compile kar raha hai).
2. Is beech v8 publish hota hai. Pub/sub message aata hai, memory cache clear.
3. R1 ab apna (purana) v7 memory mein `set` kar deta hai.
4. Ab memory mein v7 hai, aur koi naya message nahi aayega (v8 ka message toh aa chuka). **Process hamesha v7 serve karega.** Bahut khatarnak bug, kyunki ye randomly, rarely hota hai.

**Fix:** `latestSeen` map: har environment ka sabse bada announced version. Memory mein sirf tab daalo jab loaded version ≥ latestSeen (line 96 of the file, neeche dekho).

### Subscriber aur announce

@code src/store/cache.ts 39-67

- **Line 47–53:** Message `"3:8"` aaya → latestSeen update → agar memory mein purana version hai toh delete → `configEvents.emit('changed', 3, 8)`. SSE route ye event sunta hai.
- **`setMaxListeners(0)` (line 35):** Har SSE connection ek listener hai. Node default 10 listeners pe warning deta hai; 1000 SDKs connected ho sakte hain, isliye limit hata di.
- **`announce` (lines 62–67):** Order important: pehle apna latestSeen aur memory update, phir Redis `SET` (naye processes ke liye), phir `PUBLISH` (running processes ke liye).

### getServing aur historical versions

@code src/store/cache.ts 69-122

- **Line 88–94:** Redis miss → Postgres se load → Redis mein bhar do (read-through cache).
- **Line 96:** Race guard.
- **`getCompiledVersion` (lines 101–114):** Time-travel aur drift auditor ke liye **purane** versions. Ek chhota LRU-jaisa cache (64 entries; Map insertion order se sabse purana entry delete). Purane versions immutable hain, toh inhe cache karna **hamesha safe** hai: invalidation ki zaroorat hi nahi. Immutability ka ek aur fayda.
- **`clearLocalCaches`:** Sirf tests ke liye.

## 9.6 `store/audit.ts`

@code src/store/audit.ts

Chhoti file, ek bada principle (line 4–5): **audit row ussi transaction client se likho** jisme change ho raha hai. `db: Db` parameter wahi `c` (transaction client) leta hai. Isse audit log aur asli data kabhi out of sync nahi hote.
