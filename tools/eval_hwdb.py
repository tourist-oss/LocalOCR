"""HWDB 页级 OCR 评测：页图 → 识别文本 → 与真值算字错率。

用法：
  python _eval_hwdb.py --set 2.0Test --limit 100 [--tier small] [--out _eval/_hwdb_small.json]
"""
from __future__ import annotations
import argparse, json, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "app"))

EXPORT = ROOT / "hwdb" / "export"


def norm(text: str, keep_punct: bool = False) -> str:
    out = []
    for ch in text:
        if ch.isspace():
            continue
        if not keep_punct and not ("\u4e00" <= ch <= "\u9fff" or ch.isdigit()):
            continue
        out.append(ch)
    return "".join(out)


def cer(ref: str, hyp: str) -> tuple[float, int]:
    ref, hyp = norm(ref), norm(hyp)
    if not ref:
        return 0.0, 0
    prev = list(range(len(hyp) + 1))
    for i, rc in enumerate(ref, 1):
        cur = [i]
        for j, hc in enumerate(hyp, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rc != hc)))
        prev = cur
    return prev[-1] / len(ref), len(ref)


def load_truth(setname: str) -> dict[str, str]:
    rec = EXPORT / f"rec_{setname}.txt"
    pages: dict[str, list[tuple[int, str]]] = {}
    for line in rec.read_text(encoding="utf-8").splitlines():
        if "\t" not in line:
            continue
        rel, text = line.split("\t", 1)
        stem = Path(rel).stem          # 006-P16_03
        page, _, idx = stem.rpartition("_")
        pages.setdefault(page, []).append((int(idx), text))
    truth: dict[str, str] = {}
    for page, items in pages.items():
        items.sort()
        truth[page] = "".join(t for _, t in items)
    return truth


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", default="2.0Test")
    ap.add_argument("--limit", type=int, default=100)
    ap.add_argument("--tier", default="small")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    from ocr_core import OcrEngine

    truth = load_truth(args.set)
    names = sorted(truth)[: args.limit]
    engine = OcrEngine(args.tier)
    engine.load()

    rows = []
    tot_ref = 0
    tot_err = 0.0
    t0 = time.time()
    for name in names:
        img = EXPORT / "pages" / args.set / f"{name}.jpg"
        if not img.exists():
            continue
        page = engine.recognize(str(img))
        hyp = "\n".join(l.text for l in page.lines)
        rate, n = cer(truth[name], hyp)
        tot_ref += n
        tot_err += rate * n
        rows.append(dict(page=name, chars=n, cer=round(rate, 4),
                         lines=len(page.lines), sec=round(0, 2)))
        if len(rows) % 20 == 0:
            print(f"{len(rows)}/{len(names)}  {time.time()-t0:.0f}s", flush=True)

    summary = dict(tier=args.tier, set=args.set, pages=len(rows), chars=tot_ref,
                   cer=round(tot_err / max(1, tot_ref), 4), seconds=round(time.time() - t0, 1))
    print(json.dumps(summary, ensure_ascii=False))
    if args.out:
        Path(args.out).write_text(json.dumps(dict(summary=summary, rows=rows), ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
