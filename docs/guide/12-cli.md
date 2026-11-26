# 14. `src/cli/`: terminal tool

CLI ek **pure API client** hai: koi database access nahi, sab kuch REST API se. Matlab CLI jo kar sakta hai, wahi koi bhi doosra client (dashboard, CI script, Postman) bhi kar sakta hai. Teen files: parsing (`prism.ts`), commands (`commands.ts`), formatting (`render.ts`).

## 14.1 `cli/prism.ts`: parsing aur connection

### Help text

@code src/cli/prism.ts 25-47

Poore CLI ka nakshaa. Har command ek line.

### main()

@code src/cli/prism.ts 76-128

- **`parseArgs` (line 50, upar wale block se pehle):** Node ka built-in argument parser (`node:util`). Koi `commander`/`yargs` dependency nahi. `strict: false` se unknown flags error nahi dete.
- **Settings priority (lines 80–83):** `--url` flag > `PRISM_URL` env var > `.prism-cli.json` > default. Ye standard CLI pattern hai (git, kubectl, aws sab aise hi karte hain): explicit sabse upar, file sabse neeche.
- **`api()` helper (lines 91–105):** Har request pe auth header aur `x-prism-actor` (audit log mein "cli" ya `PRISM_ACTOR` env var se naam). Non-2xx pe server ka error code aur message ke saath Error.
- **`env()` (lines 106–110):** Environment chahiye aur nahi mila toh helpful message: "pass --env <id>, set PRISM_ENV, or run `prism seed`".
- **Lines 122–128: Friendly errors.** Server band hai (`fetch failed`) toh "is `npm run dev` running?". Exit code 1 set hota hai (scripts mein failure detect ho sake), lekin stack trace nahi dikhta.

## 14.2 `cli/commands.ts`: har command ek function

### Helpers aur monotonic rollout

@code src/cli/commands.ts 20-45

- **`show()` (line 21):** `--json` diya toh raw API response (scripts ke liye), warna human-readable render. Har command ye pattern use karta hai.
- **`rolloutFor` (lines 36–45):** `flags rollout checkout-v2 30` ko `[on: 3000, off: 7000]` mein badalta hai. **Target pehle** = monotonic ramp (Chapter 6). Target = pehla variation jo off nahi hai.

### flags command

@code src/cli/commands.ts 47-113

- **`enable`/`disable`/`rollout`:** Flag GET karo, ek field badlo, PUT karo. Server ka draft pipeline approval rules lagayega.
- **`kill`/`unkill`:** Seedha kill endpoint (approval bypass).
- **`draft` (lines 97–109):** Draft banata hai lekin **submit nahi karta**. Output batata hai agla step: `simulate --flag ... --draft N`. Ye CLI ka "guided workflow" hai.

### Baaki commands

@code src/cli/commands.ts 155-231

- **`enc = encodeURIComponent`:** Query params mein user input (jaise `--attrs '{"country":"US"}'`) safely encode.
- **`seed` (lines 217–226):** Dynamic import (`await import(...)`): seed script sirf tab load hota hai jab chahiye. Result `.prism-cli.json` mein save, taaki baaki commands bina flags ke kaam karein.
- **`bench`:** Benchmark script import karta hai (wo khud chal padta hai).

## 14.3 `cli/render.ts`: terminal formatting

@code src/cli/render.ts 1-36

- **`table()` (lines 6–18):** Har column ki width = sabse lambi value (max 60), `padEnd` se align. Header ke neeche `----`.
- **Pure functions (line 3):** Sirf strings lautate hain. Test karna aasaan.
- **Line 23 ESLint disable:** API responses ko field-by-field render karne ke liye `any` allow kiya, ek comment ke saath (kyun).

### ASCII dependency tree

@code src/cli/render.ts 69-80

`├─`, `└─`, `│` characters se tree, jaise `tree` command. Recursive `up()` function har level pe indent badhata hai.

**Asli output:**

```
impact of flag "express-pay" (config v8)

prerequisites (upstream):
  └─ checkout-v2 must be "on"

  [ express-pay ]
      │
dependents (downstream, break if this flag changes):
  (none)

segments used: (none)
experiments: (none)
```

**Results ka asli output** (demo experiment, peeking guard active):

```
experiment pricing-test (running) - fixed-horizon analysis
SRM check ok (p = 0.7280; observed 1990 / 2012)

PRIMARY metric purchase (conversion): not enough data: need 3999 units per variant, have 1990
variant   units  value   progress
--------  -----  ------  --------
control   1990   0.0965  49.76%
discount  2012   0.1238  50.31%
```

Dekho: discount 12.4% vs control 9.6% bahut achha lag raha hai, lekin Prism verdict **nahi** de raha, kyunki sirf ~50% planned sample mila hai. Yahi peeking guard hai.

**Power calculator:**

```
$ npm run prism -- power --baseline 0.1 --mde 0.05 --daily 20000
need 57763 units per variant (115526 total) at alpha 0.05 per comparison; about 6 days at the given traffic
```
