# Bucketing and evaluation spec

This document is the contract every Prism SDK must implement. If you follow it exactly, your SDK
returns the same variation and the same bucket as the server for every input. The conformance suite
(`docs/conformance-vectors.json`, 10,000 vectors) checks this mechanically.

## 1. The bucket function

```
input   = key + ":" + salt + ":" + unitKey          (UTF-8)
digest  = SHA-256(input)                              (lowercase hex, 64 chars)
bucket  = parseInt(digest[0..8], 16) mod 10000        (integer 0..9999)
```

- `key` is the flag key (for rollouts), the experiment key (variant assignment) or the layer key
  (experiment enrollment).
- `salt` is the flag's, experiment's or layer's `salt` field. Changing a salt reshuffles everyone,
  which is occasionally what you want (re-randomizing) and usually is not.
- `unitKey` is the context key for rollouts. For experiments it is the assignment unit: the
  context key (`user`), or the string attribute `org` or `device`.

Why SHA-256 and not MurmurHash, which many platforms use? SHA-256 is in every language's
standard library (Node `crypto`, Python `hashlib`, Java `MessageDigest`, Go `crypto/sha256`), so
a new SDK needs no third-party hash package and cannot get a slightly different port of it. It is
slower than Murmur (about 1 µs per hash), which is irrelevant next to a network call and still fast
enough locally (see benchmarks).

Modulo bias: 2^32 mod 10000 = 7296, so buckets 0..7295 are hit by 429,497 hash values and the rest
by 429,496. That is a relative bias of 0.0002%, far below anything measurable.

### Test vectors

| key | salt | unitKey | first 8 hex | as integer | bucket |
|---|---|---|---|---|---|
| `checkout-v2` | `checkout-v2` | `user-1` | `47efe338` | 1206903608 | **3608** |
| `checkout-v2` | `checkout-v2` | `user-2` | `98f65297` | 2566279831 | **9831** |
| `new-nav` | `s1` | `alice` | `15fc60c5` | 368861381 | **1381** |
| `exp-pricing` | `salt42` | `org-9` | `89db3601` | 2312844801 | **4801** |
| `f` | `s` | *(empty)* | `249583d7` | 613778391 | **8391** |

These were produced by `src/core/hash.ts` and cross-checked independently with Python `hashlib`.

## 2. Weighted selection

Weights are integers in basis points (1 = 0.01%) and must sum to exactly 10000. Walk the list in
order and keep a running total; the first entry whose running total is greater than the bucket wins.

```
weights [on: 2000, off: 8000]
bucket 0..1999   -> on
bucket 2000..9999 -> off
```

**Monotonic ramps.** Ranges always start at 0 and follow list order. Raising `on` from 1000 to 2000
grows its range from `[0,1000)` to `[0,2000)`, so every user who had the feature keeps it. Only new
users are added. `tests/unit/evaluate.test.ts` proves this on 100,000 users across 10 → 20 → 35 →
50 → 100%. The guarantee breaks if you reorder variations or change the salt. The simulator
(`prism simulate`) reports this as users changing variant.

## 3. Evaluating one flag

The first step that decides wins:

1. Flag missing → variation `null`, reason `FLAG_NOT_FOUND`.
2. `killSwitch` true → `offVariation`, `KILL_SWITCH`.
3. `enabled` false → `offVariation`, `OFF`.
4. `overrides[context.key]` exists → that variation, `OVERRIDE`.
5. For each prerequisite `{flagKey, variation}`, evaluate that flag with the same context. If its
   variation differs (or the flag is missing), serve `offVariation`, reason `PREREQUISITE_FAILED`.
6. For each rule in order, if `condition` matches, resolve `serve`, reason `RULE_MATCH`.
   A `{rollout}` serve uses `bucket(flag.key, flag.salt, context.key)`.
7. If a running experiment is attached to this flag and the context has the experiment's unit:
   `lb = bucket(layer.key, layer.salt, unitKey)`. If `layer.start <= lb < layer.end`, the unit
   is enrolled and gets `pickWeighted(variants, bucket(exp.key, exp.salt, unitKey))`, reason
   `EXPERIMENT`. Experiments in the same layer own disjoint ranges, so they never share a unit.
8. Otherwise resolve `fallthrough`, reason `FALLTHROUGH`.

## 4. Conditions

A condition is one of:

- `{attribute, op, values, negate?}`
- `{segment, negate?}`
- `{all: [...]}` (AND, true for an empty list)
- `{any: [...]}` (OR, false for an empty list)

Attribute lookup: `"key"` means `context.key`; any other name reads `context.attributes[name]`.
**A missing or null attribute makes the condition false, even with `negate`.**

| op | true when |
|---|---|
| `eq` | attribute has the same JSON type as `values[0]` and is equal (`1 ≠ "1"`, `true ≠ 1`) |
| `neq` | not `eq` |
| `in` | `eq` to any value |
| `contains` | attribute is a string containing any string value |
| `startsWith` | attribute is a string starting with any string value |
| `gt` / `lt` | attribute and `values[0]` are both numbers and compare `>` / `<` |
| `semverGt` | both parse as `MAJOR.MINOR.PATCH[-pre]` (optional leading `v`) and attribute is greater; a release beats its prereleases; prerelease tags are compared as plain strings |
| `regex` | attribute is a string of at most 1024 chars and matches `values[0]`. Patterns over 256 chars and patterns with nested quantifiers like `(a+)+` are rejected at publish time. Use the common subset of JS/Python regex syntax. |

Segments: if the context key is in `excluded` → false; in `included` → true; otherwise the
segment's `condition` decides (false if it has none).
