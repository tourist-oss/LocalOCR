"""原型：把 VLM 的逐行输出对齐到 RapidOCR 的检测框，检验「行数一致就能直接给出 bbox」。

用法：
  python tools\vlm_align.py uploads/a.jpg uploads/b.jpg --model glm --out _dl/align

产出：每页一张 overlay PNG（绿框=已对齐，红框=没对上）+ 控制台统计。
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from vlm_eval import MODELS, ask, char_probs, encode, start_server, stop_server, wait_health  # noqa: E402
from ocr_core import OcrEngine  # noqa: E402


def det_boxes(img: Path) -> tuple[list[tuple[str, list[int]]], tuple[int, int]]:
    eng = OcrEngine("small")
    page = eng.recognize(str(img))
    out = []
    for line in page.lines:
        box = line.box
        if box is None:
            continue
        out.append((line.text, [int(v) for v in box]))
    out.sort(key=lambda item: (item[1][1], item[1][0]))
    size = page.size or (0, 0)
    return out, (int(size[0]), int(size[1]))


def _nchars(text: str) -> int:
    return sum(1 for ch in text if not ch.isspace())


def align(vlm_lines: list[str], det: list[tuple[str, list[int]]], img_h: int) -> dict:
    """按纵向顺序把 VLM 行映射到 det 框。

    行数接近时用 DP：每个 VLM 行覆盖一段连续 det 框，代价 = |log(框宽 / (字宽×字数))|。
    这样即使模型少了一两行，也会优先把「宽度对得上」的框分给对应文本，而不是整体错位。
    """
    n_v, n_d = len(vlm_lines), len(det)
    if n_v == 0 or n_d == 0:
        return {"pairs": [], "mode": "empty", "score": 0.0}

    widths = []
    for text, b in det:
        n = _nchars(text)
        w = max(1, b[2] - b[0])
        if n >= 2:
            widths.append(w / n)
    char_w = sorted(widths)[len(widths) // 2] if widths else 40.0

    def box_of(s: int, e: int) -> list[int]:
        g = det[s:e]
        return [
            min(b[0] for _, b in g), min(b[1] for _, b in g),
            max(b[2] for _, b in g), max(b[3] for _, b in g),
        ]

    def cost(i: int, s: int, e: int) -> float:
        bx = box_of(s, e)
        w = max(1, bx[2] - bx[0])
        n = max(1, _nchars(vlm_lines[i]))
        return math.log((w + 1) / (char_w * n + 1)) ** 2

    ranges: list[tuple[int, int]] = []
    mode = ""
    if n_v <= n_d:
        INF = float("inf")
        dp = [[INF] * (n_d + 1) for _ in range(n_v + 1)]
        back = [[-1] * (n_d + 1) for _ in range(n_v + 1)]
        dp[0][0] = 0.0
        for i in range(1, n_v + 1):
            for j in range(i, n_d + 1):
                best, bk = INF, -1
                for k in range(i - 1, j):
                    prev = dp[i - 1][k]
                    if prev == INF:
                        continue
                    c = prev + cost(i - 1, k, j)
                    if c < best:
                        best, bk = c, k
                dp[i][j], back[i][j] = best, bk
        if dp[n_v][n_d] == INF:
            step = n_d / n_v
            ranges = [(round(i * step), min(n_d, max(round(i * step) + 1, round((i + 1) * step)))) for i in range(n_v)]
            mode = f"fallback merge {n_d}/{n_v}"
        else:
            j = n_d
            for i in range(n_v, 0, -1):
                k = back[i][j]
                ranges.append((k, j))
                j = k
            ranges.reverse()
            mode = "1:1" if n_v == n_d else f"merge {n_d}/{n_v}"
    else:
        # VLM 把一行拆成多行：按字数比例落到 det 框上（共用同一个框，x 再按比例切）
        total = max(1, sum(_nchars(t) for t in vlm_lines))
        acc = 0.0
        for text in vlm_lines:
            acc += _nchars(text)
            j = min(n_d - 1, max(0, round(acc / total * n_d) - 1))
            ranges.append((j, j + 1))
        mode = f"split {n_v}/{n_d}"

    pairs = []
    for i, text in enumerate(vlm_lines):
        s, e = ranges[i][0], max(ranges[i][1], ranges[i][0] + 1)
        s = min(s, n_d - 1)
        e = min(max(e, s + 1), n_d)
        bx = box_of(s, e)
        w = max(1, bx[2] - bx[0])
        n = max(1, _nchars(text))
        fit = abs(math.log((w + 1) / (char_w * n + 1)))
        pairs.append({
            "i": i, "text": text, "box": bx,
            "det_range": [s, e], "det_count": e - s,
            "fit": round(fit, 4),
        })

    score = 1.0 - sum(p["fit"] for p in pairs) / len(pairs)
    return {
        "pairs": pairs,
        "mode": mode,
        "score": round(max(0.0, score), 4),
        "char_w": round(char_w, 2),
        "max_fit": max(p["fit"] for p in pairs),
    }


def draw(img_path: Path, pairs: list[dict], out_path: Path) -> None:
    img = Image.open(img_path).convert("RGB")
    d = ImageDraw.Draw(img)
    for p in pairs:
        x0, y0, x1, y1 = p["box"]
        split = p["det_count"] > 1
        color = (255, 160, 0) if split else (0, 170, 60)
        d.rectangle([x0, y0, x1, y1], outline=color, width=3)
        d.text((x0 + 3, max(0, y0 - 12)), str(p["i"]), fill=color)
    img.save(out_path)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("images", nargs="+")
    ap.add_argument("--model", default="glm")
    ap.add_argument("--max-side", type=int, default=1024)
    ap.add_argument("--out", default="_dl/align")
    args = ap.parse_args()

    model, mmproj = MODELS[args.model]
    log = ROOT / "_dl" / f"align-{args.model}.log"
    print(f"starting {args.model} ...", flush=True)
    proc = start_server(model, mmproj, log)
    if not wait_health(240):
        print("server 启动失败", flush=True)
        stop_server(proc)
        return

    summary = []
    outdir = ROOT / args.out
    outdir.mkdir(parents=True, exist_ok=True)
    try:
        for raw in args.images:
            img = ROOT / raw
            t0 = time.time()
            det, det_size = det_boxes(img)
            url, size = encode(img, args.max_side)
            payload = ask(url, 700)
            text, _pairs = char_probs(payload)
            vlm_lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
            res = align(vlm_lines, det, det_size[1] or size[1])
            png = outdir / f"{img.stem}-align.png"
            draw(img, res["pairs"], png)
            row = {
                "image": img.name, "vlm_lines": len(vlm_lines), "det_lines": len(det),
                "mode": res["mode"], "score": res["score"], "secs": round(time.time() - t0, 1),
                "max_fit": max((p["fit"] for p in res["pairs"]), default=0),
                "char_w": res.get("char_w", 0),
                "split_lines": sum(1 for p in res["pairs"] if p["det_count"] > 1),
            }
            summary.append(row)
            print(f"{img.name}: vlm={len(vlm_lines)} det={len(det)} {res['mode']} "
                  f"score={res['score']} char_w={res.get('char_w')} {row['secs']}s -> {png.name}", flush=True)
    finally:
        stop_server(proc)

    out_json = outdir / "align.json"
    out_json.write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"saved: {out_json}", flush=True)


if __name__ == "__main__":
    main()
