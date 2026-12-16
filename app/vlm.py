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
import hashlib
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
        "files": {
            "model": {
                "repo": "ggml-org/HunyuanOCR-GGUF",
                "file": "HunyuanOCR-Q8_0.gguf",
                "bytes": 577_949_408,
                "sha256": "cdafc794cafeae377868d7a40a70e282a737e39abe77c0d8b73614447b364a21",
            },
            "mmproj": {
                "repo": "ggml-org/HunyuanOCR-GGUF",
                "file": "mmproj-HunyuanOCR-Q8_0.gguf",
                "bytes": 732_938_240,
                "sha256": "b77913164ff73d4c0dc4d994e236ed72bacbbe5c5db1ec9b2828627b46c32804",
            },
        },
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
        "files": {
            "model": {
                "repo": "ggml-org/GLM-OCR-GGUF",
                "file": "GLM-OCR-Q8_0.gguf",
                "bytes": 950_433_408,
                "sha256": "45bc244a6446aff850521dc41f18bc8d7105ad5f0c2c8c28af04e7cc4f4d50b1",
            },
            "mmproj": {
                "repo": "ggml-org/GLM-OCR-GGUF",
                "file": "mmproj-GLM-OCR-Q8_0.gguf",
                "bytes": 484_403_648,
                "sha256": "9c4b58e33e316ed142eb5dcb41abec3844d3e6e5dc361ffb782c3fa9d175141f",
            },
        },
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
        "files": {
            "model": {
                "repo": "prithivMLmods/dots.ocr-GGUF",
                "file": "dots.ocr.Q4_K_M.gguf",
                "bytes": 1_117_318_944,
                "sha256": "ab7df815ff1b4f80cb4f0f68abcc7e1e649d31f40935a2bdb568d63cb9cd3f9d",
            },
            "mmproj": {
                "repo": "prithivMLmods/dots.ocr-GGUF",
                "file": "dots.ocr.mmproj-q8_0.gguf",
                "bytes": 1_344_068_544,
                "sha256": "ef820624ff0cb6f34adac3d421ce92418459926da376ebd8bae6782ed0689716",
            },
        },
    },
}

if set(MODELS) != set(VLM_TIERS):
    raise RuntimeError("vlm.MODELS 与 ocr_core.VLM_TIERS 不一致")

# 对齐用的 det 档位（只需要框和大概字宽，small 足够快）
DET_TIER = "small"
MAX_SIDE = 1024
MAX_TOKENS = 1600

_lock = threading.Lock()
_server: dict = {"id": None, "proc": None, "log": None, "last": 0.0, "idle_thread": None}
# 没人用超过这么久就把 llama-server 停掉，释放显存/内存（模型几 GB，不该常驻）
IDLE_SECONDS = 600
_IDLE_CHECK = 30
_det_engine = None


# ------------------------------------------------------------------ 状态
def model_paths(model_id: str) -> tuple[Path, Path]:
    info = MODELS[model_id]
    return ROOT_DIR / info["model"], ROOT_DIR / info["mmproj"]


def _file_ok(path: Path, spec: dict) -> bool:
    """文件在、大小与清单一致（容差 1%，下限 64 字节）。半截文件会被判为不可用。"""
    try:
        size = path.stat().st_size
    except OSError:
        return False
    return abs(size - spec["bytes"]) <= max(64, spec["bytes"] // 100)


def is_ready(model_id: str) -> bool:
    info = MODELS[model_id]
    return all(_file_ok(ROOT_DIR / info[kind], spec) for kind, spec in info["files"].items())


def _partial_bytes(info: dict) -> int:
    """已下载但还没完成的字节数（.part 文件之和）。"""
    total = 0
    for kind in info["files"]:
        part = part_path(ROOT_DIR / info[kind])
        try:
            if part.is_file():
                total += part.stat().st_size
        except OSError:
            pass
    return total


def models_status() -> list[dict]:
    out = []
    for mid, info in MODELS.items():
        ready = is_ready(mid)
        dl = download_status(mid)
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
            # 下载器状态（P3）
            "state": dl["state"],
            "done": dl["done"],
            "total": dl["total"] or sum(spec["bytes"] for spec in info["files"].values()),
            "error": dl["error"],
            "files": [
                {
                    "kind": kind,
                    "name": spec["file"],
                    "bytes": spec["bytes"],
                    "ready": _file_ok(ROOT_DIR / info[kind], spec),
                }
                for kind, spec in info["files"].items()
            ],
            # 磁盘上的半截文件（.part）字节数：取消/重启后据此提示「可续传」
            "partial": _partial_bytes(info),
        }
        if not ready:
            names = [row["name"] for row in item["files"] if not row["ready"]]
            item["reason"] = ("缺少 " + "、".join(names)) if names else "模型文件不完整"
        out.append(item)
    return out


