"""本地 VLM OCR 后端（llama.cpp + GGUF）。

模型与运行时都放在仓库外（被 .gitignore 排除）：
    models/vlm/<id>/*.gguf      模型 + mmproj
    runtime/llama-cuda/         CUDA 版 llama-server（优先）
    runtime/llama/              CPU 版 llama-server

对上层只暴露三样东西：
    MODELS / models_status()    有哪些档位、是否已就绪
    recognize()                 识别一页，返回 ocr_core.Page
    stop_server()               退出时释放推理服务

设计约束（见 docs/VLM-PLAN.md）：
- 模型只输出纯文本，**行框来自 RapidOCR det + 动态规划对齐**；
- 置信度只来自 llama.cpp 返回的逐 token 对数概率，字符概率 = 该 token 概率；
- 结果只进「待核对」流程，绝不自动写入正文/草稿。
"""
from __future__ import annotations

import atexit
import base64
import io
import json
import math
import os
import subprocess
import threading
import time
import traceback
import urllib.request
from pathlib import Path

from PIL import Image

from ocr_core import (
    VLM_TIERS,
    Line,
    OcrEngine,
    Page,
    image_size,
    normalize_prep,
    prepare_image,
    prep_key,
)

ROOT_DIR = Path(__file__).resolve().parent.parent

# 推理服务端口：只监听本机回环，外部访问不到
PORT = int(os.environ.get("LOCALOCR_VLM_PORT") or 8099)

# 禁止润色：逐字转写、保留行结构、看不清输出 □、只输出文本
PROMPT = (
    "逐字转写图中全部文字。要求：1) 保留行结构，图上一行就是输出的一行；"
    "2) 不要纠错、不要补标点、不要改字、不要合并或拆分句子、不要总结或改写；"
    "3) 看不清的字输出□；4) 只输出转写文本，不要解释、不要JSON、不要代码块。"
)

# 置信度阈值按模型标定（docs/VLM-EVAL.md §5.2），换模型/换样本后要重标
MODELS = {
    "hunyuan": {
        "label": "混元 VLM",
        "name": "HunyuanOCR 1B（Q8_0）",
        "license": "腾讯 Hunyuan 许可",
        "model": "models/vlm/hunyuan/HunyuanOCR-Q8_0.gguf",
        "mmproj": "models/vlm/hunyuan/mmproj-HunyuanOCR-Q8_0.gguf",
        "size_mb": 1251,
        "uncertain_p": 0.70,
        "line_low": 0.92,
        "note": "手写质量与速度最好，推荐做默认精修档",
    },
    "glm": {
        "label": "GLM VLM",
        "name": "GLM-OCR 0.9B（Q8_0）",
        "license": "MIT",
        "model": "models/vlm/glm/GLM-OCR-Q8_0.gguf",
        "mmproj": "models/vlm/glm/mmproj-GLM-OCR-Q8_0.gguf",
        "size_mb": 1368,
        "uncertain_p": 0.70,
        "line_low": 0.90,
        "note": "行结构最稳，适合需要精确行框的页",
    },
    "dots": {
        "label": "dots VLM",
        "name": "dots.ocr 1.7B（Q4_K_M）",
        "license": "MIT",
        "model": "models/vlm/dots/dots.ocr.Q4_K_M.gguf",
        "mmproj": "models/vlm/dots/dots.ocr.mmproj-q8_0.gguf",
        "size_mb": 2348,
        "uncertain_p": 0.60,
        "line_low": 0.86,
        "note": "整页转写通顺但最慢，实验性档位",
    },
}

if set(MODELS) != set(VLM_TIERS):
    raise RuntimeError("vlm.MODELS 与 ocr_core.VLM_TIERS 不一致")

# 对齐用的 det 档位（只需要框和大概字宽，small 足够快）
DET_TIER = "small"
MAX_SIDE = 1024
MAX_TOKENS = 1600

_lock = threading.Lock()
_server: dict = {"id": None, "proc": None, "log": None}
_det_engine = None


