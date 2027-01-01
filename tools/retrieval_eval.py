"""Score ranked passage IDs offline. Run python tools/retrieval_eval.py cases.jsonl -k 5.

Each line represents one query, for example
{"relevant": ["a", "b"], "retrieved": ["x", "a", "a"]}

At k=3 this yields recall 0.5, reciprocal rank 0.5 and hit rate 1.
Repeated results consume rank positions but only earn credit once.
"""

import argparse
import json
from pathlib import Path


def evaluate(lines, k):
    """Compute macro averages across queries with at least one known answer."""
    if k < 1:
        raise ValueError("k must be positive")
    count = hits = 0
    recall = reciprocal = 0.0
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            case = json.loads(line)
            for field in ("relevant", "retrieved"):
                ids = case[field]
                if not isinstance(ids, list) or any(
                    not isinstance(item, str) or not item.strip() for item in ids
                ):
                    raise ValueError(f"{field} must contain nonblank string IDs")
            relevant = set(case["relevant"])
            if not relevant:
                raise ValueError("at least one relevant ID is required")
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"line {number}: {exc}") from exc

        ranked = case["retrieved"][:k]
        recall += len(relevant.intersection(ranked)) / len(relevant)
        for rank, item in enumerate(ranked, 1):
            if item in relevant:
                hits += 1
                reciprocal += 1 / rank
                break
        count += 1

    if not count:
        raise ValueError("no queries supplied")
    return {
        "queries": count,
        "k": k,
        "recall": recall / count,
        "mrr": reciprocal / count,
        "hit_rate": hits / count,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cases", type=Path)
    parser.add_argument("-k", type=int, default=5)
    args = parser.parse_args()
    try:
        with args.cases.open(encoding="utf-8") as source:
            print(json.dumps(evaluate(source, args.k), indent=2))
    except (OSError, ValueError) as error:
        parser.error(str(error))
