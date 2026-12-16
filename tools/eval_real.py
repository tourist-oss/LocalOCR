import sys, time, json
from pathlib import Path
ROOT = Path(".").resolve()
sys.path.insert(0, str(ROOT / "app"))
from ocr_core import OcrEngine
from lexicon import Lexicon
from lm import get_lm

DATA = ROOT / "_real"
engine = OcrEngine("small"); engine.load()
lex = Lexicon(ROOT)
lm = get_lm(ROOT)
rows = []
for img in sorted(DATA.glob("*.jpg")):
    t0 = time.time()
    page = engine.recognize(str(img))
    dt = time.time() - t0
    text = "\n".join(l.text for l in page.lines)
    hits = lex.detect(text)
    flag = sum(1 for h in hits if len(h["word"]) >= 2)
    chars = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    lp = lm.prob(text) if lm else 0.0
    rows.append(dict(img=img.name, sec=round(dt, 1), lines=len(page.lines),
                     chars=chars, mean=round(sum(l.score for l in page.lines)/max(1,len(page.lines)),3),
                     flag=flag, lmp=round(lp, 3)))
    print(f"{img.name} {dt:5.1f}s 行{len(page.lines):3d} 字{chars:4d} 均分{rows[-1]['mean']:.3f} 标红{flag:3d} LM{lp:6.3f}")
tot = sum(r["chars"] for r in rows)
print("---")
print(f"合计 {len(rows)} 页 {tot} 字，平均 {sum(r['sec'] for r in rows)/len(rows):.1f}s/页，标红 {sum(r['flag'] for r in rows)} 处（{sum(r['flag'] for r in rows)/tot*100:.1f}%）")
(ROOT / "_eval" / "_real_base.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
