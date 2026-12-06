"""本地 OCR 核心封装（RapidOCR / PP-OCRv6，纯 CPU 离线运行）。

对外只暴露三样东西：
    IMAGE_EXTS          支持的图片后缀
    OcrEngine           引擎（延迟加载模型，可切换精度档位）
    Page / Line         识别结果数据结构
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import time
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Sequence

IMAGE_EXTS = (
    ".jpg", ".jpeg", ".jfif", ".png", ".bmp", ".webp",
    ".tif", ".tiff", ".gif",
)

# 置信度阈值：低于 LOW_CONF_SCORE 视为识别不可靠；低于 REVIEW_SCORE 建议人工复核
LOW_CONF_SCORE = 0.8
REVIEW_SCORE = 0.9

# 档位 -> (界面显示名, 说明)
TIERS = {
    "tiny": ("极速", "最小模型，适合清晰截图，速度最快"),
    "small": ("均衡", "默认模型，印刷体/规整手写，速度与精度平衡"),
    "medium": ("精准", "较大模型，潦草手写更稳；CPU 上小图约 3 秒/张、大图约 5 秒/张（首次多约 5 秒初始化）"),
    "hand": ("手写", "PP-OCRv5 server 模型：行框更细、连笔更容易断开认得准；CPU 上每页 5–10 秒"),
    # VLM 精修档：走 llama.cpp 本地推理，模型在 models/vlm/ 下，未下载时由前端置灰
    "hunyuan": ("混元 VLM", "精修档：HunyuanOCR 1B，手写质量与速度最好；CPU 上每页约 20 秒（首次要起服务约 5 秒）"),
    "glm": ("GLM VLM", "精修档：GLM-OCR 0.9B，行框最稳；CPU 上每页约 26 秒"),
    "dots": ("dots VLM", "精修档：dots.ocr 1.7B，整页转写通顺但最慢；CPU 上每页约 46 秒"),
}

# 这些档位不加载 RapidOCR，改走 app/vlm.py（见 recognize 里的分支）
VLM_TIERS = ("hunyuan", "glm", "dots")

# 需要显式指定模型版本/类型的档位（其余档位按名字映射 ModelType.<大写的档位>）
# 键是 RapidOCR 的配置项，值用 (OCRVersion 名, ModelType 名) 表示，加载时再取枚举
TIER_MODELS = {
    "hand": {
        "Det": ("PPOCRV5", "SERVER"),
        "Rec": ("PPOCRV5", "SERVER"),
    },
}


def to_bbox(box) -> list[float]:
    """把识别结果的行框统一成 [x1, y1, x2, y2] 包围盒。

    坐标永远是「识别输入图」的像素坐标：调用方负责保证显示层渲染的是同一张图。
    已经是 bbox 的四元组原样归一化，四点坐标取最小/最大。
    """
    if box is None:
        return []
    try:
        points = list(box)
    except TypeError:
        return []
    if not points:
        return []
    try:
        # 已经是 [x1,y1,x2,y2]（元素是数字）；否则按四点坐标处理
        if len(points) == 4 and not hasattr(points[0], "__len__"):
            x1, y1, x2, y2 = (float(value) for value in points)
        else:
            xs = [float(point[0]) for point in points]
            ys = [float(point[1]) for point in points]
            x1, y1, x2, y2 = min(xs), min(ys), max(xs), max(ys)
        return [
            round(min(x1, x2), 1),
            round(min(y1, y2), 1),
            round(max(x1, x2), 1),
            round(max(y1, y2), 1),
        ]
    except Exception:
        return []


def image_size(path: str) -> tuple[int, int]:
    """只读文件头拿图片尺寸（失败返回 (0, 0)）。"""
    try:
        from PIL import Image

        with Image.open(path) as image:
            return int(image.width), int(image.height)
    except Exception:
        return 0, 0


# --------------------------------------------------------------- 图像预处理
# 开关：EXIF 旋转 / 裁掉四周空白 / 对比度增强 / 小角度纠偏
PREP_DEFAULTS = {"rotate": True, "trim": False, "contrast": False, "deskew": False}
PREP_KEYS = tuple(PREP_DEFAULTS)


def normalize_prep(opts: dict | None) -> dict:
    """只保留已知开关；缺省视为关闭（空 dict = 全部关闭 = 不预处理）。"""
    source = opts or {}
    return {key: bool(source.get(key, False)) for key in PREP_KEYS}


def _file_stamp(path: str) -> str:
    """原图指纹：大小 + 修改时间。用于缓存键（原图一改，派生图自动失效）。"""
    try:
        stat = os.stat(path)
        return f"{stat.st_size}:{stat.st_mtime_ns}"
    except OSError:
        return "0:0"


def prep_key(path: str, opts: dict | None) -> str:
    """R5：缓存键 = 原图指纹 + 预处理开关序列化。开关一变就不会命中旧缓存。"""
    payload = json.dumps(normalize_prep(opts), sort_keys=True)
    return hashlib.sha1(f"{_file_stamp(path)}|{payload}".encode("utf-8")).hexdigest()[:16]


def _deskew(image, max_angle: float = 6.0):
    """用文字像素的最小外接矩形估角度，小角度才纠正，避免把竖排/插图转坏。

    返回 (图像, 提示)。倾斜超过上限时**不转**，但把角度告诉调用方，
    否则用户会以为开关坏了（评审 P2-12）。
    """
    try:
        import cv2
        import numpy as np

        gray = np.array(image.convert("L"))
        binary = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)[1]
        coords = np.column_stack(np.where(binary > 0))
        if len(coords) < 50:
            return image, ""
        angle = cv2.minAreaRect(coords)[-1]
        if angle < -45:
            angle = 90 + angle
        if abs(angle) > max_angle:
            return image, (
                f"检测到 {abs(angle):.1f}° 倾斜，超过自动纠偏上限（{max_angle:.0f}°），"
                "建议重拍或手动裁切"
            )
        (height, width) = gray.shape[:2]
        matrix = cv2.getRotationMatrix2D((width / 2, height / 2), angle, 1.0)
        return image.rotate(angle, resample=0, expand=False, fillcolor="white"), ""
    except Exception:
        return image, ""


def prepare_image(
    path: str,
    opts: dict | None = None,
    cache_dir: str | Path | None = None,
    notes: list | None = None,
) -> str:
    """按开关生成派生图，返回可交给识别/显示的文件路径。

    所有开关关闭时**原样返回原路径**（字节一致，不产生缓存文件）。
    派生图坐标即识别输入坐标，显示层必须渲染同一张派生图（见 server 的坐标系约定）。
    """
    options = normalize_prep(opts)
    if not any(options.values()):
        return path
    cache = Path(cache_dir) if cache_dir else Path(tempfile.gettempdir()) / "localocr_prep"
    cache.mkdir(parents=True, exist_ok=True)
    key = prep_key(path, options)
    target = cache / f"{key}.png"
    if target.exists():
        return str(target)
    try:
        from PIL import Image, ImageOps

        with Image.open(path) as source:
            image = ImageOps.exif_transpose(source) if options["rotate"] else source.copy()
            image = image.convert("RGB")
            if options["deskew"]:
                image, note = _deskew(image)
                if note and notes is not None:
                    notes.append(note)
            if options["trim"]:
                gray = image.convert("L")
                mask = gray.point(lambda value: 0 if value > 235 else 255)
                box = mask.getbbox()
                if box:
                    pad = 8
                    left, top, right, bottom = box
                    image = image.crop(
                        (
                            max(0, left - pad),
                            max(0, top - pad),
                            min(image.width, right + pad),
                            min(image.height, bottom + pad),
                        )
                    )
            if options["contrast"]:
                image = ImageOps.autocontrast(image.convert("L"), cutoff=1).convert("RGB")
            image.save(target, format="PNG", optimize=True)
        return str(target)
    except Exception:
        # 预处理失败不该让整页丢掉：退回原图，识别照常进行
        return path


def _apply_pair(text: str, pattern: str, first: str, second: str, is_regex: bool) -> tuple[str, int]:
    """成对替换：第 1、3、5… 个命中换成 first，第 2、4、6… 个换成 second。

    中文引号这种「左右不同」的符号只有成对替换才像话，单个全替会造成全左或全右。
    """
    if is_regex:
        regex = re.compile(pattern)
        pieces: list[str] = []
        cursor = 0
        count = 0
        for match in regex.finditer(text):
            pieces.append(text[cursor:match.start()])
            pieces.append(match.expand(first if count % 2 == 0 else second))
            cursor = match.end()
            count += 1
        pieces.append(text[cursor:])
        return "".join(pieces), count

    parts = text.split(pattern)
    if len(parts) < 2:
        return text, 0
    pieces = [parts[0]]
    for index, tail in enumerate(parts[1:]):
        pieces.append(first if index % 2 == 0 else second)
        pieces.append(tail)
    return "".join(pieces), len(parts) - 1


def apply_rules(text: str, rules: list | None) -> tuple[str, int]:
    """按纠错规则表替换文本。返回 (新文本, 命中次数)。非法正则跳过而不是抛错。"""
    changed = 0
    result = text
    for rule in rules or []:
        if not isinstance(rule, dict) or not rule.get("enabled", True):
            continue
        pattern = str(rule.get("pattern") or "")
        replacement = str(rule.get("replacement") or "")
        if not pattern:
            continue
        try:
            if rule.get("pair"):
                second = str(rule.get("replacement2") or "") or replacement
                new_text, count = _apply_pair(result, pattern, replacement, second, bool(rule.get("regex")))
            elif rule.get("regex"):
                new_text, count = re.subn(pattern, replacement, result)
            else:
                count = result.count(pattern)
                new_text = result.replace(pattern, replacement)
        except re.error:
            continue
        if count:
            changed += count
            result = new_text
    return result, changed


@dataclass
class Line:
    text: str
    score: float
    # [x1, y1, x2, y2]，识别输入图的像素坐标（见 to_bbox）
    box: list = field(default_factory=list)
    # VLM 档位专有：逐字符概率与「不确定字符」下标（相对 text）
    chars: list = field(default_factory=list)
    uncertain: list = field(default_factory=list)

    def to_dict(self) -> dict:
        data = {"text": self.text, "score": round(self.score, 4), "box": self.box}
        if self.chars:
            data["chars"] = self.chars
            data["uncertain"] = list(self.uncertain)
        return data


@dataclass
class Page:
    path: str
    lines: list = field(default_factory=list)
    elapsed: float = 0.0
    error: str = ""
    # 识别输入图的像素尺寸，用来判断已存的 box 是否过时
    size: tuple = (0, 0)
    # 预处理派生的缓存键；空串表示直接识别的原图
    prep: str = ""
    # 实际喂给模型的图（预处理后）；空串表示就是原图
    prepared: str = ""
    # 模型原始输出（规则应用**之前**），识别原文对照的基准
    raw: str = ""
    # 二次识别（低置信行放大重跑）实际改写了多少行
    refined: int = 0
    # 页面类型：image = 图片页（识别/可带框），text = 纯文本页（手打/导入，不参与识别）
    kind: str = "image"
    # 显示名（图片页默认文件名；文本页是标题）
    name: str = ""
    # 预处理过程中的提示（例如倾斜超限）
    prep_note: str = ""
    # VLM 专有：行框对齐的可信度（0–1，1 = 行数与检测框完全一致）
    align_score: float = 0.0
    # VLM 专有：行框不可信的原因（空串表示可信），前端据此提示「框可能错位」
    align_note: str = ""
    # VLM 专有：疑似被模型「润色」的行下标（0 起），只提示不改字
    polish_lines: list = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.error

    @property
    def text(self) -> str:
        return "\n".join(line.text for line in self.lines)

    @property
    def mean_score(self) -> float:
        if not self.lines:
            return 0.0
        return sum(line.score for line in self.lines) / len(self.lines)

    @property
    def low_conf_count(self) -> int:
        return sum(1 for line in self.lines if line.score < LOW_CONF_SCORE)

    @property
    def review_count(self) -> int:
        return sum(1 for line in self.lines if line.score < REVIEW_SCORE)

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "file": self.name or os.path.basename(self.path),
            "kind": self.kind,
            "elapsed_sec": round(self.elapsed, 3),
            "mean_score": round(self.mean_score, 4),
            "text": self.text,
            "error": self.error,
            "img_w": int(self.size[0]) if self.size else 0,
            "img_h": int(self.size[1]) if self.size else 0,
            # 坐标系说明：box 属于哪张图（预处理后为空则等于原图）
            "coord_space": "prepared" if self.prepared else "original",
            "source_image": self.path,
            "prepared_image": self.prepared,
            "raw": self.raw,
            "prep_note": self.prep_note,
            "align_score": round(self.align_score, 3),
            "align_note": self.align_note,
            "polish_lines": list(self.polish_lines),
            "lines": [line.to_dict() for line in self.lines],
        }


def list_images(paths: Iterable[str]) -> list[str]:
    """把文件/文件夹混合列表展开成图片文件列表（去重、保序）。"""
    result: list[str] = []
    seen: set[str] = set()
    for raw in paths:
        path = Path(raw)
        if path.is_dir():
            candidates = sorted(
                str(p) for p in path.rglob("*")
                if p.is_file() and p.suffix.lower() in IMAGE_EXTS
            )
        elif path.is_file() and path.suffix.lower() in IMAGE_EXTS:
            candidates = [str(path)]
        else:
            continue
        for item in candidates:
            key = os.path.normcase(os.path.abspath(item))
            if key not in seen:
                seen.add(key)
                result.append(item)
    return result


class OcrEngine:
    """RapidOCR 的薄封装。模型在第一次识别时才加载/下载。"""

    def __init__(self, tier: str = "small", log_level: str = "error") -> None:
        if tier not in TIERS:
            raise ValueError(f"未知档位: {tier}")
        self.tier = tier
        self.log_level = log_level
        self._engine = None
        self._loaded_signature = None

    # ---------------------------------------------------------------- 加载
    def _signature(self):
        return self.tier

    def load(self, progress=None) -> None:
        """显式加载模型；首次使用 medium 档会自动从 ModelScope 下载。"""
        if self.tier in VLM_TIERS:
            # VLM 档位的模型由 vlm.py 管理（llama.cpp 进程），这里不加载 RapidOCR
            return
        if self._engine is not None and self._loaded_signature == self._signature():
            return
        from rapidocr import RapidOCR
        from rapidocr.main import ModelType

        if progress:
            progress(f"正在加载 OCR 模型（{TIERS[self.tier][0]}档，首次使用某个档位会自动下载模型）…")

        params = {
            "Global.log_level": self.log_level,
            "Global.use_cls": True,
            "Global.text_score": 0.5,
        }
        custom = TIER_MODELS.get(self.tier)
        if custom:
            # 显式指定：例如 hand 档用 PP-OCRv5 的 server 版 det/rec
            from rapidocr.utils.typings import OCRVersion

            for task, (version_name, model_name) in custom.items():
                version = getattr(OCRVersion, version_name, None)
                model_type = getattr(ModelType, model_name, None)
                if version is not None:
                    params[f"{task}.ocr_version"] = version
                if model_type is not None:
                    params[f"{task}.model_type"] = model_type
        else:
            model_type = getattr(ModelType, self.tier.upper(), None)
            if model_type is not None:
                params["Det.model_type"] = model_type
                params["Rec.model_type"] = model_type
        self._engine = RapidOCR(params=params)
        self._loaded_signature = self._signature()

    def unload(self) -> None:
        self._engine = None
        self._loaded_signature = None

    # ---------------------------------------------------------------- 识别
    def recognize(
        self,
        image_path: str,
        prep_opts: dict | None = None,
        refine: bool = False,
        refine_threshold: float = REVIEW_SCORE,
        notes: list | None = None,
    ) -> Page:
        page = Page(path=image_path)
        start = time.perf_counter()
        try:
            if self.tier in VLM_TIERS:
                # 交给 VLM 后端：行框由 RapidOCR det 对齐得到，置信度来自逐 token 对数概率
                from vlm import recognize as vlm_recognize

                return vlm_recognize(image_path, self.tier, prep_opts=prep_opts, notes=notes)
            options = normalize_prep(prep_opts) if prep_opts is not None else {}
            source = image_path
            if options and any(options.values()):
                source = prepare_image(image_path, options, notes=notes)
                page.prep = prep_key(image_path, options)
                if source != image_path:
                    page.prepared = source
            if notes:
                page.prep_note = "；".join(str(item) for item in notes)
            # 坐标永远相对识别输入图：size 读的是 source，不是原图
            page.size = image_size(source)
            self.load()
            result = self._engine(source)
            txts = result.txts if result.txts is not None else ()
            scores = result.scores if result.scores is not None else ()
            boxes = result.boxes if result.boxes is not None else ()
            for text, score, box in zip(txts, scores, boxes):
                page.lines.append(
                    Line(text=str(text), score=float(score), box=to_bbox(box))
                )
            page.refined = self.refine_lines(source, page, refine_threshold) if refine else 0
            # 规则应用前的模型原始输出，供「识别原文对照」做基准
            page.raw = page.text
        except Exception:
            page.error = traceback.format_exc(limit=3)
        page.elapsed = time.perf_counter() - start
        return page

    def refine_lines(
        self, source: str, page: Page, threshold: float = REVIEW_SCORE
    ) -> int:
        """把低置信的行按原图坐标裁出来放大再认一次。

        裁的是**识别输入图本身**（就是显示层那张图），所以行列坐标不用动，
        只替换文本与分数——不会破坏"框坐标 = 显示图像素"这条约定。
        """
        import cv2

        low = [line for line in page.lines if line.score < threshold and len(line.box) == 4]
        if not low:
            return 0
        image = cv2.imread(source, cv2.IMREAD_COLOR)
        if image is None:
            return 0
        height, width = image.shape[:2]
        improved = 0
        for line in low:
            x1, y1, x2, y2 = line.box
            pad = 4
            left = max(0, int(x1) - pad)
            top = max(0, int(y1) - pad)
            right = min(width, int(x2) + pad)
            bottom = min(height, int(y2) + pad)
            if right - left < 8 or bottom - top < 6:
                continue
            crop = image[top:bottom, left:right]
            if crop.shape[0] < 48:
                factor = max(2.0, 48 / max(1, crop.shape[0]))
                crop = cv2.resize(crop, None, fx=factor, fy=factor, interpolation=cv2.INTER_CUBIC)
            try:
                result = self._engine(crop)
            except Exception:
                continue
            txts = list(result.txts) if result.txts is not None else []
            scores = list(result.scores) if result.scores is not None else []
            if not txts or not scores:
                continue
            text = "".join(str(t) for t in txts).strip()
            score = sum(float(s) for s in scores) / len(scores)
            # 只有明显更好才覆盖，避免把对的改成错的
            if text and score >= line.score + 0.05 and len(text) >= len(line.text) * 0.5:
                line.text = text
                line.score = score
                improved += 1
        return improved

    def recognize_many(self, image_paths: Sequence[str], on_page=None, should_stop=None) -> list[Page]:
        pages: list[Page] = []
        for path in image_paths:
            if should_stop and should_stop():
                break
            page = self.recognize(path)
            pages.append(page)
            if on_page:
                on_page(page)
        return pages


def write_outputs(pages: Sequence[Page], out_dir: str, edited: dict | None = None) -> list[str]:
    """把结果写成 txt/json/csv。edited 可覆盖某页文本（路径 -> 文本）。"""
    import csv
    import json

    edited = edited or {}
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    written: list[str] = []

    # 逐页 txt
    txt_dir = out / "txt"
    txt_dir.mkdir(exist_ok=True)
    for page in pages:
        stem = Path(page.name or page.path).stem or "page"
        target = txt_dir / f"{stem}.txt"
        index = 1
        while target.exists():
            target = txt_dir / f"{stem}_{index}.txt"
            index += 1
        text = edited.get(page.path, page.text)
        target.write_text(text, encoding="utf-8")
        written.append(str(target))

    # 汇总 json
    json_path = out / "result.json"
    payload = []
    for page in pages:
        item = page.to_dict()
        item["name"] = page.name
        item["kind"] = page.kind
        # 下游若拿 box 做二次加工，必须知道它属于哪张图（原图还是预处理后的派生图）
        item["coord_space"] = "prepared" if page.prepared else "original"
        item["source_image"] = page.path
        item["prepared_image"] = page.prepared
        if page.kind == "image":
            item["prepared_size"] = list(image_size(page.prepared)) if page.prepared else []
            item["source_size"] = list(image_size(page.path))
        else:
            item["prepared_size"] = []
            item["source_size"] = []
        if page.path in edited:
            item["text"] = edited[page.path]
        payload.append(item)
    json_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    written.append(str(json_path))

    # 汇总 csv（每行一条文本行，方便表格查看）
    csv_path = out / "result.csv"
    with csv_path.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(["文件", "行号", "文本", "置信度"])
        for page in pages:
            for i, line in enumerate(page.lines, 1):
                writer.writerow([os.path.basename(page.path), i, line.text, f"{line.score:.3f}"])
    written.append(str(csv_path))
    return written
