"""误标率评测：标红的词里，有多少其实是原文里就正确的词。

严格口径：不仅要求该词在真值里出现，还要求**出现处前后的字也对得上**。
只看「子串存在」会把漏字造成的碎片（「冥王星」漏成「王星」）误判成误标，
而那些其实是真错。

用法：
  python _eval_mislabel.py --limit 58
  python _eval_mislabel.py --limit 58 --out _eval/_mislabel.json
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "app"))
sys.path.insert(0, str(ROOT))

from _eval_hwdb import load_truth, norm  # noqa: E402
from lexicon import Lexicon  # noqa: E402

EXPORT = ROOT / "hwdb" / "export"
CACHE = ROOT / "_eval" / "_hwdb_ocr_text.json"
CTX = 3  # 前后各看几个字


def load_texts(setname: str, limit: int) -> dict[str, str]:
    cache = json.loads(CACHE.read_text(encoding="utf-8")) if CACHE.exists() else {}
    key = f"{setname}:small"
    have = cache.get(key, {})
    names = sorted(p.stem for p in (EXPORT / "pages" / setname).glob("*.jpg"))[:limit]
    missing = [n for n in names if n not in have]
    if missing:
        from ocr_core import OcrEngine

        engine = OcrEngine("small")
        engine.load()
        for index, name in enumerate(missing, 1):
            page = engine.recognize(str(EXPORT / "pages" / setname / f"{name}.jpg"))
            have[name] = page.text
            if index % 10 == 0:
                print(f"  ocr {index}/{len(missing)}", flush=True)
        cache[key] = have
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        CACHE.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    return {n: have[n] for n in names}


def same_place(word: str, left: str, right: str, ref: str) -> bool:
    """word 在 ref 里出现，且前后各 CTX 字与给定的一致。"""
    idx = ref.find(word)
    while idx != -1:
        if ref[max(0, idx - CTX) : idx] == left and ref[idx + len(word) : idx + len(word) + CTX] == right:
            return True
        idx = ref.find(word, idx + 1)
    return False


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--set", default="2.0Test")
    parser.add_argument("--limit", type=int, default=58)
    parser.add_argument("--out", default="_eval/_mislabel.json")
    args = parser.parse_args()

    texts = load_texts(args.set, args.limit)
    truth = load_truth(args.set)

    lex = Lexicon(ROOT)
    lex.reload()

    # 第一遍：全书词频（server 会把出现 >=2 次的当项目词，不再标红）
    raw: dict[str, list[dict]] = {}
    counts: dict[str, int] = {}
    for name, text in texts.items():
        if not text.strip():
            continue
        found = lex.detect(text)
        raw[name] = found
        for hit in found:
            counts[hit["word"]] = counts.get(hit["word"], 0) + 1
    auto = {w for w, c in counts.items() if c >= 2}

    hits = suspect = pages = 0
    words: dict[str, int] = {}
    suspect_words: dict[str, int] = {}
    samples: list[dict] = []
    for name, found in raw.items():
        if not found:
            continue
        pages += 1
        ref = norm(truth.get(name, ""))
        lines = texts[name].split("\n")
        for hit in found:
            word = hit["word"]
            if word in auto:
                continue
            hits += 1
            words[word] = words.get(word, 0) + 1
            line = lines[hit["line"] - 1] if hit["line"] <= len(lines) else ""
            left = norm(line[max(0, hit["start"] - CTX) : hit["start"]])
            right = norm(line[hit["end"] : hit["end"] + CTX])
            if word and same_place(word, left, right, ref):
                suspect += 1
                suspect_words[word] = suspect_words.get(word, 0) + 1
                if len(samples) < 20:
                    samples.append({"word": word, "ctx": line[max(0, hit["start"] - 8) : hit["end"] + 8]})

    rate = suspect / hits if hits else 0.0
    summary = {
        "set": args.set,
        "pages": pages,
        "auto_words": len(auto),
        "hits": hits,
        "suspect": suspect,
        "suspect_rate": round(rate, 4),
        "top_suspect": sorted(suspect_words.items(), key=lambda kv: -kv[1])[:25],
        "samples": samples,
    }
    out = ROOT / args.out
    out.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k: summary[k] for k in ("pages", "hits", "suspect", "suspect_rate")},
                     ensure_ascii=False))
    print("top suspect:", summary["top_suspect"][:12])
    for item in samples[:10]:
        print("  ", item["word"], "|", item["ctx"])
    print("saved", out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