# ------------------------------------------------------------------ 下载器
# 权重不进仓库，由用户在设置页按需下载；只用公开镜像，软件本身不附带任何模型。
_dl_lock = threading.Lock()
_dl: dict[str, dict] = {}
_DL_CHUNK = 1 << 20
# 首选魔搭（国内直连），失败退 hf-mirror
_MIRRORS = (
    "https://modelscope.cn/models/{repo}/resolve/master/{file}",
    "https://hf-mirror.com/{repo}/resolve/main/{file}",
)


class _Cancelled(Exception):
    """用户取消下载。"""


def download_urls(spec: dict) -> list[str]:
    """同一份文件的可选来源，按优先级排列。"""
    return [tpl.format(repo=spec["repo"], file=spec["file"]) for tpl in _MIRRORS]


def part_path(target: Path) -> Path:
    """下载中的临时文件：<name>.part，完成后原子改名。"""
    return target.parent / (target.name + ".part")


def download_status(model_id: str) -> dict:
    with _dl_lock:
        st = _dl.get(model_id)
        if st is None:
            return {"state": "idle", "done": 0, "total": 0, "error": None}
        return {"state": st["state"], "done": st["done"], "total": st["total"], "error": st["error"]}


def _set_state(model_id: str, **kw) -> None:
    with _dl_lock:
        st = _dl.setdefault(
            model_id,
            {"state": "idle", "done": 0, "total": 0, "error": None, "cancel": False},
        )
        st.update(kw)


def _cancelled(model_id: str) -> bool:
    with _dl_lock:
        st = _dl.get(model_id)
        return bool(st and st.get("cancel"))


def start_download(model_id: str) -> tuple[bool, str]:
    """开始下载该模型缺失的文件；已在运行则直接返回提示。"""
    if model_id not in MODELS:
        return False, f"未知 VLM 档位: {model_id}"
    if is_ready(model_id):
        return False, "模型已就绪，无需下载"
    with _dl_lock:
        st = _dl.get(model_id)
        if st and st["state"] == "running":
            return False, "正在下载中"
        total = sum(spec["bytes"] for spec in MODELS[model_id]["files"].values())
        _dl[model_id] = {"state": "running", "done": 0, "total": total, "error": None, "cancel": False}
    threading.Thread(target=_download_worker, args=(model_id,), daemon=True, name=f"vlm-dl-{model_id}").start()
    return True, "已开始下载"


def cancel_download(model_id: str) -> tuple[bool, str]:
    with _dl_lock:
        st = _dl.get(model_id)
        if not st or st["state"] != "running":
            return False, "当前没有下载任务"
        st["cancel"] = True
    return True, "正在停止"


def delete_model(model_id: str) -> tuple[bool, str]:
    """删除已下载的模型文件（推理服务在跑就先停）。"""
    if model_id not in MODELS:
        return False, f"未知 VLM 档位: {model_id}"
    cancel_download(model_id)
    with _lock:
        if _server.get("id") == model_id:
            _stop_locked()
    removed = 0
    for kind in MODELS[model_id]["files"]:
        target = ROOT_DIR / MODELS[model_id][kind]
        for path in (target, part_path(target)):
            try:
                if path.is_file():
                    path.unlink()
                    removed += 1
            except OSError:
                pass
    _set_state(model_id, state="idle", done=0, error=None, cancel=False)
    return True, f"已删除 {removed} 个文件"


