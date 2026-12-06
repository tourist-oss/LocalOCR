"""VLM 辅助函数的单元测试：不加载模型、不联网，只验证纯逻辑。

运行：python app/test_vlm.py
"""
import hashlib
import http.server
import math
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import vlm  # noqa: E402
from ocr_core import TIERS, VLM_TIERS, OcrEngine, Line, Page  # noqa: E402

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


def test_align_ranges():
    det = [("aaaa", [0, 0, 100, 20]), ("bbbb", [0, 30, 100, 50]),
           ("cccc", [0, 60, 100, 80])]
    check("ranges 1:1", vlm.align_ranges(["aaaa", "bbbb", "cccc"], det) == [(0, 1), (1, 2), (2, 3)])
    merged = vlm.align_ranges(["aaaabbbb", "cccc"], det)
    check("ranges merge", merged[0] == (0, 2), str(merged))
    split = vlm.align_ranges(["a", "b", "c", "d"], det)
    check("ranges split", len(split) == 4 and all(e - s == 1 for s, e in split), str(split))
    check("ranges empty", vlm.align_ranges([], det) == [] and vlm.align_ranges(["a"], []) == [])


def test_alignment_check():
    det = [("aaaa", [0, i * 10, 100, i * 10 + 8]) for i in range(10)]
    rows = [{"text": "x" * 4} for _ in range(10)]
    score, note = vlm.alignment_check(rows, det)
    check("check perfect", score == 1.0 and note == "", f"{score} {note}")
    few = [{"text": "x" * 4} for _ in range(3)]
    score2, note2 = vlm.alignment_check(few, det)
    check("check few rows", score2 < 0.4 and "3 行" in note2, f"{score2} {note2}")
    many = [{"text": "x" * 4} for _ in range(20)]
    _score3, note3 = vlm.alignment_check(many, det)
    check("check many rows", "20 行" in note3, note3)
    _score4, note4 = vlm.alignment_check([{"text": "a"}], [])
    check("check no det", "没有检测到文字行" in note4, note4)


def test_polish_lines():
    det = [("一二三四五", [0, 0, 100, 20]), ("六七八九十", [0, 30, 100, 50])]
    rows = [{"text": "一二三四五"}, {"text": "六七八九十" * 3}]
    check("polish clean line", vlm.polish_lines(rows, det) == [1], str(vlm.polish_lines(rows, det)))
    check("polish all clean", vlm.polish_lines([{"text": "一二三四五"}, {"text": "六七八九十"}], det) == [])
    check("polish no det", vlm.polish_lines(rows, []) == [])


def test_page_vlm_fields():
    page = Page(path="x.png")
    page.align_score = 0.5
    page.align_note = "行数对不上"
    page.polish_lines = [1, 3]
    data = page.to_dict()
    check("page align_score", data["align_score"] == 0.5)
    check("page align_note", data["align_note"] == "行数对不上")
    check("page polish_lines", data["polish_lines"] == [1, 3])


def test_download_specs():
    for mid, info in vlm.MODELS.items():
        if mid.startswith("__"):
            continue
        for kind, spec in info["files"].items():
            check(f"spec {mid}.{kind} bytes", spec["bytes"] > 100_000, str(spec["bytes"]))
            check(f"spec {mid}.{kind} sha", len(spec["sha256"]) == 64)
            urls = vlm.download_urls(spec)
            check(f"spec {mid}.{kind} mirrors", len(urls) == 2, str(urls))
            check(f"spec {mid}.{kind} modelscope", urls[0].startswith("https://modelscope.cn/"))
            check(f"spec {mid}.{kind} hf", urls[1].startswith("https://hf-mirror.com/"))
            check(f"spec {mid}.{kind} name", spec["file"] in urls[0])


def _wait_done(mid, timeout=10.0):
    deadline = time.time() + timeout
    st = vlm.download_status(mid)
    while time.time() < deadline and st["state"] == "running":
        time.sleep(0.05)
        st = vlm.download_status(mid)
    return st


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class _RangeHandler(http.server.BaseHTTPRequestHandler):
    """支持 Range 的极简下载源；served 记录每次请求的起始偏移。"""

    payload = b""
    served = []
    delay = 0.0

    def log_message(self, *args):
        pass

    def do_GET(self):
        total = len(self.payload)
        start = 0
        rng = self.headers.get("Range") or ""
        if rng.startswith("bytes="):
            start = int(rng.split("=", 1)[1].split("-")[0])
        _RangeHandler.served.append(start)
        body = self.payload[start:]
        self.send_response(206 if start else 200)
        if start:
            self.send_header("Content-Range", f"bytes {start}-{total - 1}/{total}")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        for i in range(0, len(body), 8192):
            self.wfile.write(body[i:i + 8192])
            self.wfile.flush()
            if self.delay:
                time.sleep(self.delay)