# ------------------------------------------------------------------ 状态
def model_paths(model_id: str) -> tuple[Path, Path]:
    info = MODELS[model_id]
    return ROOT_DIR / info["model"], ROOT_DIR / info["mmproj"]


def is_ready(model_id: str) -> bool:
    """模型与 mmproj 都在、且不是半截文件（> 1 MB 且是 2 的倍数大小的坏文件由用户自查）。"""
    model, mmproj = model_paths(model_id)
    return model.is_file() and model.stat().st_size > 1_000_000 and mmproj.is_file() and mmproj.stat().st_size > 1_000_000


def models_status() -> list[dict]:
    out = []
    for mid, info in MODELS.items():
        ready = is_ready(mid)
        item = {
            "id": mid,
            "label": info["label"],
            "name": info["name"],
            "license": info["license"],
            "size_mb": info["size_mb"],
            "uncertain_p": info["uncertain_p"],
            "line_low": info["line_low"],
            "note": info["note"],
            "ready": ready,
            "running": _server["id"] == mid and _server["proc"] is not None and _server["proc"].poll() is None,
        }
        if not ready:
            model, mmproj = model_paths(mid)
            missing = [p.name for p in (model, mmproj) if not p.is_file()]
            item["reason"] = ("缺少 " + "、".join(missing)) if missing else "模型文件不完整"
        out.append(item)
    return out


def server_binary() -> Path | None:
    for rel in ("runtime/llama-cuda/llama-server.exe", "runtime/llama/llama-server.exe"):
        path = ROOT_DIR / rel
        if path.is_file():
            return path
    return None


# ------------------------------------------------------------------ 服务生命周期
def _health(timeout: float = 2.0) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=timeout) as resp:
            return json.loads(resp.read().decode()).get("status") == "ok"
    except Exception:
        return False


def _wait_health(deadline: float) -> bool:
    while time.time() < deadline:
        if _health():
            return True
        time.sleep(1.5)
    return False


def _stop_locked() -> None:
    proc = _server.get("proc")
    _server.update({"id": None, "proc": None})
    if proc is not None and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=12)
        except Exception:
            proc.kill()


def ensure_server(model_id: str) -> None:
    """确保该模型的推理服务在跑；切模型会重启进程（3–6 秒）。"""
    if model_id not in MODELS:
        raise ValueError(f"未知 VLM 档位: {model_id}")
    if not is_ready(model_id):
        raise RuntimeError(f"{MODELS[model_id]['label']} 模型文件不完整，请先下载")
    with _lock:
        proc = _server.get("proc")
        if _server["id"] == model_id and proc is not None and proc.poll() is None and _health():
            return
        _stop_locked()

        binary = server_binary()
        if binary is None:
            raise RuntimeError("找不到 llama-server，请先解压 runtime/llama-cuda 或 runtime/llama")
        model, mmproj = model_paths(model_id)
        log_dir = ROOT_DIR / "logs"
        log_dir.mkdir(exist_ok=True)
        log_path = log_dir / f"vlm-{model_id}.log"
        threads = max(2, min(6, (os.cpu_count() or 4) - 1))
        cmd = [
            str(binary),
            "-m", str(model),
            "--mmproj", str(mmproj),
            "-c", "4096",
            "-ngl", "0",          # 主模型留 CPU，视觉编码器走 GPU（实测最快）
            "-t", str(threads),
            "-b", "2048", "-ub", "1024",
            "--host", "127.0.0.1",
            "--port", str(PORT),
            "--jinja",
        ]
        handle = open(log_path, "wb")
        proc = subprocess.Popen(
            cmd,
            stdout=handle,
            stderr=handle,
            cwd=str(ROOT_DIR),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        _server.update({"id": model_id, "proc": proc, "log": str(log_path)})
        if not _wait_health(time.time() + 300):
            tail = ""
            try:
                tail = log_path.read_text(encoding="utf-8", errors="replace")[-800:]
            except Exception:
                pass
            _stop_locked()
            raise RuntimeError(f"VLM 推理服务启动失败（{model_id}）：{tail.strip()[:300]}")


def stop_server() -> None:
    with _lock:
        _stop_locked()


atexit.register(stop_server)


# ------------------------------------------------------------------ 推理
def encode(path: Path, max_side: int = MAX_SIDE) -> str:
    img = Image.open(path).convert("RGB")
    w, h = img.size
    scale = min(1.0, max_side / max(w, h))
    if scale < 1.0:
        img = img.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def ask(image_url: str, max_tokens: int = MAX_TOKENS) -> dict:
    body = {
        "messages": [{
            "role": "user",
            "content": [
                {"type": "text", "text": PROMPT},
                {"type": "image_url", "image_url": {"url": image_url}},
            ],
        }],
        "temperature": 0,
        "top_k": 1,
        "max_tokens": max_tokens,
        "logprobs": True,
        "top_logprobs": 3,
    }
    req = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=1800) as resp:
        return json.loads(resp.read().decode())


