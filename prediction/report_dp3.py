#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Bao cao nghiem thu DP3 tu cac file thu thap (snapshots/resolutions/gaps).
Chi dem du lieu VERIFIED vao tap danh gia chinh thuc; cac trang thai khac duoc thong ke rieng."""
import hashlib
import json
import sys
from collections import Counter
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent


def load_jsonl(name):
    p = HERE / name
    if not p.exists():
        return [], None
    rows = []
    bad = 0
    for line in p.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            rows.append(json.loads(line))
        except Exception:
            bad += 1
    h = hashlib.sha256(p.read_bytes()).hexdigest()
    return rows, dict(bytes=p.stat().st_size, sha256=h, bad_lines=bad)


def pct(vals, q):
    v = [x for x in vals if x is not None]
    return float(np.percentile(v, q)) if len(v) >= 3 else None


def main():
    snaps, snap_hash = load_jsonl("prediction_snapshots.jsonl")
    resols, res_hash = load_jsonl("prediction_resolutions.jsonl")
    gaps, gap_hash = load_jsonl("prediction_gaps.jsonl")

    topics = {r.get("topicId") for r in snaps if r.get("topicId") is not None}
    full_topics = {r.get("topicId") for r in snaps if r.get("topicId") is not None and r.get("upAsk") is not None and r.get("downAsk") is not None}
    qual = Counter(r.get("dataQuality", "MISSING") for r in snaps)
    seen = Counter((r.get("topicId"), r.get("ts")) for r in snaps)
    dup = sum(c - 1 for c in seen.values() if c > 1)
    verified_res = [r for r in resols if r.get("dataQuality") == "VERIFIED"]

    report = {
        "snapshots": len(snaps),
        "snapshot_quality": dict(qual),
        "pct_snapshots_verified": (100.0 * qual.get("VERIFIED", 0) / len(snaps)) if snaps else 0.0,
        "rounds_collected": len(topics),
        "rounds_with_full_up_down_ask": len(full_topics),
        "pct_rounds_complete": (100.0 * len(full_topics) / len(topics)) if topics else 0.0,
        "resolutions": len(resols),
        "resolutions_verified": len(verified_res),
        "gaps_events": len(gaps),
        "gap_types": dict(Counter(g.get("type", "?") for g in gaps)),
        "duplicate_snapshot_keys": int(dup),
        "distributions": {
            "upSpread": {"median": pct([r.get("upSpread") for r in snaps], 50), "p90": pct([r.get("upSpread") for r in snaps], 90)},
            "downSpread": {"median": pct([r.get("downSpread") for r in snaps], 50), "p90": pct([r.get("downSpread") for r in snaps], 90)},
            "upDepth": {"median": pct([r.get("upDepth") for r in snaps], 50), "p90": pct([r.get("upDepth") for r in snaps], 90)},
            "downDepth": {"median": pct([r.get("downDepth") for r in snaps], 50), "p90": pct([r.get("downDepth") for r in snaps], 90)},
            "feeRateBps": {"median": pct([r.get("feeRateBps") for r in snaps], 50)},
            "tauSec": {"median": pct([r.get("tauSec") for r in snaps], 50), "p10": pct([r.get("tauSec") for r in snaps], 10), "p90": pct([r.get("tauSec") for r in snaps], 90)},
        },
        "files": {"snapshots": snap_hash, "resolutions": res_hash, "gaps": gap_hash},
    }
    out = HERE / "dp3_report.json"
    out.write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(report, indent=1, ensure_ascii=False))
    print("Da ghi:", out)


if __name__ == "__main__":
    main()