def _serve(payload: bytes, delay: float = 0.0):
    _RangeHandler.payload = payload
    _RangeHandler.served = []
    _RangeHandler.delay = delay
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _RangeHandler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return httpd, f"http://127.0.0.1:{httpd.server_port}/blob.bin"


def test_download_roundtrip():
    tmp = Path(tempfile.mkdtemp(prefix="vlm-dl-"))
    src = tmp / "blob.bin"
    data = b"z" * 4096
    src.write_bytes(data)
    root = tmp / "root"
    old_root, old_mirrors = vlm.ROOT_DIR, vlm._MIRRORS
    fake = {
        "label": "fake", "name": "fake 1B", "license": "test", "size_mb": 1,
        "uncertain_p": 0.5, "line_low": 0.9, "note": "",
        "model": "m/model.bin", "mmproj": "m/mmproj.bin",
        "files": {
            "model": {"repo": "a/b", "file": "model.bin", "bytes": len(data), "sha256": _sha(data)},
            "mmproj": {"repo": "a/b", "file": "mmproj.bin", "bytes": len(data), "sha256": _sha(data)},
        },
    }
    vlm.ROOT_DIR = root
    vlm._MIRRORS = (src.as_uri(),)
    vlm.MODELS["__fake"] = fake
    try:
        check("dl start", vlm.start_download("__fake")[0])
        st = _wait_done("__fake")
        check("dl done", st["state"] == "done", str(st))
        check("dl model file", (root / "m/model.bin").stat().st_size == 4096)
        check("dl mmproj file", (root / "m/mmproj.bin").stat().st_size == 4096)
        check("dl ready", vlm.is_ready("__fake"))
        check("dl idempotent", vlm.start_download("__fake")[0] is False)
        check("dl delete", vlm.delete_model("__fake")[0])
        check("dl deleted", not (root / "m/model.bin").exists())
        check("dl state idle", vlm.download_status("__fake")["state"] == "idle")
        check("dl unknown", vlm.start_download("nope")[0] is False)
        check("dl cancel idle", vlm.cancel_download("__fake")[0] is False)
    finally:
        vlm.MODELS.pop("__fake", None)
        vlm._dl.pop("__fake", None)
        vlm.ROOT_DIR = old_root
        vlm._MIRRORS = old_mirrors
        shutil.rmtree(tmp, ignore_errors=True)


def test_download_resume():
    """续传：预置半个 .part → 只从断点请求；取消保留 .part，再下能接上。"""
    tmp = Path(tempfile.mkdtemp(prefix="vlm-resume-"))
    root = tmp / "root"
    data = bytes(range(256)) * 1600  # 409600 字节
    httpd, url = _serve(data, delay=0.004)
    old_root, old_mirrors = vlm.ROOT_DIR, vlm._MIRRORS
    vlm.ROOT_DIR = root
    vlm._MIRRORS = (url,)
    spec = {"repo": "a/b", "file": "m.bin", "bytes": len(data), "sha256": _sha(data)}
    vlm.MODELS["__resume"] = {
        "label": "resume", "name": "resume", "license": "test", "size_mb": 1,
        "uncertain_p": 0.5, "line_low": 0.9, "note": "",
        "model": "m/model.bin", "mmproj": "m/mmproj.bin",
        "files": {"model": spec, "mmproj": dict(spec, file="m2.bin", sha256=_sha(data))},
    }
    try:
        part = root / "m/model.bin.part"
        part.parent.mkdir(parents=True, exist_ok=True)
        part.write_bytes(data[:200_000])
        vlm.start_download("__resume")
        st = _wait_done("__resume", timeout=30)
        check("resume done", st["state"] == "done", str(st))
        check("resume ranged", 200_000 in _RangeHandler.served, str(_RangeHandler.served))
        check("resume hash ok", hashlib.sha256((root / "m/model.bin").read_bytes()).hexdigest() == _sha(data))
        check("resume size ok", (root / "m/model.bin").stat().st_size == len(data))

        # 取消必须保留 .part（这是续传的前提）：直接把 cancel 标记置上再跑 _fetch
        part2 = root / "m/model.bin.part"
        part2.write_bytes(data[:100_000])
        vlm._dl["__resume"] = {"state": "running", "done": 0, "total": 0, "error": None, "cancel": True}
        raised = False
        try:
            vlm._fetch(url, part2, spec, "__resume", 0)
        except vlm._Cancelled:
            raised = True
        check("cancel raises", raised)
        check("cancel keeps part", part2.exists() and part2.stat().st_size == 100_000,
              str(part2.stat().st_size if part2.exists() else -1))

        # 取消后重新开始：从 100000 字节处接着下，最后校验通过
        vlm._dl.pop("__resume", None)
        (root / "m/model.bin").unlink()
        _RangeHandler.served.clear()
        vlm.start_download("__resume")
        st3 = _wait_done("__resume", timeout=30)
        check("resume after cancel done", st3["state"] == "done", str(st3))
        check("resume after cancel ranged", 100_000 in _RangeHandler.served, str(_RangeHandler.served))
    finally:
        vlm.MODELS.pop("__resume", None)
        vlm._dl.pop("__resume", None)
        vlm.ROOT_DIR = old_root
        vlm._MIRRORS = old_mirrors
        httpd.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)