def _fetch(url: str, part: Path, spec: dict, model_id: str, base: int) -> None:
    """下载一份权重到 .part，支持断点续传；结束时校验大小与 sha256。

    base 是「前面文件已经计入的字节数」，用来算整体进度。
    失败一律删掉 .part —— 宁可重下，也不留下可能是坏的半成品。
    """
    expected = spec["bytes"]
    have = part.stat().st_size if part.exists() else 0
    if have >= expected:
        part.unlink()
        have = 0
    digest = hashlib.sha256()
    if have:
        with part.open("rb") as fh:  # 续传前先把已有部分喂进哈希
            while True:
                block = fh.read(_DL_CHUNK)
                if not block:
                    break
                digest.update(block)
    headers = {"User-Agent": "LocalOCR/1.0"}
    if have:
        headers["Range"] = f"bytes={have}-"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=60) as resp:
        resuming = have > 0 and resp.status == 206
        if not resuming:
            # 源不支持 Range（返回 200）或本来就是新的：从头写
            have = 0
            digest = hashlib.sha256()
        written = have
        with part.open("ab" if resuming else "wb") as fh:
            while True:
                if _cancelled(model_id):
                    raise _Cancelled()
                block = resp.read(_DL_CHUNK)
                if not block:
                    break
                fh.write(block)
                digest.update(block)
                written += len(block)
                with _dl_lock:
                    st = _dl.get(model_id)
                    if st is not None:
                        st["done"] = base + written
    size = part.stat().st_size
    if size != expected:
        part.unlink(missing_ok=True)
        raise RuntimeError(f"{spec['file']} 大小不符（{size} / {expected} 字节）")
    actual = digest.hexdigest()
    if actual != spec["sha256"]:
        part.unlink(missing_ok=True)
        raise RuntimeError(f"{spec['file']} 校验失败（sha256 {actual[:12]}…）")


def _download_worker(model_id: str) -> None:
    info = MODELS[model_id]
    try:
        for kind, spec in info["files"].items():
            if _cancelled(model_id):
                raise _Cancelled()
            target = ROOT_DIR / info[kind]
            if _file_ok(target, spec):
                with _dl_lock:
                    _dl[model_id]["done"] += spec["bytes"]
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            part = part_path(target)
            base = _dl[model_id]["done"] if model_id in _dl else 0
            if part.exists() and part.stat().st_size >= spec["bytes"]:
                part.unlink(missing_ok=True)  # 半截文件比目标还大，八成是坏的
            existing = part.stat().st_size if part.exists() else 0
            if model_id in _dl:
                _dl[model_id]["done"] = base + existing
            last_error = None
            for url in download_urls(spec):
                try:
                    _fetch(url, part, spec, model_id, base)
                    part.replace(target)
                    last_error = None
                    break
                except _Cancelled:
                    # 取消时保留 .part：下次从这里接着下
                    raise
                except Exception as exc:  # 换下一个镜像重试
                    last_error = f"{type(exc).__name__}: {exc}"
                    part.unlink(missing_ok=True)
                    with _dl_lock:
                        if model_id in _dl:
                            _dl[model_id]["done"] = base
            if last_error:
                raise RuntimeError(last_error)
        _set_state(model_id, state="done", cancel=False)
    except _Cancelled:
        _set_state(model_id, state="cancelled", cancel=False)
    except Exception as exc:
        _set_state(model_id, state="error", error=f"{type(exc).__name__}: {exc}")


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
    _server.update({"id": None, "proc": None, "last": 0.0})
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
            _server["last"] = time.time()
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
        _server.update({"id": model_id, "proc": proc, "log": str(log_path), "last": time.time()})
        _start_idle_watch()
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


def _start_idle_watch() -> None:
    """惰性启动空闲看门狗：只启动一次。"""
    if _server.get("idle_thread") is not None:
        return
    thread = threading.Thread(target=_idle_watch, name="vlm-idle", daemon=True)
    _server["idle_thread"] = thread
    thread.start()


def _idle_watch() -> None:
    while True:
        time.sleep(_IDLE_CHECK)
        with _lock:
            proc = _server.get("proc")
            if proc is None or proc.poll() is not None:
                continue
            last = float(_server.get("last") or 0)
            if idle_expired(last, time.time()):
                _stop_locked()


def idle_expired(last: float, now: float, idle_seconds: float = IDLE_SECONDS) -> bool:
    """判断「距上次使用是否已超过空闲阈值」——纯函数，便于测试。"""
    return bool(last) and (now - last) >= idle_seconds