def char_probs(payload: dict) -> tuple[str, list[tuple[str, float]]]:
    """整段文本 + 逐字符概率；一个 token 含多个字时共享该 token 的概率。"""
    choice = (payload.get("choices") or [{}])[0]
    text = choice.get("message", {}).get("content", "") or ""
    items = ((choice.get("logprobs") or {}).get("content") or [])
    pairs: list[tuple[str, float]] = []
    buf = ""
    for item in items:
        tok = item.get("token", "")
        prob = math.exp(float(item.get("logprob", 0.0)))
        buf += tok
        for ch in tok:
            pairs.append((ch, prob))
    # token 拼接与 message.content 偶有差异，以 token 流为准（概率与字符才对得上）
    if buf.strip():
        text = buf
    return text, pairs


def _split_lines(chars: list[tuple[str, float]], uncertain_p: float) -> list[dict]:
    """按换行切成行，每行带字符概率、行分（几何平均）与不确定字符下标。"""
    rows: list[list[tuple[str, float]]] = [[]]
    for ch, prob in chars:
        if ch == "\n":
            rows.append([])
        else:
            rows[-1].append((ch, prob))

    out = []
    for row in rows:
        text = "".join(ch for ch, _ in row).strip()
        if not text:
            continue
        # 去掉首尾空白后要同步裁剪概率列表
        start = 0
        while start < len(row) and row[start][0].isspace():
            start += 1
        end = len(row)
        while end > start and row[end - 1][0].isspace():
            end -= 1
        row = row[start:end]
        logs = [math.log(max(p, 1e-9)) for ch, p in row if not ch.isspace()]
        score = math.exp(sum(logs) / len(logs)) if logs else 0.0
        out.append({
            "text": text,
            "chars": [{"c": ch, "p": round(p, 4)} for ch, p in row],
            "uncertain": [i for i, (ch, p) in enumerate(row) if not ch.isspace() and p < uncertain_p],
            "score": score,
        })
    return out


def _nchars(text: str) -> int:
    return sum(1 for ch in text if not ch.isspace())


