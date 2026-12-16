"""合成手写数据集评测：算 CER、看错误集中在哪。

用法：
    python _eval_synth.py --limit 8 --tier small
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "app"))

from ocr_core import OcrEngine  # noqa: E402

DATA = ROOT / "synthtext" / "dataset" / "handwrite"


PUNCT = set("，。！？；：、“”‘’（）《》〈〉—…·,.;:!?()[]{}<>\"'~～-")

def norm(text: str) -> str:
    """去掉空白与换行，只留字，便于算字错率。"""
    return "".join(ch for ch in text if not ch.isspace())

def norm_han(text: str) -> str:
    """只留汉字与数字，去掉标点：量「认字」水平。"""
    return "".join(ch for ch in text if not ch.isspace() and ch not in PUNCT)

def punct_stats(ref: str, hyp: str) -> tuple[int, int]:
    ref_p = [ch for ch in ref if ch in PUNCT]
    hyp_p = [ch for ch in hyp if ch in PUNCT]
    return len(ref_p), len(hyp_p)


def edit_distance(a: str, b: str) -> int:
    if not a:
        return len(b)
    if not b:
        return len(a)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i] + [0] * len(b)
        for j, cb in enumerate(b, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb))
        prev = cur
    return prev[-1]


def cer(ref: str, hyp: str) -> float:
    ref = norm(ref)
    hyp = norm(hyp)
    if not ref:
        return 0.0
    return edit_distance(ref, hyp) / len(ref)


def diff_pairs(ref: str, hyp: str, limit: int = 40) -> list[tuple[str, str]]:
    """粗略对齐：按行数比例把 OCR 行拼回去，逐字符比对，输出替换对。"""
    ref = norm(ref)
    hyp = norm(hyp)
    out: list[tuple[str, str]] = []
    sm = __import__("difflib").SequenceMatcher(None, ref, hyp, autojunk=False)
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "replace" and len(out) < limit:
            out.append((ref[i1:i2], hyp[j1:j2]))
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=8)
    ap.add_argument("--tier", default="small")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    imgs = sorted(DATA.glob("*.jpg"))
    if args.limit:
        imgs = imgs[: args.limit]
    engine = OcrEngine(args.tier)

    rows = []
    total_ref = 0
    total_err = 0.0
    started = time.time()
    for img in imgs:
        ref_path = img.with_suffix(".txt")
        if not ref_path.exists():
            continue
        ref = ref_path.read_text(encoding="utf-8")
        t0 = time.time()
        page = engine.recognize(str(img))
        dt = time.time() - t0
        hyp = "\n".join(line.text for line in page.lines)
        score = cer(ref, hyp)
        han_score = cer(norm_han(ref), norm_han(hyp))
        n_ref_p, n_hyp_p = punct_stats(ref, hyp)
        pairs = diff_pairs(norm_han(ref), norm_han(hyp))
        rows.append(
            {
                "image": img.name,
                "seconds": round(dt, 2),
                "lines": len(page.lines),
                "mean": round(float(page.mean_score or 0), 3),
                "chars": len(norm(ref)),
                "cer": round(score, 4),
                "cer_han": round(han_score, 4),
                "punct": [n_ref_p, n_hyp_p],
                "pairs": pairs[:12],
            }
        )
        total_ref += len(norm_han(ref))
        total_err += han_score * len(norm_han(ref))
        print(
            "%-16s %5.1fs lines %2d mean %.3f 字错 %5.2f%% 标点 %d/%d"
            % (img.name, dt, len(page.lines), page.mean_score or 0,
               han_score * 100, n_hyp_p, n_ref_p)
        )

    overall = (total_err / total_ref) if total_ref else 0.0
    print("-" * 52)
    print("tier %s  images %d  chars %d  字错率 %.2f%%  wall %.1fs"
          % (args.tier, len(rows), total_ref, overall * 100, time.time() - started))
    if args.out:
        Path(args.out).write_text(
            json.dumps({"tier": args.tier, "cer": overall, "rows": rows}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        print("saved", args.out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
