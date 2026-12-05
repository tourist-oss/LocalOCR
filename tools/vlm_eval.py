"""P1 评测：三个 VLM 后端在 HWDB 手写页上的字错率、行结构、润色倾向与置信度校准。

用法：
  python tools\vlm_eval.py --set 2.0Test --n 10 [--models dots,glm,hunyuan] [--out _dl/eval_vlm.json]

每个模型单独起一个 llama-server（主模型 CPU + mmproj GPU 的混合配置），跑完即停。
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import math
import re
import subprocess
import sys
import time
import urllib.request
from difflib import SequenceMatcher
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent


def norm(text: str, keep_punct: bool = False) -> str:
    """只保留汉字与数字，用于字错率计算。"""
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

EXPORT = ROOT / "hwdb" / "export"
SERVER = ROOT / "runtime" / "llama-cuda" / "llama-server.exe"
PORT = 8099

PROMPT = (
    "逐字转写图中全部文字。要求：1) 保留行结构，图上一行就是输出的一行；"
    "2) 不要纠错、不要补标点、不要改字、不要合并或拆分句子、不要总结或改写；"
    "3) 看不清的字输出□；4) 只输出转写文本，不要解释、不要JSON、不要代码块。"
)

MODELS = {
    "dots": (ROOT / "models/vlm/dots/dots.ocr.Q4_K_M.gguf", ROOT / "models/vlm/dots/dots.ocr.mmproj-q8_0.gguf"),
    "glm": (ROOT / "models/vlm/glm/GLM-OCR-Q8_0.gguf", ROOT / "models/vlm/glm/mmproj-GLM-OCR-Q8_0.gguf"),
    "hunyuan": (ROOT / "models/vlm/hunyuan/HunyuanOCR-Q8_0.gguf", ROOT / "models/vlm/hunyuan/mmproj-HunyuanOCR-Q8_0.gguf"),
}

PUNCT = set("，。、；：？！“”‘’（）《》…—,")


def encode(path: Path, max_side: int) -> tuple[str, tuple[int, int]]:
    img = Image.open(path).convert("RGB")
    w, h = img.size
    scale = min(1.0, max_side / max(w, h))
    if scale < 1.0:
        img = img.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode(), img.size


def wait_health(timeout: float = 180) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=3) as r:
                if json.loads(r.read().decode()).get("status") == "ok":
                    return True
        except Exception:
            pass
        time.sleep(2)
    return False


def start_server(model: Path, mmproj: Path, log: Path) -> subprocess.Popen:
    cmd = [
        str(SERVER), "-m", str(model), "--mmproj", str(mmproj),
        "-c", "4096", "-ngl", "0", "-t", "6", "-b", "2048", "-ub", "1024",
        "--host", "127.0.0.1", "--port", str(PORT), "--jinja",
    ]
    fh = log.open("wb")
    return subprocess.Popen(cmd, stdout=fh, stderr=fh, cwd=str(ROOT))


def stop_server(proc: subprocess.Popen) -> None:
    proc.terminate()
    try:
        proc.wait(timeout=15)
    except Exception:
        proc.kill()


def ask(image_url: str, max_tokens: int = 700) -> dict:
    body = {
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": PROMPT},
            {"type": "image_url", "image_url": {"url": image_url}},
        ]}],
        "temperature": 0, "top_k": 1, "max_tokens": max_tokens,
        "logprobs": True, "top_logprobs": 3,
    }
    req = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=900) as r:
        return json.loads(r.read().decode())


def char_probs(payload: dict) -> tuple[str, list[tuple[str, float]]]:
    """返回 (完整文本, [(字符, 概率)]) —— 一个 token 的多个字共享该 token 的概率。"""
    choice = payload["choices"][0]
    text = choice.get("message", {}).get("content", "") or ""
    items = ((choice.get("logprobs") or {}).get("content") or [])
    pairs: list[tuple[str, float]] = []
    buf = ""
    for item in items:
        tok = item.get("token", "")
        p = math.exp(item.get("logprob", 0.0))
        buf += tok
        for ch in tok:
            pairs.append((ch, p))
    # 文本与 token 可能略有偏差：以文本为准，概率按顺序对齐
    if norm(buf) != norm(text):
        text = buf
    return text, pairs


def load_pages(setname: str, n: int) -> list[tuple[Path, str]]:
    pages_txt = EXPORT / f"pages_{setname}.txt"
    rec_txt = EXPORT / f"rec_{setname}.txt"
    lines_by_page: dict[str, list[str]] = {}
    for line in rec_txt.read_text(encoding="utf-8").splitlines():
        if "\t" not in line:
            continue
        rel, text = line.split("\t", 1)
        page = rel.rsplit("/", 1)[-1].rsplit("_", 1)[0]
        lines_by_page.setdefault(page, []).append(text)

    rows = [r for r in pages_txt.read_text(encoding="utf-8").splitlines() if r.strip()]
    picked, step = [], max(1, len(rows) // n)
    for i in range(0, len(rows), step):
        if len(picked) >= n:
            break
        rel = rows[i].split("\t")[0]
        img = EXPORT / rel
        page = rel.rsplit("/", 1)[-1].rsplit(".", 1)[0]
        gt_lines = lines_by_page.get(page)
        if not img.exists() or not gt_lines:
            continue
        picked.append((img, "\n".join(gt_lines)))
    return picked


def _keep(ch: str) -> bool:
    return ("\u4e00" <= ch <= "\u9fff") or ch.isdigit()


def confidence_stats(pairs: list[tuple[str, float]], gt: str) -> dict:
    """把预测字符与真值对齐，统计“p 低的地方是不是真的错”。

    只在对齐口径（汉字+数字，去掉标点空白）上比，再把下标映射回原始字符。
    """
    hyp = "".join(ch for ch, _ in pairs)
    idx_map = [i for i, ch in enumerate(hyp) if _keep(ch)]
    hyp_n = "".join(hyp[i] for i in idx_map)
    matcher = SequenceMatcher(None, norm(gt), hyp_n, autojunk=False)
    correct = [False] * len(hyp)
    for block in matcher.get_matching_blocks():
        for k in range(block.size):
            correct[idx_map[block.b + k]] = True
    samples = [(p, correct[i]) for i, (ch, p) in enumerate(pairs) if i < len(correct) and _keep(ch)]
    if not samples:
        return {}
    buckets = [[0, 0] for _ in range(5)]  # [总数, 错误数]
    for p, ok in samples:
        idx = min(4, max(0, int(p * 5)))
        buckets[idx][0] += 1
        if not ok:
            buckets[idx][1] += 1
    sweep = []
    for t in (0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9):
        flagged = [(p, ok) for p, ok in samples if p < t]
        if flagged:
            precision = sum(1 for _, ok in flagged if not ok) / len(flagged)
            recall = sum(1 for p, ok in samples if not ok and p < t) / max(1, sum(1 for _, ok in samples if not ok))
        else:
            precision = recall = 0.0
        sweep.append({"t": t, "flagged": len(flagged), "precision": round(precision, 4), "recall": round(recall, 4)})
    return {
        "buckets": [{"lo": i / 5, "n": b[0], "err": b[1], "err_rate": round(b[1] / b[0], 4) if b[0] else None} for i, b in enumerate(buckets)],
        "sweep": sweep,
        "mean_p": round(sum(p for p, _ in samples) / len(samples), 4),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", default="2.0Test")
    ap.add_argument("--n", type=int, default=10)
    ap.add_argument("--models", default="dots,glm,hunyuan")
    ap.add_argument("--max-side", type=int, default=1024)
    ap.add_argument("--max-tokens", type=int, default=700)
    ap.add_argument("--out", default="_dl/eval_vlm.json")
    args = ap.parse_args()

    pages = load_pages(args.set, args.n)
    print(f"pages={len(pages)} set={args.set} max_side={args.max_side}", flush=True)

    result: dict = {"set": args.set, "max_side": args.max_side, "prompt": PROMPT, "models": {}}
    for name in args.models.split(","):
        model, mmproj = MODELS[name]
        log = ROOT / "_dl" / f"eval-{name}.log"
        print(f"\n=== {name}: loading {model.name}", flush=True)
        proc = start_server(model, mmproj, log)
        if not wait_health(240):
            print(f"   {name} 启动失败，看 {log}", flush=True)
            stop_server(proc)
            continue
        rows = []
        for idx, (img, gt) in enumerate(pages, 1):
            url, size = encode(img, args.max_side)
            t0 = time.time()
            try:
                payload = ask(url, args.max_tokens)
            except Exception as exc:  # noqa: BLE001
                rows.append({"page": img.name, "error": str(exc)})
                print(f"   [{idx}/{len(pages)}] {img.name} ERROR {exc}", flush=True)
                continue
            dt = time.time() - t0
            text, pairs = char_probs(payload)
            hyp_lines = [ln for ln in text.splitlines() if ln.strip()]
            gt_lines = [ln for ln in gt.splitlines() if ln.strip()]
            c, nref = cer(gt, text)
            hyp_punct = sum(1 for ch in text if ch in PUNCT)
            gt_punct = sum(1 for ch in gt if ch in PUNCT)
            stats = confidence_stats(pairs, gt)
            rows.append({
                "page": img.name, "split": args.set, "size": size, "secs": round(dt, 1),
                "tokens": payload["usage"]["completion_tokens"], "chars": len(norm(text)),
                "gt_chars": nref, "cer": round(c, 4),
                "hyp_lines": len(hyp_lines), "gt_lines": len(gt_lines),
                "line_ratio": round(len(hyp_lines) / max(1, len(gt_lines)), 3),
                "len_ratio": round(len(norm(text)) / max(1, nref), 3),
                "added_punct": hyp_punct - gt_punct,
                "confidence": stats, "text": text, "gt": gt,
            })
            print(f"   [{idx}/{len(pages)}] {img.name} cer={c:.3%} {dt:.0f}s lines {len(hyp_lines)}/{len(gt_lines)}", flush=True)
        stop_server(proc)
        ok = [r for r in rows if "cer" in r]
        if ok:
            result["models"][name] = {
                "pages": rows,
                "mean_cer": round(sum(r["cer"] for r in ok) / len(ok), 4),
                "median_cer": round(sorted(r["cer"] for r in ok)[len(ok) // 2], 4),
                "mean_line_ratio": round(sum(r["line_ratio"] for r in ok) / len(ok), 3),
                "mean_len_ratio": round(sum(r["len_ratio"] for r in ok) / len(ok), 3),
                "mean_added_punct": round(sum(r["added_punct"] for r in ok) / len(ok), 1),
                "mean_secs": round(sum(r["secs"] for r in ok) / len(ok), 1),
                "mean_p": round(sum(r["confidence"].get("mean_p", 0) for r in ok) / len(ok), 4),
            }
            print(f"   -> {name}: CER {result['models'][name]['mean_cer']:.2%} "
                  f"line_ratio {result['models'][name]['mean_line_ratio']} "
                  f"len_ratio {result['models'][name]['mean_len_ratio']} "
                  f"{result['models'][name]['mean_secs']}s/页", flush=True)

    out = ROOT / args.out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\nsaved: {out}", flush=True)


if __name__ == "__main__":
    main()
