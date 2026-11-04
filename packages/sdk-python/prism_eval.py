"""prism_eval.py - minimal Prism evaluator in Python (bucketing + targeting rules).

Written from docs/BUCKETING.md, not translated from the TypeScript, so that the conformance
suite actually tests the SPEC: if both implementations agree on 10,000 vectors, the spec is
unambiguous enough for an independent implementation. Scope: kill switch, on/off, overrides,
rules (all operators, segments, AND/OR, negate), rollouts. No prerequisites or experiments.

Standard library only.
"""
import hashlib
import re

BUCKETS = 10000
REGEX_MAX_INPUT = 1024
_SEMVER = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$")
_regex_cache = {}


def bucket(key, salt, unit_key):
    digest = hashlib.sha256(f"{key}:{salt}:{unit_key}".encode("utf-8")).hexdigest()
    return int(digest[:8], 16) % BUCKETS


def pick_weighted(weights, b):
    upper = 0
    for w in weights:
        upper += w["weight"]
        if b < upper:
            return w["variation"]
    return weights[-1]["variation"]


def _is_number(v):
    # In JSON/JS, true/false are not numbers; in Python bool is a subclass of int, so exclude it.
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _same(a, b):
    """Type-strict equality, matching JavaScript `typeof a === typeof b && a === b`."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if _is_number(a) or _is_number(b):
        return _is_number(a) and _is_number(b) and a == b
    if isinstance(a, str) or isinstance(b, str):
        return isinstance(a, str) and isinstance(b, str) and a == b
    return False


def _semver(v):
    if not isinstance(v, str):
        return None
    m = _SEMVER.match(v)
    if not m:
        return None
    return int(m.group(1)), int(m.group(2)), int(m.group(3)), m.group(4)


def semver_greater(a, b):
    x, y = _semver(a), _semver(b)
    if x is None or y is None:
        return False
    if x[:3] != y[:3]:
        return x[:3] > y[:3]
    if x[3] == y[3]:
        return False
    if x[3] is None:
        return True  # a release is greater than its prereleases
    if y[3] is None:
        return False
    return x[3] > y[3]


def apply_operator(op, attr, values):
    first = values[0] if values else None
    if op == "eq":
        return _same(attr, first)
    if op == "neq":
        return not _same(attr, first)
    if op == "in":
        return any(_same(attr, v) for v in values)
    if op == "contains":
        return isinstance(attr, str) and any(isinstance(v, str) and v in attr for v in values)
    if op == "startsWith":
        return isinstance(attr, str) and any(isinstance(v, str) and attr.startswith(v) for v in values)
    if op == "gt":
        return _is_number(attr) and _is_number(first) and attr > first
    if op == "lt":
        return _is_number(attr) and _is_number(first) and attr < first
    if op == "semverGt":
        return semver_greater(attr, first)
    if op == "regex":
        if not isinstance(attr, str) or len(attr) > REGEX_MAX_INPUT or not isinstance(first, str):
            return False
        if first not in _regex_cache:
            _regex_cache[first] = re.compile(first)
        return _regex_cache[first].search(attr) is not None  # JS RegExp.test == search anywhere
    return False


def match_condition(cond, ctx, segments, depth=0):
    if depth > 16:
        return False
    if "all" in cond:
        return all(match_condition(c, ctx, segments, depth + 1) for c in cond["all"])
    if "any" in cond:
        return any(match_condition(c, ctx, segments, depth + 1) for c in cond["any"])
    if "segment" in cond:
        hit = match_segment(cond["segment"], ctx, segments, depth + 1)
        return (not hit) if cond.get("negate") else hit
    name = cond["attribute"]
    attr = ctx["key"] if name == "key" else ctx.get("attributes", {}).get(name)
    if attr is None:
        return False  # missing attribute never matches, even when negated
    raw = apply_operator(cond["op"], attr, cond["values"])
    return (not raw) if cond.get("negate") else raw


def match_segment(key, ctx, segments, depth=0):
    seg = segments.get(key)
    if seg is None:
        return False
    if ctx["key"] in seg.get("excluded", []):
        return False
    if ctx["key"] in seg.get("included", []):
        return True
    cond = seg.get("condition")
    return match_condition(cond, ctx, segments, depth) if cond else False


def _serve(serve, flag, ctx):
    if "variation" in serve:
        return serve["variation"], None
    b = bucket(flag["key"], flag["salt"], ctx["key"])
    return pick_weighted(serve["rollout"], b), b


def evaluate(config, flag_key, ctx):
    """Returns (variation, bucket, reason) for one flag. Mirrors docs/BUCKETING.md section 3."""
    flag = config["flags"].get(flag_key)
    if flag is None:
        return None, None, "FLAG_NOT_FOUND"
    if flag.get("killSwitch"):
        return flag["offVariation"], None, "KILL_SWITCH"
    if not flag["enabled"]:
        return flag["offVariation"], None, "OFF"
    override = flag.get("overrides", {}).get(ctx["key"])
    if override is not None:
        return override, None, "OVERRIDE"
    if flag.get("prerequisites") or config.get("experiments"):
        raise NotImplementedError("the minimal Python evaluator does not support prerequisites or experiments")
    for rule in flag.get("rules", []):
        if match_condition(rule["condition"], ctx, config["segments"]):
            variation, b = _serve(rule["serve"], flag, ctx)
            return variation, b, "RULE_MATCH"
    variation, b = _serve(flag["fallthrough"], flag, ctx)
    return variation, b, "FALLTHROUGH"
