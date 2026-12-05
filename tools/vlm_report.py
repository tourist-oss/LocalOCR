"""汇总 _eval_vlm.py 的结果：总体指标 + 置信度校准曲线 + 推荐阈值。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def f1(p: float, r: float) -> float:
    return 0.0 if p + r == 0 else 2 * p * r / (p + r)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", default="_dl/eval_vlm.json")
    args = ap.parse_args()
    data = json.loads((ROOT / args.json).read_text(encoding="utf-8"))

    print(f"set={data['set']}  max_side={data['max_side']}")
    print("\n== 总体 ==")
    hdr = f"{'model':<9}{'页数':>4}{'CER均':>8}{'CER中位':>9}{'行比':>7}{'字比':>7}{'添标点':>7}{'秒/页':>8}{'均p':>7}"
    print(hdr)
    for name, m in data["models"].items():
        print(f"{name:<9}{len(m['pages']):>4}{m['mean_cer']*100:>7.2f}%{m['median_cer']*100:>8.2f}%"
              f"{m['mean_line_ratio']:>7.2f}{m['mean_len_ratio']:>7.2f}{m['mean_added_punct']:>7.1f}"
              f"{m['mean_secs']:>8.1f}{m['mean_p']:>7.3f}")

    print("\n== 置信度校准（按 token 概率分桶，只统计汉字/数字）==")
    for name, m in data["models"].items():
        agg = {}
        for page in m["pages"]:
            for b in page.get("confidence", {}).get("buckets", []):
                if b["n"]:
                    slot = agg.setdefault(b["lo"], [0, 0])
                    slot[0] += b["n"]
                    slot[1] += b["err"]
        print(f"\n{name}:")
        print("   p 区间       字数     错字    错率")
        for lo in sorted(agg):
            n, e = agg[lo]
            print(f"   {lo:.1f}-{lo+0.2:.1f}   {n:>7}{e:>7}   {e/n*100:>6.2f}%")

        sweep = {}
        for page in m["pages"]:
            if "cer" not in page:
                continue
            total_err = max(1, round(page["cer"] * page["gt_chars"]))
            for s in page.get("confidence", {}).get("sweep", []):
                slot = sweep.setdefault(s["t"], {"flagged": 0, "err": 0, "total_err": 0})
                slot["flagged"] += s["flagged"]
                slot["err"] += round(s["precision"] * s["flagged"])
                slot["total_err"] += total_err
        best = None
        print("   阈值   命中   精确率  召回率    F1")
        for t in sorted(sweep):
            slot = sweep[t]
            flagged, err = slot["flagged"], slot["err"]
            if flagged:
                prec = err / flagged
                rec = err / max(1, slot["total_err"])
                score = f1(prec, rec)
                print(f"   {t:.1f}   {flagged:>5}  {prec*100:>6.1f}% {rec*100:>6.1f}%  {score:.3f}")
                if best is None or score > best[1]:
                    best = (t, score)
            else:
                print(f"   {t:.1f}   {flagged:>5}       -       -      -")
        if best:
            print(f"   -> 推荐阈值 {best[0]:.1f}（F1 {best[1]:.3f}）")

    names = list(data["models"])
    if len(names) > 1:
        print("\n== 逐页 CER 对比 ==")
        print(f"{'page':<16}" + "".join(f"{n:>10}" for n in names))
        by_page = {n: {p["page"]: p.get("cer") for p in data["models"][n]["pages"]} for n in names}
        pages = sorted({p["page"] for n in names for p in data["models"][n]["pages"]})
        for page in pages:
            cells = "".join(
                f"{by_page[n].get(page, float('nan'))*100:>9.2f}%" if by_page[n].get(page) is not None else f"{'-':>10}"
                for n in names
            )
            print(f"{page:<16}{cells}")


if __name__ == "__main__":
    main()
