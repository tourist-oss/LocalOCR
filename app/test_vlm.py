"""VLM 辅助函数的单元测试：不加载模型、不联网，只验证纯逻辑。

运行：python app/test_vlm.py
"""
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import vlm  # noqa: E402
from ocr_core import TIERS, VLM_TIERS, OcrEngine, Line  # noqa: E402

FAILS = []


def check(name, cond, detail=""):
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)


def test_tiers_registered():
    for tier in VLM_TIERS:
        check(f"tiers has {tier}", tier in TIERS)
        check(f"models has {tier}", tier in vlm.MODELS)
    engine = OcrEngine("glm")
    engine.load()  # 不应加载 RapidOCR
    check("vlm load is no-op", engine._engine is None)


def test_models_status():
    items = vlm.models_status()
    check("status count", len(items) == len(vlm.MODELS))
    for item in items:
        check(f"status keys {item['id']}",
              {"id", "label", "ready", "uncertain_p", "line_low"} <= set(item))
        if not item["ready"]:
            check(f"status reason {item['id']}", bool(item.get("reason")))


def test_char_probs():
    payload = {
        "choices": [{
            "message": {"content": "AB\nC"},
            "logprobs": {"content": [
                {"token": "AB", "logprob": math.log(0.9)},
                {"token": "\n", "logprob": math.log(0.5)},
                {"token": "C", "logprob": math.log(0.4)},
            ]},
        }]
    }
    text, pairs = vlm.char_probs(payload)
    check("char text", text == "AB\nC", text)
    check("char count", len(pairs) == 4, str(pairs))
    check("char shared prob", abs(pairs[0][1] - 0.9) < 1e-6 and abs(pairs[1][1] - 0.9) < 1e-6)
    check("char c prob", abs(pairs[3][1] - 0.4) < 1e-6)


def test_split_lines():
    chars = [("A", 0.9), ("B", 0.5), ("\n", 0.9), ("C", 0.3), ("\n", 0.9), (" ", 0.9)]
    rows = vlm._split_lines(chars, uncertain_p=0.6)
    check("split count", len(rows) == 2, str(rows))
    check("split text0", rows[0]["text"] == "AB", rows[0]["text"])
    check("split unc0", rows[0]["uncertain"] == [1], str(rows[0]["uncertain"]))
    check("split unc1", rows[1]["uncertain"] == [0], str(rows[1]["uncertain"]))
    expect = math.exp((math.log(0.9) + math.log(0.5)) / 2)
    check("split score", abs(rows[0]["score"] - expect) < 1e-9, str(rows[0]["score"]))


def test_align_equal():
    det = [("aaaa", [0, 0, 100, 20]), ("bbbb", [0, 30, 100, 50]), ("cccc", [0, 60, 100, 80])]
    boxes = vlm.align_boxes(["aaaa", "bbbb", "cccc"], det)
    check("align 1:1 count", len(boxes) == 3)
    check("align 1:1 first", boxes[0] == [0, 0, 100, 20], str(boxes[0]))
    check("align 1:1 last", boxes[2] == [0, 60, 100, 80], str(boxes[2]))


def test_align_merge():
    det = [("aaaa", [0, 0, 100, 20]), ("bbbb", [0, 30, 100, 50]),
           ("cccc", [0, 60, 100, 80]), ("dddd", [0, 90, 100, 110])]
    # 模型把前两行合并成一行：DP 应该给它 [0,0,100,50] 的联合框
    boxes = vlm.align_boxes(["aaaabbbb", "cccc", "dddd"], det)
    check("merge count", len(boxes) == 3, str(boxes))
    check("merge first box", boxes[0] == [0, 0, 100, 50], str(boxes[0]))
    check("merge last box", boxes[2] == [0, 90, 100, 110], str(boxes[2]))


def test_align_split():
    det = [("aaaa", [0, 0, 100, 20]), ("bbbb", [0, 30, 100, 50])]
    boxes = vlm.align_boxes(["aa", "aa", "bbbb"], det)
    check("split count", len(boxes) == 3, str(boxes))
    check("split uses det boxes", all(box in (det[0][1], det[1][1]) for box in boxes), str(boxes))


def test_align_empty():
    check("align no det", vlm.align_boxes(["a", "b"], []) == [[], []])
    check("align no text", vlm.align_boxes([], [("a", [0, 0, 1, 1])]) == [])


def test_line_dict():
    line = Line(text="abc", score=0.5, box=[1, 2, 3, 4])
    data = line.to_dict()
    check("line dict basic", "chars" not in data and data["box"] == [1, 2, 3, 4])
    line2 = Line(text="abc", score=0.5, box=[], chars=[{"c": "a", "p": 0.5}], uncertain=[0])
    data2 = line2.to_dict()
    check("line dict vlm", data2["chars"] and data2["uncertain"] == [0])


def main():
    tests = [
        test_tiers_registered, test_models_status, test_char_probs, test_split_lines,
        test_align_equal, test_align_merge, test_align_split, test_align_empty, test_line_dict,
    ]
    for fn in tests:
        print(fn.__name__)
        fn()
    if FAILS:
        print(f"VLM UNIT FAIL: {len(FAILS)} -> {FAILS}")
        sys.exit(1)
    print("VLM UNIT OK")


if __name__ == "__main__":
    main()
