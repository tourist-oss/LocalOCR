"""在最难的若干页上对比三档 CER，回答「换档能不能救难页」。

用法：python _eval_hwdb_worst.py [--n 10] [--set 2.0Test]
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "app"))
sys.path.insert(0, str(ROOT))

from _eval_hwdb import EXPORT, cer, load_truth  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", default="2.0Test")
    ap.add_argument("--n", type=int, default=10)
    ap.add_argument("--out", default="_eval/_hwdb_worst.json")
    args = ap.parse_args()

    base = json.loads((ROOT / "_eval" / "_hwdb_small415.json").read_text(encoding="utf-8"))
    worst = [r["page"] for r in sorted(base["rows"], key=lambda r: -r["cer"])[: args.n]]
    truth = load_truth(args.set)
    print("worst pages:", ", ".join(worst), flush=True)

    from ocr_core import OcrEngine

    result = {}
    for tier in ("small", "medium", "hand"):
        engine = OcrEngine(tier)
        engine.load()
        t0 = time.time()
        tot_ref = 0
        tot_err = 0.0
        per = {}
        for name in worst:
            img = EXPORT / "pages" / args.set / f"{name}.jpg"
            page = engine.recognize(str(img))
            hyp = "\n".join(l.text for l in page.lines)
            rate, n = cer(truth[name], hyp)
            tot_ref += n
            tot_err += rate * n
            per[name] = round(rate, 4)
        result[tier] = dict(
            cer=round(tot_err / max(1, tot_ref), 4),
            chars=tot_ref,
            seconds=round(time.time() - t0, 1),
            per_page=per,
        )
        print(tier, json.dumps(result[tier], ensure_ascii=False), flush=True)

    Path(args.out).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
