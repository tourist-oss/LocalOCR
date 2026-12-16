"""量化「词库纠错」的真实效果：标红是否命中错字、应用建议后 CER 降多少。

用法：python _eval_lexfix.py --limit 58
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "app"))

from lexicon import Lexicon  # noqa: E402
from _eval_synth import cer, norm_han  # noqa: E402

DATA = ROOT / "synthtext" / "dataset" / "handwrite"


def load_cached_text(limit: int) -> list[tuple[str, str, str]]:
    """返回 (图片名, OCR 文本, 真值)。OCR 文本优先取已有的 small 结果。"""
    cache = ROOT / "_eval" / "_synth_ocr_text.json"
    if cache.exists():
        data = json.loads(cache.read_text(encoding="utf-8"))
    else:
        data = {}
    out: list[tuple[str, str, str]] = []
    from ocr_core import OcrEngine

    need = []
    for img in sorted(DATA.glob("*.jpg"))[:limit]:
        if img.name not in data:
            need.append(img)
    if need:
        engine = OcrEngine("small")
        for img in need:
            page = engine.recognize(str(img))
            data[img.name] = "\n".join(line.text for line in page.lines)
        cache.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    for img in sorted(DATA.glob("*.jpg"))[:limit]:
        ref = img.with_suffix(".txt").read_text(encoding="utf-8")
        out.append((img.name, data[img.name], ref))
    return out


def apply_suggestions(text: str, hits: list[dict]) -> tuple[str, int]:
    """按 hit 的 span 逆序替换成 suggest[0]，返回新文本与被替换数。"""
    edits = []
    for hit in hits:
        suggestions = hit.get("suggest") or []
        if not suggestions:
            continue
        start = hit.get("span_start", hit.get("start", -1))
        end = hit.get("span_end", hit.get("end", -1))
        if start < 0 or end <= start:
            continue
        line_no = int(hit.get("line", 1)) - 1
        edits.append((line_no, start, end, suggestions[0]["word"]))
    edits.sort(key=lambda item: (-item[0], -item[1]))
    out_lines = text.split("\n")
    # hit 的行内偏移 → 全文偏移
    line_starts = []
    total = 0
    for line in out_lines:
        line_starts.append(total)
        total += len(line) + 1
    applied = 0
    for line_no, start, end, word in edits:
        if line_no < 0 or line_no >= len(out_lines):
            continue
        line = out_lines[line_no]
        if start < 0 or end > len(line) or end <= start:
            continue
        out_lines[line_no] = line[:start] + word + line[end:]
        applied += 1
    return "\n".join(out_lines), applied


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=58)
    ap.add_argument("--out", default="_eval/_lexfix.json")
    args = ap.parse_args()

    lex = Lexicon(ROOT)
    print("词表 %d 词" % len(lex.words))

    rows = []
    total_chars = 0
    before_err = 0.0
    after_err = 0.0
    total_hits = 0
    total_with_fix = 0
    total_applied = 0

    for name, text, ref in load_cached_text(args.limit):
        hits = lex.detect(text)
        fixed, applied = apply_suggestions(text, hits)
        han_ref = norm_han(ref)
        c_before = cer(han_ref, norm_han(text))
        c_after = cer(han_ref, norm_han(fixed))
        chars = len(han_ref)
        total_chars += chars
        before_err += c_before * chars
        after_err += c_after * chars
        total_hits += len(hits)
        with_fix = sum(1 for h in hits if h.get("suggest"))
        total_with_fix += with_fix
        total_applied += applied
        rows.append(
            {
                "image": name,
                "hits": len(hits),
                "with_fix": with_fix,
                "applied": applied,
                "cer_before": round(c_before, 4),
                "cer_after": round(c_after, 4),
            }
        )
        print("%-16s 命中 %3d 有建议 %2d 已替换 %2d  字错 %5.2f%% -> %5.2f%%"
              % (name, len(hits), with_fix, applied, c_before * 100, c_after * 100))

    print("-" * 64)
    print("字错率 %.2f%% -> %.2f%%（%+0.2f 点）"
          % (before_err / total_chars * 100, after_err / total_chars * 100,
             (after_err - before_err) / total_chars * 100))
    print("全量 %d 字，标红 %d 处，其中有建议 %d 处（%.1f%%），实际替换 %d 处"
          % (total_chars, total_hits, total_with_fix,
             total_with_fix / total_hits * 100 if total_hits else 0, total_applied))
    Path(args.out).write_text(
        json.dumps({"rows": rows, "cer_before": before_err / total_chars,
                    "cer_after": after_err / total_chars}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
