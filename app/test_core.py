import json
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
from PIL import Image, ImageDraw

# 路径一律从本文件推导，整个目录搬走/改名都不用改代码
APP_DIR = Path(__file__).resolve().parent
ROOT_DIR = APP_DIR.parent
sys.path.insert(0, str(APP_DIR))
from ocr_core import Line, OcrEngine, Page, list_images, write_outputs

# 自造一张样张，不依赖仓库里是否存在 test.png（CI 里也能跑）
_TMP = Path(tempfile.mkdtemp(prefix="localocr-core-"))
SAMPLE = _TMP / "sample.png"
_img = Image.new("RGB", (900, 260), "white")
ImageDraw.Draw(_img).rectangle([20, 30, 200, 70], outline="black")
_img.save(SAMPLE)
OUT_DIR = _TMP / "out_test"

t0 = time.time()
engine = OcrEngine(tier="small")
page = engine.recognize(str(SAMPLE))
print("elapsed", round(time.time() - t0, 2), "ok", page.ok)
for line in page.lines:
    print(f"[{line.score:.3f}] {line.text}")
print("mean", page.mean_score)

files = list_images([str(SAMPLE)])
print("files", files)
written = write_outputs([page], str(OUT_DIR))
print("written", written)
print(json.dumps(page.to_dict(), ensure_ascii=False)[:300])

# --- 二次识别（低置信行裁剪重跑）的单元测试 -------------------------------
# 用假引擎模拟"放大后认得更好"，验证 refine_lines 只在明显更好时才覆盖文本，
# 并且永远不改动 box（box 必须始终是显示图上的坐标）。
fake = OcrEngine(tier="small")
fake._engine = lambda image: SimpleNamespace(txts=("校对后",), scores=(0.96,))
box = [20.0, 30.0, 200.0, 70.0]
demo = Page(
    path=str(SAMPLE),
    lines=[
        Line(text="校对前", score=0.55, box=list(box)),
        Line(text="高分行", score=0.99, box=[20.0, 80.0, 200.0, 120.0]),
    ],
    size=(900, 260),
)
changed = fake.refine_lines(str(SAMPLE), demo)
print("refine changed", changed, "text", demo.lines[0].text, "score", round(demo.lines[0].score, 3))
assert changed == 1, "should refine exactly the low-confidence line"
assert demo.lines[0].text == "校对后"
assert demo.lines[0].score > 0.9
assert demo.lines[0].box == box, "box must stay untouched"
assert demo.lines[1].text == "高分行" and demo.lines[1].score == 0.99

# 更高分不足 0.05 时不覆盖（防止把对的改错）
fake._engine = lambda image: SimpleNamespace(txts=("几乎一样",), scores=(0.57,))
demo2 = Page(path=str(SAMPLE), lines=[Line(text="原文", score=0.55, box=list(box))])
assert fake.refine_lines(str(SAMPLE), demo2) == 0
assert demo2.lines[0].text == "原文"

# 空结果 / 无低分行都不应崩
fake._engine = lambda image: SimpleNamespace(txts=None, scores=None)
assert fake.refine_lines(str(SAMPLE), demo2) == 0
assert fake.refine_lines(str(SAMPLE), Page(path="x", lines=[])) == 0
print("REFINE OK")