def touch() -> None:
    """每次发起推理时刷新「最近使用时间」。"""
    with _lock:
        if _server.get("id"):
            _server["last"] = time.time()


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
        data = json.loads(resp.read().decode())
    touch()
    return data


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


def _union(det: list[tuple[str, list[int]]], s: int, e: int) -> list[int]:
    group = det[s:e] or det[s:s + 1]
    return [
        min(b[0] for _, b in group), min(b[1] for _, b in group),
        max(b[2] for _, b in group), max(b[3] for _, b in group),
    ]


def align_ranges(texts: list[str], det: list[tuple[str, list[int]]]) -> list[tuple[int, int]]:
    """每个 VLM 行覆盖的 det 下标区间 [s, e)；n_v > n_d 时按字数摊派到单个框。"""
    n_v, n_d = len(texts), len(det)
    if n_v == 0 or n_d == 0:
        return []
    if n_v > n_d:
        total = max(1, sum(_nchars(t) for t in texts))
        out, acc = [], 0.0
        for text in texts:
            acc += _nchars(text)
            j = min(n_d - 1, max(0, round(acc / total * n_d) - 1))
            out.append((j, j + 1))
        return out

    counts = [max(1, _nchars(text)) for text, _box in det]
    prefix = [0]
    for c in counts:
        prefix.append(prefix[-1] + c)

    def cost(i: int, s: int, e: int) -> float:
        det_chars = max(1, prefix[e] - prefix[s])
        n = max(1, _nchars(texts[i]))
        return math.log((n + 1) / (det_chars + 1)) ** 2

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
        return [
            (round(i * step), min(n_d, max(round(i * step) + 1, round((i + 1) * step))))
            for i in range(n_v)
        ]
    ranges = []
    j = n_d
    for i in range(n_v, 0, -1):
        k = back[i][j]
        ranges.append((k, j))
        j = k
    ranges.reverse()
    return ranges


def align_boxes(texts: list[str], det: list[tuple[str, list[int]]]) -> list[list[int]]:
    """把 VLM 行映射到 det 框：DP 最小化「该行字数 / 所覆盖 det 框字数之和」偏差。

    用字数而不是框宽，是因为同一页的行宽几乎一样 —— 合并两行时联合框并不会变宽，
    宽度信号分辨不出来；而「这一行吃掉了多少字」能直接把合并/漏行区分开。
    """
    if not texts:
        return []
    if not det:
        return [[] for _ in texts]
    return [_union(det, s, e) for s, e in align_ranges(texts, det)]


# 一行字数超过所覆盖 det 框字数的这个倍数，就怀疑模型自己改写了这一行
POLISH_RATIO = 1.6


def alignment_check(rows: list[dict], det: list[tuple[str, list[int]]]) -> tuple[float, str]:
    """行框可信度：返回 (0–1 分数, 不可信原因)。原因是空串表示可信。"""
    n_v, n_d = len(rows), len(det)
    if n_d == 0:
        return 0.0, "没有检测到文字行，行框按页高等分"
    top = max(n_v, n_d)
    score = (min(n_v, n_d) / top) if top else 0.0
    ratio = n_v / n_d
    if ratio < 0.6:
        return score, f"模型只识别出 {n_v} 行（检测到 {n_d} 行），行框可能错位"
    if ratio > 1.6:
        return score, f"模型输出 {n_v} 行（检测到 {n_d} 行），行框可能错位"
    return score, ""


def polish_lines(rows: list[dict], det: list[tuple[str, list[int]]]) -> list[int]:
    """疑似被模型润色的行下标（0 起）：这一行的字数远多于原图对应框里的字数。"""
    if not rows or not det:
        return []
    out = []
    for i, (s, e) in enumerate(align_ranges([row["text"] for row in rows], det)):
        det_chars = sum(_nchars(det[j][0]) for j in range(s, e))
        if det_chars < 2:
            continue
        if _nchars(rows[i]["text"]) / det_chars > POLISH_RATIO:
            out.append(i)
    return out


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
        # 行框可信度 + 疑似润色行：只做提示，绝不改文本
        page.align_score, page.align_note = alignment_check(rows, det)
        page.polish_lines = polish_lines(rows, det)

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
