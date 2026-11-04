"""test_conformance.py - runs the shared conformance suite against the Python evaluator.

Usage:  python packages/sdk-python/test_conformance.py [path/to/vectors.json]
Exits 1 and prints the first mismatches if any vector disagrees with the reference engine.
Also checks the bucket test vectors from docs/BUCKETING.md.
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from prism_eval import bucket, evaluate  # noqa: E402

DOC_VECTORS = [
    ("checkout-v2", "checkout-v2", "user-1", 3608),
    ("checkout-v2", "checkout-v2", "user-2", 9831),
    ("new-nav", "s1", "alice", 1381),
    ("exp-pricing", "salt42", "org-9", 4801),
    ("f", "s", "", 8391),
]


def main():
    for key, salt, unit, expected in DOC_VECTORS:
        got = bucket(key, salt, unit)
        assert got == expected, f"bucket({key!r}, {salt!r}, {unit!r}) = {got}, expected {expected}"

    path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "..", "..", "conformance", "vectors.json")
    with open(path, encoding="utf-8") as f:
        suite = json.load(f)
    config = suite["config"]
    failures = []
    start = time.perf_counter()
    for i, v in enumerate(suite["vectors"]):
        variation, b, reason = evaluate(config, v["flagKey"], v["context"])
        if variation != v["variation"] or b != v["bucket"] or reason != v["reason"]:
            failures.append((i, v, (variation, b, reason)))
    elapsed = time.perf_counter() - start
    total = len(suite["vectors"])
    print(f"python conformance: {total - len(failures)}/{total} vectors passed in {elapsed * 1000:.0f} ms "
          f"(+{len(DOC_VECTORS)} bucket vectors)")
    for i, v, got in failures[:10]:
        print(f"  #{i} flag={v['flagKey']} ctx={json.dumps(v['context'])} expected=({v['variation']}, {v['bucket']}, {v['reason']}) got={got}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