def align_boxes(texts: list[str], det: list[tuple[str, list[int]]]) -> list[list[int]]:
    """把 VLM 行映射到 det 框：DP 最小化「该行字数 / 所覆盖 det 框字数之和」偏差。

    用字数而不是框宽，是因为同一页的行宽几乎一样 —— 合并两行时联合框并不会变宽，
    宽度信号分辨不出来；而「这一行吃掉了多少字」能直接把合并/漏行区分开。
    """
    n_v, n_d = len(texts), len(det)
    if n_v == 0:
        return []
    if n_d == 0:
        return [[] for _ in texts]

    counts = [max(1, _nchars(text)) for text, _box in det]
    prefix = [0]
    for c in counts:
        prefix.append(prefix[-1] + c)

    def union(s: int, e: int) -> list[int]:
        group = det[s:e]
        return [
            min(b[0] for _, b in group), min(b[1] for _, b in group),
            max(b[2] for _, b in group), max(b[3] for _, b in group),
        ]

    def cost(i: int, s: int, e: int) -> float:
        det_chars = max(1, prefix[e] - prefix[s])
        n = max(1, _nchars(texts[i]))
        return math.log((n + 1) / (det_chars + 1)) ** 2

    if n_v <= n_d:
        INF = float("inf")
        dp = [[INF] * (n_d + 1) for _ in range(n_v + 1)]
        back = [[-1] * (n_d + 1) for _ in range(n_v + 1)]
        dp[0][0] = 0.0
        for i in range(1, n_v + 1):
            for j in range(i, n_d + 1):
                best, best_k = INF, -1
                for k in range(i - 1, j):
                    prev = dp[i - 1][k]
                    if prev == INF:
                        continue
                    value = prev + cost(i - 1, k, j)
                    if value < best:
                        best, best_k = value, k
                dp[i][j], back[i][j] = best, best_k
        if dp[n_v][n_d] == INF:  # 兜底：等分
            step = n_d / n_v
            ranges = [
                (round(i * step), min(n_d, max(round(i * step) + 1, round((i + 1) * step))))
                for i in range(n_v)
            ]
        else:
            ranges = []
            j = n_d
            for i in range(n_v, 0, -1):
                k = back[i][j]
                ranges.append((k, j))
                j = k
            ranges.reverse()
        return [union(s, max(e, s + 1)) for s, e in ranges]

    # VLM 比 det 细：按字数比例落到对应框上（共用同一个框）
    total = max(1, sum(_nchars(t) for t in texts))
    boxes, acc = [], 0.0
    for text in texts:
        acc += _nchars(text)
        j = min(n_d - 1, max(0, round(acc / total * n_d) - 1))
        boxes.append(det[j][1])
    return boxes


def _fallback_boxes(n: int, size: tuple[int, int]) -> list[list[int]]:
    width, height = int(size[0] or 0), int(size[1] or 0)
    if n <= 0 or height <= 0:
        return [[] for _ in range(max(n, 0))]
    band = height / n
    return [[0, int(i * band), width, int((i + 1) * band)] for i in range(n)]


def _detect(source: str) -> list[tuple[str, list[int]]]:
    """RapidOCR det+rec，只用来取行框和标定字宽。"""
    global _det_engine
    if _det_engine is None:
        _det_engine = OcrEngine(DET_TIER)
    page = _det_engine.recognize(source)
    rows = [
        (line.text, [int(v) for v in line.box])
        for line in page.lines
        if line.box
    ]
    rows.sort(key=lambda item: (item[1][1], item[1][0]))
    return rows


def recognize(
    image_path: str,
    model_id: str,
    prep_opts: dict | None = None,
    notes: list | None = None,
) -> Page:
    """识别一页。失败时不抛异常，把堆栈写进 page.error（与 RapidOCR 档位行为一致）。"""
    page = Page(path=image_path)
    start = time.perf_counter()
    try:
        options = normalize_prep(prep_opts) if prep_opts is not None else {}
        source = image_path
        if options and any(options.values()):
            source = prepare_image(image_path, options, notes=notes)
            page.prep = prep_key(image_path, options)
            if source != image_path:
                page.prepared = source
        if notes:
            page.prep_note = "；".join(str(item) for item in notes)

        page.size = image_size(source)
        det = _detect(source)

        ensure_server(model_id)
        payload = ask(encode(Path(source)))
        _text, chars = char_probs(payload)
        rows = _split_lines(chars, MODELS[model_id]["uncertain_p"])
        boxes = align_boxes([row["text"] for row in rows], det)
        if not det or len(boxes) != len(rows):
            boxes = _fallback_boxes(len(rows), page.size)

        for row, box in zip(rows, boxes):
            page.lines.append(Line(
                text=row["text"],
                score=float(row["score"]),
                box=box,
                chars=row["chars"],
                uncertain=row["uncertain"],
            ))
        page.raw = page.text
    except Exception:
        page.error = traceback.format_exc(limit=3)
    page.elapsed = time.perf_counter() - start
    return page