def test_download_hash_mismatch():
    """内容与清单 sha256 不符：报错并删掉半成品，不留可用的假文件。"""
    tmp = Path(tempfile.mkdtemp(prefix="vlm-hash-"))
    root = tmp / "root"
    httpd, url = _serve(b"x" * 2048)
    old_root, old_mirrors = vlm.ROOT_DIR, vlm._MIRRORS
    vlm.ROOT_DIR = root
    vlm._MIRRORS = (url,)
    vlm.MODELS["__hash"] = {
        "label": "hash", "name": "hash", "license": "test", "size_mb": 1,
        "uncertain_p": 0.5, "line_low": 0.9, "note": "",
        "model": "m/model.bin", "mmproj": "m/mmproj.bin",
        "files": {
            "model": {"repo": "a/b", "file": "m.bin", "bytes": 2048, "sha256": _sha(b"y" * 2048)},
            "mmproj": {"repo": "a/b", "file": "p.bin", "bytes": 2048, "sha256": _sha(b"y" * 2048)},
        },
    }
    try:
        vlm.start_download("__hash")
        st = _wait_done("__hash", timeout=20)
        check("hash state", st["state"] == "error", str(st))
        check("hash error msg", "校验失败" in (st["error"] or ""), str(st))
        check("hash no file", not (root / "m/model.bin").exists())
        check("hash no part", not (root / "m/model.bin.part").exists())
    finally:
        vlm.MODELS.pop("__hash", None)
        vlm._dl.pop("__hash", None)
        vlm.ROOT_DIR = old_root
        vlm._MIRRORS = old_mirrors
        httpd.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)


def test_download_size_mismatch():
    tmp = Path(tempfile.mkdtemp(prefix="vlm-bad-"))
    src = tmp / "small.bin"
    src.write_bytes(b"q" * 100)
    root = tmp / "root"
    old_root, old_mirrors = vlm.ROOT_DIR, vlm._MIRRORS
    vlm.ROOT_DIR = root
    vlm._MIRRORS = (src.as_uri(),)
    vlm.MODELS["__bad"] = {
        "label": "bad", "name": "bad", "license": "test", "size_mb": 1,
        "uncertain_p": 0.5, "line_low": 0.9, "note": "",
        "model": "m/model.bin", "mmproj": "m/mmproj.bin",
        "files": {
            "model": {"repo": "a/b", "file": "model.bin", "bytes": 4096, "sha256": "0" * 64},
            "mmproj": {"repo": "a/b", "file": "mmproj.bin", "bytes": 4096, "sha256": "0" * 64},
        },
    }
    try:
        vlm.start_download("__bad")
        st = _wait_done("__bad")
        check("bad state", st["state"] == "error", str(st))
        check("bad error msg", bool(st["error"]), str(st))
        check("bad no file", not (root / "m/model.bin").exists())
        check("bad no part", not (root / "m/model.bin.part").exists())
    finally:
        vlm.MODELS.pop("__bad", None)
        vlm._dl.pop("__bad", None)
        vlm.ROOT_DIR = old_root
        vlm._MIRRORS = old_mirrors
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    tests = [
        test_tiers_registered, test_models_status, test_char_probs, test_split_lines,
        test_align_equal, test_align_merge, test_align_split, test_align_empty, test_line_dict,
        test_align_ranges, test_alignment_check, test_polish_lines, test_page_vlm_fields,
        test_download_specs, test_download_roundtrip, test_download_resume,
        test_download_hash_mismatch, test_download_size_mismatch,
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
