# 17. `dashboard/`: read-only web dashboard

Dashboard baad mein add hua, aur iska design ek principle pe hai: **API ke upar ek patli view, koi naya backend logic nahi.** Har number jo screen pe dikhta hai, wo kisi `/api` call se aata hai.

| Decision | Kyun |
|---|---|
| Plain HTML/CSS/ES modules, koi framework nahi | Build step nahi, dependency nahi; Express seedha static files serve karta hai |
| Read-only | Publish, kill, rollback CLI/API mein hi rehte hain, jahan approvals aur audit lagte hain |
| `textContent`, kabhi `innerHTML` nahi | Flag keys, user IDs, rule descriptions database se aate hain; XSS impossible |
| Hash routing (`#flags`, `#why?flag=x`) | Static site; har view linkable aur refresh-safe |
| Light/dark theme tokens | `prefers-color-scheme` se system theme follow |

**Kaise kholein:** `npm run dev`, phir `http://localhost:4000/dashboard/`, aur `.prism-cli.json` ki `adminKey` paste karo.

## 17.1 `dashboard/index.html`

@code dashboard/index.html

Header mein tabs aur environment picker (shuru mein `hidden`), `<main id="view">` mein views render hote hain. `<script type="module">`: browser native ES modules, `import`/`export` bina bundler ke.

## 17.2 `dashboard/js/api.js`: authenticated fetch

@code dashboard/js/api.js 11-28

- **localStorage try/catch mein (lines 13–28):** Private window ya strict browser settings mein storage throw kar sakta hai. Tab bhi dashboard chalega, bas refresh pe dobara login.
- **`state` (line 11):** Poore app ka shared state: sirf key aur selected environment.

@code dashboard/js/api.js 47-80

- **`x-prism-actor: dashboard`:** Audit log mein pata chale request dashboard se aayi.
- **Error handling (lines 57–68):** Response text ko JSON parse karne ki koshish; fail ho toh text hi message. Server ka `error.message` Error mein, aur `status` bhi (connect screen 401/403 ko "key rejected" dikhata hai).

## 17.3 `dashboard/js/ui.js`: DOM helpers

@code dashboard/js/ui.js 8-27

**`h()` helper (lines 9–19):** React ke `createElement` jaisa chhota function. `h('div', {class: 'card'}, child1, 'text')`:

- `on...` attributes event listeners bante hain (`onclick`).
- Text children `document.createTextNode()` se, **kabhi HTML ki tarah parse nahi hote**. Agar kisi ne flag ka description `<script>alert(1)</script>` rakha ho, toh wo text ki tarah dikhega, chalega nahi. Isko XSS (Cross-Site Scripting) protection kehte hain.
- Falsy children skip: `cond ? h(...) : null` pattern kaam karta hai.

@code dashboard/js/ui.js 57-84

**`weightBar`:** Rollout ko stacked colored bar mein: `on 10% | off 90%`. Width = weight/100 percent. Legend neeche.

@code dashboard/js/ui.js 120-140

- **`load()` (lines 122–130):** Har async view ka common pattern: "Loading…" dikhao, build function chalao, result ya red error box. Ek jagah error handling.
- **`describeCondition` (lines 133–140):** Condition tree ko ek line text mein: `country eq "IN" AND (plan eq "pro" OR in segment "beta")`. Recursive, jaise engine.

## 17.4 `dashboard/js/main.js`: connect, environment, routing

@code dashboard/js/main.js 66-126

- **`connect()` (lines 72–96):** `/api/projects` se key validate bhi hoti hai aur environments bhi milte hain. 401/403 → "That key was rejected." Network error → "Cannot reach the API".
- **`route()` (lines 98–108):** `location.hash` se view chuno (`#why?flag=checkout-v2` → view `why`, params `flag=checkout-v2`). Active tab highlight. View `load()` ke andar render.
- **Line 122:** `hashchange` event pe route. Browser back/forward button bhi kaam karta hai.

## 17.5 `dashboard/js/flags.js`: flags aur dependency graph

@code dashboard/js/flags.js 9-29

- **`flagStatus`:** KILLED (red) > off > on (green). Same priority jo evaluation order mein hai.
- **`serveView`:** Fixed variation ho toh colored dot + naam, rollout ho toh `weightBar`. Har variation ka color uske index se, taaki ek flag ke andar consistent rahe.

@code dashboard/js/flags.js 75-88

Prerequisite tree nested `<ul>` se (CLI ke ASCII tree ka web version).

## 17.6 `dashboard/js/experiments.js`: results page

Ye dashboard ka sabse "smart" view hai, kyunki ye stats engine ke order ko visually follow karta hai.

@code dashboard/js/experiments.js 46-70

**SRM box pehle:** Green ("SRM check passed: observed 1990 / 2012 vs expected 2001 / 2001, p = 0.7280") ya red ("results below are NOT trustworthy").

@code dashboard/js/experiments.js 72-107

- **Progress bars:** Har variant ka "Progress to 3,999 per variant": 49.8%, 50.3%.
- **Peeking guard visible:** Ready nahi toh orange box: "Peeking guard: not enough data... The verdict stays hidden until then."

@code dashboard/js/experiments.js 109-145

**Confidence interval bars:**

- Saari comparisons ke liye **shared scale**, aur 0 hamesha visible (line 112–113), taaki intervals compare ho sakein.
- Ek vertical line = zero. Colored range = interval. Range 0 ko cross karti hai = koi clear farq nahi (grey). Poori range 0 ke upar = better (green), neeche = worse (red).
- Ye forest-plot style visualization hai jo experimentation dashboards mein standard hai.

## 17.7 `dashboard/js/insights.js`: why, timeline, simulate

@code dashboard/js/insights.js 14-45

Form: flag dropdown, user key, optional date-time. Submit pe `/why` aur `/timeline` **parallel** (`Promise.all`, line 50 ke paas) call hote hain.

@code dashboard/js/insights.js 146-197

Draft pe click → `/simulate` POST → warnings (orange boxes), har flag ke "users changed" aur transitions (`off → on: 749`), aur experiment effects table (enrolled before → after, leaving/joining, switched, projected SRM p).

## 17.8 `dashboard/js/health.js`: history aur health

@code dashboard/js/health.js 44-60

- **Teen calls parallel:** `/health`, `/drift`, `/interactions`.
- **Lines 47–50:** `replaceChildren` ke andar ek wrapper `div`. **Ek bug ka fix:** Pehle conditional sections (`drift.recent?.length ? card(...) : null`) seedha `replaceChildren` ko diye the, aur browser `null` ko text "null" bana deta hai. Page pe "null" dikh raha tha. `h()` falsy children skip karta hai, isliye wrapper se fix.

**Testing:** Dashboard ko Chrome mein khol ke har tab check kiya (DOM text read karke). Teen bugs mile aur fix hue: (1) connect screen pe tabs dikh rahe the kyunki CSS `display: flex` ne `hidden` attribute ko override kiya (fix: `[hidden] { display: none !important }`), (2) upar wala "null", (3) Why page pe experiment info raw JSON mein tha.
