"""本地 OCR 的 Web 服务：静态页面 + JSON API + 后台识别 worker。

单独运行（无窗口，调试用）:
    python server.py --port 8765 --no-window

由 launcher.py 调用 start_server() 后交给 pywebview 打开。

坐标系约定（不要破坏）:
    每一行的 box 永远是「识别输入图」的像素坐标，形如 [x1, y1, x2, y2]。
    前端画框时必须渲染同一张图，用同一份缩放/偏移把 box 映射到屏幕；
    不允许再引入第二套比例换算，否则框会静默飘移。
    每页同时记录识别图的 img_w / img_h，打开项目时比对，不一致就标记
    boxes_stale（框坐标可能过时，建议重新识别），绝不静默使用旧框。
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import shutil
import threading
import time
import traceback
import urllib.parse
import zipfile
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import model_v5
from canon import Canon
from targets import Targets
from format import RULES as FORMAT_RULES
from format import apply as format_apply
from format import scan as format_scan
from lexicon import (
    AUTO_WORD_MIN_COUNT,
    COMPLETE_MAX_ITEMS,
    COMPLETE_SCAN,
    COMPLETE_TAIL_MAX,
    MAX_WORD_LEN,
    Lexicon,
)
from ocr_core import (
    IMAGE_EXTS,
    LOW_CONF_SCORE,
    PREP_DEFAULTS,
    PREP_KEYS,
    REVIEW_SCORE,
    TIERS,
    Line,
    OcrEngine,
    Page,
    apply_rules,
    image_size,
    list_images,
    prepare_image,
    prep_key,
    write_outputs,
)

APP_DIR = Path(__file__).resolve().parent
WEB_DIR = APP_DIR / "web"
ROOT_DIR = APP_DIR.parent
SETTINGS_PATH = ROOT_DIR / "settings.json"
# 测试可以用环境变量把数据目录指到临时位置，避免跑测试时写真实项目
PROJECTS_DIR = Path(os.environ.get("LOCALOCR_PROJECTS") or (ROOT_DIR / "projects"))
# 上传的图片放项目根目录下（不放 %TEMP%：临时目录会被系统清理，
# 项目里记的绝对路径一旦失效就只能重新指定图片）
UPLOAD_DIR = ROOT_DIR / "uploads"
LEGACY_UPLOAD_DIR = Path(os.environ.get("TEMP", str(ROOT_DIR))) / "localocr_uploads"


def migrate_uploads() -> int:
    """把旧版留在 %TEMP% 的上传图片搬到项目根目录，返回搬了多少个。

    只搬不删：旧目录里没被任何项目引用的文件也一并搬过去，避免半途丢图。
    """
    if not LEGACY_UPLOAD_DIR.is_dir():
        return 0
    moved = 0
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    for src in LEGACY_UPLOAD_DIR.iterdir():
        if not src.is_file():
            continue
        dst = UPLOAD_DIR / src.name
        if dst.exists():
            continue
        try:
            shutil.move(str(src), str(dst))
            moved += 1
        except OSError:
            continue
    try:
        if not any(LEGACY_UPLOAD_DIR.iterdir()):
            LEGACY_UPLOAD_DIR.rmdir()
    except OSError:
        pass
    return moved


def _remap_project_paths(old_dir: Path, new_dir: Path) -> int:
    """项目里记的还是旧临时目录的绝对路径时，改成新目录下同名文件。"""
    if not PROJECTS_DIR.is_dir():
        return 0
    old_text = str(old_dir).lower()
    changed = 0
    for proj in PROJECTS_DIR.glob("*/project.json"):
        try:
            data = json.loads(proj.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        pages = data.get("pages")
        if isinstance(pages, dict):
            entries = list(pages.values())
        elif isinstance(pages, list):
            entries = pages
        else:
            continue
        dirty = False
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            path = str(entry.get("path") or "")
            if not path:
                continue
            if path.lower().startswith(old_text):
                candidate = new_dir / Path(path).name
                if candidate.exists():
                    entry["path"] = str(candidate)
                    dirty = True
        if dirty:
            try:
                write_project(proj.parent.name, data)
                changed += 1
            except OSError:
                continue
    return changed

MAX_UPLOAD = 50 * 1024 * 1024
MAX_STATE_PAGES = 2000

SCHEMA_VERSION = 2
# 项目 schema 2：pages[i] 增加 boxes（识别输入图坐标）与 img_w / img_h。
# 读 v1 项目时 boxes 为空 → 前端联动自动降级为「只高亮文本」。
PROJECT_SCHEMA = 5

# 拼接时页与页之间插入什么
MERGE_SEPS = {
    "blank": "\n\n",      # 空一行（默认，适合章节连排）
    "newline": "\n",      # 只换行
    "rule": "\n\n---\n\n",  # 分隔线
    "none": "",           # 直接接上（续行/断句场景）
}

# ---------------------------------------------------------------- 可调常量
# 默认端口与扫描范围（launcher 也用这两个值，不要在别处写死）
DEFAULT_PORT = 8765
PORT_SPAN = 20
# 新建项目时的默认名字（strftime 模板）
DEFAULT_PROJECT_NAME = "小说项目-%Y%m%d-%H%M"

DEFAULT_SETTINGS = {
    "schema": SCHEMA_VERSION,
    "tier": "small",
    "font_size": 15,
    "font_family": "mono",
    "show_image": True,
    "link_boxes": True,
    "sidebar_width": 300,
    "image_width": 32,
    "theme": "light",
    "export_dir": str(ROOT_DIR / "exports"),
    "window": {"width": 1360, "height": 880},
    # 预处理：派生图与识别输入是同一张，框坐标以它为准
    "preprocess": dict(PREP_DEFAULTS),
    # 纠错规则：识别完成时按顺序应用
    "rules": [],
    # 低置信行二次识别（按行裁剪放大重跑，更准、稍慢）
    "refine": True,
    # 是否显示「识别原文」对照列
    "show_original": False,
    # 词库检查：内置词典 + 用户/项目词库，分词出来的未收录词在正文里标出来
    "lexicon": {"enabled": True},
    # 输入补全：打出几个字就弹候选词（像 IDE 的自动提示）
    "complete": {"enabled": True},
    # 人工复核靶点：数字日期、生僻字、风格化写法（只标不改）
    "targets": {"enabled": True},
    # 首次启动是否已经给过"命令面板"提示
    "onboarded": False,
    # 最近打开的项目 slug（最近的在前）
    "recent_projects": [],
}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".png": "image/png",
    ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
    ".map": "application/json",
}

IMAGE_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".jfif": "image/jpeg",
    ".bmp": "image/bmp",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
}


TEXT_PREFIX = "@text/"
BLANK_PREFIX = "@blank/"


def page_id(path: str) -> str:
    """页 id：图片页按绝对路径哈希；文本页/占位页按虚拟键哈希。"""
    if path.startswith((TEXT_PREFIX, BLANK_PREFIX)):
        return ("t" if path.startswith(TEXT_PREFIX) else "b") + hashlib.sha1(
            path.encode("utf-8")
        ).hexdigest()[:11]
    key = os.path.normcase(os.path.abspath(path))
    return hashlib.sha1(key.encode("utf-8")).hexdigest()[:12]


# ---------------------------------------------------------------- 项目
def _default_name(path: str) -> str:
    if path.startswith(TEXT_PREFIX):
        return "未命名章节"
    if path.startswith(BLANK_PREFIX):
        return "待补图表"
    return os.path.basename(path)


# 大纲资产按扩展名归类：脑图 / 随手记 / 其他资料
ASSET_ROLES = {".xmind": "map", ".mm": "map", ".mindnode": "map", ".txt": "note", ".md": "note", ".markdown": "note"}


def _asset_role(name: str) -> str:
    return ASSET_ROLES.get(Path(name).suffix.lower(), "other")


def prepare_storage() -> None:
    """启动时整理存储：搬旧上传目录 + 修项目里的旧绝对路径。幂等。"""
    moved = migrate_uploads()
    if LEGACY_UPLOAD_DIR.is_dir() or moved:
        _remap_project_paths(LEGACY_UPLOAD_DIR, UPLOAD_DIR)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    PROJECTS_DIR.mkdir(parents=True, exist_ok=True)


def now_iso() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


def slugify(name: str) -> str:
    text = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", name or "").strip()
    text = re.sub(r"\s+", "-", text)[:60].strip("-.")
    if not text:
        text = time.strftime("project-%Y%m%d-%H%M%S")
    base = text
    index = 2
    while (PROJECTS_DIR / text).exists():
        text = f"{base}-{index}"
        index += 1
    return text


def read_project(slug: str) -> dict | None:
    path = PROJECTS_DIR / slug / "project.json"
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    data.setdefault("schema", PROJECT_SCHEMA)
    data.setdefault("pages", [])
    if not data.get("order"):
        data["order"] = [p.get("id") for p in data["pages"] if p.get("id")]
    data.setdefault("merge", {"sep": "blank", "marks": False})
    # schema 4：大纲资产的类型与章节绑定
    data.setdefault("asset_meta", {})
    # schema 3：卷/章分组 + 页类型（image/text/blank）
    data.setdefault("volumes", [])
    data.setdefault("chapters", [])
    # 补齐 schema 2 的字段，v1 项目读出来也保持结构一致（boxes 为空 → 联动降级）
    for page in data["pages"]:
        if not isinstance(page, dict):
            continue
        if not isinstance(page.get("boxes"), list):
            page["boxes"] = []
        page.setdefault("img_w", 0)
        page.setdefault("img_h", 0)
        page.setdefault("kind", "image")
        page.setdefault("vol", "")
        page.setdefault("chap", "")
        # 草稿是「哪几页 OCR 整理来的」，只做溯源，不影响编辑
        if not isinstance(page.get("sources"), list):
            page["sources"] = []
    # 老项目曾自动塞进「全书 / 正文」这层空骨架，正文页归它；现在项目树只关心草稿，
    # 这层没有草稿就整层丢掉，把那些页的 vol/chap 清空（页本身还在，只是不再挂在某卷某章）
    legacy = next((v for v in data["volumes"] if v.get("id") == "v1" and v.get("title") == "全书"), None)
    if legacy is not None:
        legacy_chaps = {c.get("id") for c in data["chapters"] if c.get("vol") == "v1"}
        has_draft = any(
            isinstance(page, dict) and page.get("kind") == "text" and page.get("chap") in legacy_chaps
            for page in data["pages"]
        )
        if not has_draft:
            data["volumes"] = [v for v in data["volumes"] if v.get("id") != "v1"]
            data["chapters"] = [c for c in data["chapters"] if c.get("vol") != "v1"]
            for page in data["pages"]:
                if isinstance(page, dict) and page.get("vol") == "v1":
                    page["vol"] = ""
                    page["chap"] = ""
    data["slug"] = slug
    return data


def write_project(slug: str, data: dict) -> None:
    folder = PROJECTS_DIR / slug
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "texts").mkdir(exist_ok=True)
    payload = {k: v for k, v in data.items() if k != "slug"}
    payload["schema"] = PROJECT_SCHEMA
    target = folder / "project.json"
    tmp = target.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(target)


def list_projects() -> list[dict]:
    PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
    items = []
    for entry in PROJECTS_DIR.iterdir():
        if not entry.is_dir():
            continue
        data = read_project(entry.name)
        if not data:
            continue
        pages = data.get("pages") or []
        # 项目列表里的字数也按「稿子」算：读 texts/<draftId>.txt，读不到就跳过
        chars = 0
        for draft in data.get("drafts") or []:
            text_path = entry / "texts" / f"{draft.get('id')}.txt"
            try:
                chars += len(text_path.read_text(encoding="utf-8"))
            except OSError:
                continue
        try:
            mtime = (entry / "project.json").stat().st_mtime
        except OSError:
            mtime = 0.0
        items.append(
            {
                "slug": entry.name,
                "name": data.get("name") or entry.name,
                "updated": data.get("updated") or "",
                "created": data.get("created") or "",
                "pages": len(pages),
                "done": sum(1 for page in pages if page.get("status") == "done"),
                "chars": chars,
                "merge": data.get("merge") or {},
                "mtime": mtime,
            }
        )
    items.sort(key=lambda item: item["mtime"], reverse=True)
    return items


def _safe_asset_stem(title: str) -> str:
    """资料文件名：去掉 Windows 不允许的字符，空名给个默认。"""
    text = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "", str(title or "")).strip(" .")
    return text[:60] or "未命名资料"


def _write_minimal_xmind(target: Path, title: str) -> None:
    """写一个最小可用的 .xmind（XMind Zen 的 zip + content.json 结构）。"""
    sheet_id = uuid.uuid4().hex[:16]
    topic_id = uuid.uuid4().hex[:16]
    content = {
        "id": sheet_id,
        "class": "sheet",
        "title": title,
        "rootTopic": {
            "id": topic_id,
            "class": "topic",
            "title": title,
            "children": {"attached": []},
        },
        "topicPositioning": "fixed",
        "theme": {"id": "theme-default", "importedId": "theme-default"},
    }
    metadata = {"creator": {"name": "LocalOCR", "version": "1.0"}, "activeSheetId": sheet_id}
    manifest = {
        "file-entries": {
            "content.json": {},
            "metadata.json": {},
            "manifest.json": {},
        }
    }
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("content.json", json.dumps(content, ensure_ascii=False))
        zf.writestr("metadata.json", json.dumps(metadata, ensure_ascii=False))
        zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))


def _clean_rules(rules) -> list[dict]:
    """纠错规则表：只留固定字段，非法正则直接丢（界面已即时校验，这里兜底）。"""
    clean: list[dict] = []
    for item in (rules or [])[:50]:
        if not isinstance(item, dict):
            continue
        pattern = str(item.get("pattern") or "")[:200]
        replacement = str(item.get("replacement") or "")[:200]
        if not pattern:
            continue
        is_regex = bool(item.get("regex"))
        if is_regex:
            try:
                re.compile(pattern)
            except re.error:
                continue
        pair = bool(item.get("pair"))
        clean.append(
            {
                "pattern": pattern,
                "replacement": replacement,
                # 成对替换用：第 2、4、6… 个命中换成这个（中文引号“”）
                "replacement2": str(item.get("replacement2") or "")[:200] if pair else "",
                "pair": pair,
                "regex": is_regex,
                "enabled": bool(item.get("enabled", True)),
                # 给人看的名字（推荐规则带，手工添加的为空）
                "name": str(item.get("name") or "")[:60],
            }
        )
    return clean


# 推荐规则：一键加进设置里的纠错规则表。默认关闭的先让用户自己决定（会误伤的）
RULE_PRESETS: list[dict] = [
    {
        "id": "quote-pair",
        "name": "中文双引号（成对）",
        "pattern": '"',
        "replacement": "“",
        "replacement2": "”",
        "pair": True,
        "regex": False,
        "enabled": True,
        "note": "第 1、3、5… 个换成左引号，第 2、4、6… 个换成右引号。",
    },
    {
        "id": "quote-pair-single",
        "name": "中文单引号（成对）",
        "pattern": "'",
        "replacement": "‘",
        "replacement2": "’",
        "pair": True,
        "regex": False,
        "enabled": False,
        "note": "英文撇号（don't 之类）也会被换掉，正文里英文不多再开。",
    },
    {
        "id": "dash",
        "name": "破折号统一为 ——",
        "pattern": "[-—]{2,}",
        "replacement": "——",
        "pair": False,
        "regex": True,
        "enabled": True,
        "note": "把 --、---、——、———— 都收成一个 ——。",
    },
    {
        "id": "ji-yi-words",
        "name": "己经 → 已经",
        "pattern": "己经",
        "replacement": "已经",
        "pair": False,
        "regex": False,
        "enabled": False,
        "note": "手写「已」常被识成「己」，单个字全替会误伤，这里只做高频词。",
    },
    {
        "id": "ji-yi-self",
        "name": "自已 → 自己",
        "pattern": "自已",
        "replacement": "自己",
        "pair": False,
        "regex": False,
        "enabled": False,
        "note": "",
    },
    {
        "id": "wei-mo",
        "name": "末来 → 未来",
        "pattern": "末来",
        "replacement": "未来",
        "pair": False,
        "regex": False,
        "enabled": False,
        "note": "「未」的上面一横容易写成「末」，按词纠正更安全。",
    },
    {
        "id": "wei-mo2",
        "name": "末必 → 未必",
        "pattern": "末必",
        "replacement": "未必",
        "pair": False,
        "regex": False,
        "enabled": False,
        "note": "",
    },
]



def load_settings() -> dict:
    data = dict(DEFAULT_SETTINGS)
    legacy = False
    try:
        if SETTINGS_PATH.exists():
            raw = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                legacy = "schema" not in raw
                for key, value in raw.items():
                    if key in DEFAULT_SETTINGS:
                        data[key] = value
    except Exception:
        pass
    if not isinstance(data.get("window"), dict):
        data["window"] = dict(DEFAULT_SETTINGS["window"])
    prep = data.get("preprocess")
    data["preprocess"] = {
        key: bool(prep.get(key, False)) if isinstance(prep, dict) else False for key in PREP_KEYS
    }
    data["rules"] = _clean_rules(data.get("rules"))
    lex = data.get("lexicon")
    data["lexicon"] = {"enabled": bool(lex.get("enabled", True)) if isinstance(lex, dict) else True}
    complete = data.get("complete")
    data["complete"] = {
        "enabled": bool(complete.get("enabled", True)) if isinstance(complete, dict) else True
    }
    marks = data.get("targets")
    data["targets"] = {
        "enabled": bool(marks.get("enabled", True)) if isinstance(marks, dict) else True
    }
    if legacy:
        # 旧版（ttk）设置没有 schema 字段：原图分屏打开、字号与分屏宽度回到新版默认
        data["show_image"] = True
        data["font_size"] = DEFAULT_SETTINGS["font_size"]
        data["image_width"] = DEFAULT_SETTINGS["image_width"]
    data["schema"] = SCHEMA_VERSION
    return data


def save_settings(data: dict) -> None:
    clean = {}
    for key, value in data.items():
        if key.startswith("_"):
            continue
        try:
            json.dumps(value)
        except TypeError:
            continue
        clean[key] = value
    if "rules" in clean:
        clean["rules"] = _clean_rules(clean["rules"])
    if "preprocess" in clean and isinstance(clean["preprocess"], dict):
        clean["preprocess"] = {key: bool(clean["preprocess"].get(key)) for key in PREP_KEYS}
    SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    SETTINGS_PATH.write_text(
        json.dumps(clean, ensure_ascii=False, indent=2), encoding="utf-8"
    )


class AppState:
    """所有运行状态；读写都在 self.lock 内。"""

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.order: list[str] = []
        self.pages: dict[str, Page] = {}
        self.status: dict[str, str] = {}          # path -> pending|running|done|error
        self.edited: dict[str, str] = {}          # path -> 用户编辑后的文本
        self.running = False
        self.tier = "small"
        self.total = 0
        self.done = 0
        self.current: str | None = None
        self.rev = 1
        self.stop_flag = False
        self.engine: OcrEngine | None = None
        self.worker: threading.Thread | None = None
        self.logs: list[dict] = []
        self.settings = load_settings()
        self.thumb_cache: dict[str, bytes] = {}
        # 项目：一个项目 = projects/<slug>/project.json + texts/<pageId>.txt
        self.project: dict | None = None
        self.project_slug: str | None = None
        self.project_saved_at = 0.0
        self.project_pending = False
        self.missing: set[str] = set()
        # path -> box 是否过时（识别图尺寸变了）；懒计算后缓存，避免每轮快照都开图片
        self.stale_cache: dict[str, bool] = {}
        # 上一次「从列表移除」的快照，供撤销用（只存在内存，关窗即失效）
        self.last_removed: list[dict] = []
        # path -> 人工确认过的行号（1 起）。确认过的行不再标红、不再进问题列表
        self.acked: dict[str, set[int]] = {}
        # 卷 / 章：扁平 order + 每页的分组元数据（vol/chap id），不嵌套
        self.volumes: list[dict] = []
        self.chapters: list[dict] = []
        self.groups: dict[str, tuple[str, str]] = {}   # path -> (vol, chap)
        # 草稿的溯源：path -> [来源 OCR 页 id]，只用来标注「这一稿是哪几页整理来的」
        self.sources: dict[str, list[str]] = {}
        # 大纲资产元数据：文件名 -> {"role": "map"|"note"|"other", "chap": 章节 id}
        self.asset_meta: dict[str, dict] = {}
        # ---------------------------------------------------------------- v5 域
        # 正文：章 → 稿链（稿正文在 texts/<draftId>.txt，内存里缓存一份）
        self.drafts: list[dict] = []
        self.draft_text: dict[str, str] = {}
        # 手稿：批次 → 页（页仍然按绝对路径入 self.pages / self.order，OCR 链路不动）
        self.batches: list[dict] = []
        self.outline: dict = {}
        self.current_draft: str | None = None
        # 手稿页 -> 已归入的稿 id（Page.status 的 transferred 落在这里）
        self.transferred: dict[str, str] = {}
        self.tier = self.settings.get("tier", "small")
        if self.tier not in TIERS:
            self.tier = "small"
        # 词库（输入法式）：基础词典 + 全局/项目词库；未收录词用于正文标红
        self.lex = Lexicon(ROOT_DIR)
        self.canon = Canon(ROOT_DIR)
        self.targets = Targets(ROOT_DIR)
        self._lex_auto: dict = {"fp": None, "words": {}}
        self._lex_warm_lock = threading.Lock()
        try:
            save_settings(self.settings)   # 落盘 schema 迁移结果
        except Exception:
            traceback.print_exc()

    # ------------------------------------------------------------ 基础
    def bump(self) -> int:
        self.rev += 1
        return self.rev

    def log(self, kind: str, message: str) -> None:
        self.logs.append({"time": time.strftime("%H:%M:%S"), "kind": kind, "text": message})
        del self.logs[:-200]

    def paths(self) -> list[str]:
        return self.order

    def has(self, pid: str) -> str | None:
        for path in self.order:
            if page_id(path) == pid:
                return path
        return None

    # ------------------------------------------------- 页类型 / 卷 / 章 / 资产
    def add(self, raw_paths: list[str]) -> tuple[int, int]:
        """把图片加进列表（目录会展开）。已存在的跳过。返回 (added, skipped)。"""
        added = 0
        skipped = 0
        with self.lock:
            fresh: list[str] = []
            for path in list_images(raw_paths):
                if path in self.pages:
                    skipped += 1
                    continue
                page = Page(path=path, kind="image")
                page.name = os.path.basename(path)
                self.pages[path] = page
                self.status[path] = "pending"
                self.missing.discard(path)
                self.stale_cache.pop(path, None)
                fresh.append(path)
                added += 1
            if added:
                # 图片页只进 OCR 列表，不进正文树，也不占用卷/章
                self.order.extend(fresh)
                if not self.batches:
                    self.batches = [{
                        "id": "b1",
                        "title": time.strftime("%m-%d 手稿"),
                        "created": now_iso(),
                        "pageOrder": [],
                    }]
                self.bump()
        if added:
            self.save_project(force=True)
        return added, skipped
    def kind_of(self, path: str) -> str:
        page = self.pages.get(path)
        if page is not None:
            return page.kind or "image"
        if path.startswith(TEXT_PREFIX):
            return "text"
        if path.startswith(BLANK_PREFIX):
            return "blank"
        return "image"

    def name_of(self, path: str) -> str:
        page = self.pages.get(path)
        if page is not None and page.name:
            return page.name
        return _default_name(path)

    def _ensure_structure(self, force: bool = False) -> None:
        """老项目兜底：需要时建一卷一章，并给每章补一篇「一稿」。

        v5 里正文只有 章 → 稿，text 类型的页已经不存在；force=True 时即使没有草稿也建骨架
        （关窗安全网 adopt / 迁移用）。
        """
        if not force and not self.drafts:
            return
        if not self.volumes:
            self.volumes = [{"id": "v1", "title": "第一卷", "order": 1}]
        if not self.chapters:
            self.chapters = [{"id": "c1", "vol": self.volumes[0]["id"], "title": "第一章",
                              "draftIds": [], "currentDraftId": "", "finalDraftId": ""}]
        for chap in self.chapters:
            chap.setdefault("draftIds", [])
            chap.setdefault("currentDraftId", "")
            if not self._drafts_of(chap["id"]):
                self._create_draft_locked(chap["id"], "", "")

    def structure(self) -> dict:
        with self.lock:
            self._ensure_structure()
            return {"volumes": [dict(v) for v in self.volumes],
                    "chapters": [dict(c) for c in self.chapters]}

    # ------------------------------------------------------------ 正文域：章 → 稿链
    def _chapter(self, cid: str) -> dict | None:
        return next((c for c in self.chapters if c.get("id") == cid), None)

    def _drafts_of(self, chapter_id: str) -> list[dict]:
        items = [d for d in self.drafts if d.get("chapterId") == chapter_id]
        items.sort(key=lambda d: (d.get("order", 0), d.get("revision", 0)))
        return items

    def draft_entry(self, d: dict) -> dict:
        text = self.draft_text.get(d["id"], "")
        return {
            "id": d["id"],
            "chapterId": d.get("chapterId", ""),
            "title": d.get("title", ""),
            "revision": d.get("revision", 1),
            "order": d.get("order", 1),
            "status": d.get("status", "draft"),
            "chars": len(text.replace(" ", "").replace("\u3000", "").replace("\n", "")),
            "lines": len(text.splitlines()),
            "source": d.get("source") or {},
        }

    def drafts_list(self) -> list[dict]:
        with self.lock:
            return [self.draft_entry(d) for d in sorted(
                self.drafts, key=lambda d: (d.get("chapterId", ""), d.get("order", 0))
            )]

    def _next_revision(self, chapter_id: str) -> int:
        return len([d for d in self.drafts if d.get("chapterId") == chapter_id]) + 1

    @staticmethod
    def _revision_title(rev: int) -> str:
        names = "一二三四五六七八九十"
        return (names[rev - 1] if 1 <= rev <= 10 else str(rev)) + "稿"

    def _create_draft_locked(
        self,
        chapter_id: str,
        title: str = "",
        text: str = "",
        source: dict | None = None,
        set_current: bool = True,
    ) -> dict | None:
        """建稿的纯内存实现（调用方持锁、自己负责落盘）。"""
        chap = self._chapter(chapter_id)
        if chap is None:
            return None
        rev = self._next_revision(chapter_id)
        did = "d" + uuid.uuid4().hex[:10]
        draft = {
            "id": did,
            "chapterId": chapter_id,
            "title": (title or "").strip() or self._revision_title(rev),
            "revision": rev,
            "order": rev,
            "status": "draft",
            "source": source or {},
        }
        self.drafts.append(draft)
        self.draft_text[did] = text
        chap.setdefault("draftIds", []).append(did)
        if set_current or not chap.get("currentDraftId"):
            chap["currentDraftId"] = did
        return self.draft_entry(draft)

    def new_draft(
        self,
        chapter_id: str,
        title: str = "",
        text: str = "",
        source: dict | None = None,
        set_current: bool = True,
    ) -> dict | None:
        with self.lock:
            entry = self._create_draft_locked(chapter_id, title, text, source, set_current)
            if entry is None:
                return None
            self.bump()
        self.save_project(force=True)
        return entry

    def duplicate_draft(self, draft_id: str) -> dict | None:
        with self.lock:
            src = next((d for d in self.drafts if d["id"] == draft_id), None)
            if src is None:
                return None
            chapter_id = src["chapterId"]
            text = self.draft_text.get(draft_id, "")
        return self.new_draft(chapter_id, "", text)

    def save_draft(self, draft_id: str, text: str) -> bool:
        with self.lock:
            draft = next((d for d in self.drafts if d["id"] == draft_id), None)
            if draft is None:
                return False
            self.draft_text[draft_id] = text
            self.bump()
        self.save_project(force=True)
        return True

    def rename_draft(self, draft_id: str, title: str) -> bool:
        title = (title or "").strip()
        if not title:
            return False
        with self.lock:
            draft = next((d for d in self.drafts if d["id"] == draft_id), None)
            if draft is None:
                return False
            draft["title"] = title
            self.bump()
        self.save_project(force=True)
        return True

    def set_current_draft(self, draft_id: str) -> bool:
        with self.lock:
            draft = next((d for d in self.drafts if d["id"] == draft_id), None)
            if draft is None:
                return False
            chap = self._chapter(draft["chapterId"])
            if chap is None:
                return False
            chap["currentDraftId"] = draft_id
            self.current_draft = draft_id
            self.bump()
        self.save_project(force=True)
        return True

    def set_final_draft(self, draft_id: str) -> bool:
        with self.lock:
            draft = next((d for d in self.drafts if d["id"] == draft_id), None)
            if draft is None:
                return False
            chap = self._chapter(draft["chapterId"])
            if chap is None:
                return False
            for other in self._drafts_of(chap["id"]):
                other["status"] = "draft"
            draft["status"] = "final"
            chap["finalDraftId"] = draft_id
            self.bump()
        self.save_project(force=True)
        return True

    def delete_draft(self, draft_id: str) -> bool:
        with self.lock:
            draft = next((d for d in self.drafts if d["id"] == draft_id), None)
            if draft is None:
                return False
            chap = self._chapter(draft["chapterId"])
            self.drafts = [d for d in self.drafts if d["id"] != draft_id]
            self.draft_text.pop(draft_id, None)
            if chap is not None:
                chap["draftIds"] = [i for i in chap.get("draftIds", []) if i != draft_id]
                if chap.get("finalDraftId") == draft_id:
                    chap["finalDraftId"] = ""
                if chap.get("currentDraftId") == draft_id:
                    rest = self._drafts_of(chap["id"])
                    chap["currentDraftId"] = rest[-1]["id"] if rest else ""
            self.bump()
            slug = self.project_slug
        if slug:
            (PROJECTS_DIR / slug / "texts" / f"{draft_id}.txt").unlink(missing_ok=True)
        self.save_project(force=True)
        return True

    def draft_payload(self, draft_id: str) -> dict | None:
        with self.lock:
            draft = next((d for d in self.drafts if d["id"] == draft_id), None)
            if draft is None:
                return None
            entry = self.draft_entry(draft)
            entry["text"] = self.draft_text.get(draft_id, "")
            return entry

    # ------------------------------------------------------------ 手稿域：批次
    def rename_batch(self, batch_id: str, title: str) -> bool:
        name = (title or "").strip()
        if not name:
            return False
        with self.lock:
            for batch in self.batches:
                if batch.get("id") == batch_id:
                    batch["title"] = name
                    self.bump()
                    changed = True
                    break
            else:
                return False
        self.save_project(force=True)
        return True

    # ------------------------------------------------------------ 大纲（P3）
    def _outline_default(self) -> dict:
        return {"id": "ol-" + uuid.uuid4().hex[:8], "title": "大纲", "nodes": [], "bindings": []}

    def outline_get(self) -> dict:
        with self.lock:
            if not self.outline:
                self.outline = self._outline_default()
            if not isinstance(self.outline.get("bindings"), list):
                self.outline["bindings"] = []
            return json.loads(json.dumps(self.outline))

    def _outline_walk(self, nodes: list[dict]):
        """深度优先遍历，产出 (node, parent_list, index)。"""
        for index, node in enumerate(list(nodes)):
            yield node, nodes, index
            for item in self._outline_walk(node.get("children") or []):
                yield item

    def _outline_find(self, node_id: str):
        for node, siblings, index in self._outline_walk(self.outline.get("nodes") or []):
            if node.get("id") == node_id:
                return node, siblings, index
        return None, None, -1

    def _outline_persist(self) -> None:
        self.bump()
        self.save_project(force=True)

    def outline_add(self, parent_id: str = "", index: int = -1, title: str = "") -> dict:
        with self.lock:
            self.outline_get()
            node = {"id": "n-" + uuid.uuid4().hex[:8], "title": title or "新节点", "collapsed": False, "blocks": [], "file": "", "pos": None}
            if parent_id:
                parent, _, _ = self._outline_find(parent_id)
                if parent is None:
                    return self.outline_get()
                children = parent.setdefault("children", [])
                children.insert(len(children) if index < 0 else max(0, min(index, len(children))), node)
                parent["collapsed"] = False
            else:
                roots = self.outline.setdefault("nodes", [])
                roots.insert(len(roots) if index < 0 else max(0, min(index, len(roots))), node)
            self._outline_persist()
            return self.outline_get()

    def outline_rename(self, node_id: str, title: str) -> dict:
        with self.lock:
            self.outline_get()
            node, _, _ = self._outline_find(node_id)
            if node is not None:
                node["title"] = (title or "").strip() or "未命名"
                self._outline_persist()
            return self.outline_get()

    def outline_delete(self, node_id: str) -> dict:
        with self.lock:
            self.outline_get()
            _, siblings, index = self._outline_find(node_id)
            if siblings is not None and index >= 0:
                siblings.pop(index)
                self.outline["bindings"] = [
                    b for b in (self.outline.get("bindings") or []) if b.get("node") != node_id
                ]
                self._outline_persist()
            return self.outline_get()

    def outline_move(self, node_id: str, parent_id: str = "", index: int = -1) -> dict:
        """把节点挪到 parent 下第 index 位；parent 为空表示根层。"""
        with self.lock:
            self.outline_get()
            node, siblings, old_index = self._outline_find(node_id)
            if node is None or siblings is node:
                return self.outline_get()
            if parent_id == node_id:
                return self.outline_get()
            # 不允许挪进自己的子树
            for item, _, _ in self._outline_walk(node.get("children") or []):
                if item.get("id") == parent_id:
                    return self.outline_get()
            siblings.pop(old_index)
            if parent_id:
                parent, _, _ = self._outline_find(parent_id)
                if parent is None:
                    siblings.insert(old_index, node)
                    return self.outline_get()
                children = parent.setdefault("children", [])
                children.insert(len(children) if index < 0 else max(0, min(index, len(children))), node)
                parent["collapsed"] = False
            else:
                roots = self.outline.setdefault("nodes", [])
                roots.insert(len(roots) if index < 0 else max(0, min(index, len(roots))), node)
            self._outline_persist()
            return self.outline_get()

    def outline_collapse(self, node_id: str, collapsed: bool) -> dict:
        with self.lock:
            self.outline_get()
            node, _, _ = self._outline_find(node_id)
            if node is not None:
                node["collapsed"] = bool(collapsed)
                self.save_project(force=False)
            return self.outline_get()

    def outline_block(self, node_id: str, text: str) -> dict:
        with self.lock:
            self.outline_get()
            node, _, _ = self._outline_find(node_id)
            if node is not None:
                body = text.strip()
                node["blocks"] = [{"type": "text", "text": text}] if body else []
                self._outline_persist()
            return self.outline_get()

    def outline_bind(self, node_id: str, chapter_id: str) -> tuple[bool, str, dict]:
        """大纲节点 ↔ 章 的多对多绑定。"""
        with self.lock:
            self.outline_get()
            node, _, _ = self._outline_find(node_id)
            if node is None:
                return False, "节点不存在", self.outline_get()
            if not self._chapter(chapter_id):
                return False, "章不存在", self.outline_get()
            binds = self.outline.setdefault("bindings", [])
            if any(b.get("node") == node_id and b.get("chap") == chapter_id for b in binds):
                return True, "", self.outline_get()
            binds.append(
                {"id": "b-" + uuid.uuid4().hex[:8], "node": node_id, "chap": chapter_id}
            )
            self._outline_persist()
            return True, "", self.outline_get()

    def outline_unbind(self, node_id: str, chapter_id: str) -> dict:
        with self.lock:
            self.outline_get()
            binds = self.outline.get("bindings") or []
            self.outline["bindings"] = [
                b for b in binds if not (b.get("node") == node_id and b.get("chap") == chapter_id)
            ]
            if len(self.outline["bindings"]) != len(binds):
                self._outline_persist()
            return self.outline_get()

    def outline_reset(self) -> dict:
        with self.lock:
            self.outline = self._outline_default()
            self.outline["bindings"] = []
            self._outline_persist()
            return self.outline_get()

    def outline_attach(self, node_id: str, name: str) -> dict:
        with self.lock:
            self.outline_get()
            node, _, _ = self._outline_find(node_id)
            if node is not None:
                node["file"] = str(name or "").strip()
                if node["file"]:
                    node["pos"] = node.get("pos") or None
                self._outline_persist()
            return self.outline_get()

    def outline_detach(self, node_id: str) -> dict:
        with self.lock:
            self.outline_get()
            node, _, _ = self._outline_find(node_id)
            if node is not None:
                node["file"] = ""
                self._outline_persist()
            return self.outline_get()

    def outline_set_positions(self, items: list) -> dict:
        with self.lock:
            self.outline_get()
            changed = False
            for item in items or []:
                if not isinstance(item, dict):
                    continue
                node, _, _ = self._outline_find(str(item.get("id") or ""))
                if node is None:
                    continue
                if item.get("x") is None or item.get("y") is None:
                    node["pos"] = None
                else:
                    node["pos"] = [round(float(item["x"]), 1), round(float(item["y"]), 1)]
                changed = True
            if changed:
                self._outline_persist()
            return self.outline_get()

    def outline_clear_positions(self) -> dict:
        with self.lock:
            self.outline_get()
            for node, _, _ in self._outline_walk(self.outline.get("nodes") or []):
                node["pos"] = None
            self._outline_persist()
            return self.outline_get()

    def batch_list(self) -> list[dict]:
        with self.lock:
            ids = [page_id(p) for p in self.order]
            batch = self.batches[0] if self.batches else {"id": "b1", "title": "手稿", "created": "", "pageOrder": []}
            saved = [i for i in batch.get("pageOrder", []) if i in ids]
            page_order = saved + [i for i in ids if i not in saved]
            return [{
                "id": batch["id"],
                "title": batch.get("title", "手稿"),
                "created": batch.get("created", ""),
                "pageIds": page_order,
                "total": len(self.order),
                "recognized": sum(1 for p in self.order if self.status.get(p) == "done"),
                "proofed": sum(1 for p in self.order if self.acked.get(p)),
                "transferred": sum(1 for p in self.order if self.transferred.get(p)),
                "tier": batch.get("tier", ""),
            }]

    def add_volume(self, title: str = "") -> dict:
        with self.lock:
            vid = "v" + uuid.uuid4().hex[:6]
            vol = {"id": vid, "title": (title or "").strip() or f"第 {len(self.volumes) + 1} 卷", "order": len(self.volumes) + 1}
            self.volumes.append(vol)
            self.bump()
        self.save_project(force=True)
        return vol

    def rename_volume(self, vid: str, title: str) -> bool:
        title = (title or "").strip()
        if not title:
            return False
        with self.lock:
            for vol in self.volumes:
                if vol["id"] == vid:
                    vol["title"] = title
                    self.bump()
                    break
            else:
                return False
        self.save_project(force=True)
        return True

    def delete_volume(self, vid: str) -> tuple[bool, str]:
        with self.lock:
            chaps = [c["id"] for c in self.chapters if c.get("vol") == vid]
            if any(self.groups.get(p, ("", ""))[0] == vid for p in self.order):
                return False, "这一卷里还有页面，先移走或删掉"
            self.volumes = [v for v in self.volumes if v["id"] != vid]
            self.chapters = [c for c in self.chapters if c["id"] not in chaps]
            if not self.volumes:
                self.volumes, self.chapters = [], []
            self.bump()
        self.save_project(force=True)
        return True, ""

    def add_chapter(self, vid: str, title: str = "") -> dict | None:
        with self.lock:
            if vid not in [v["id"] for v in self.volumes]:
                return None
            cid = "c" + uuid.uuid4().hex[:6]
            chap = {"id": cid, "vol": vid, "title": (title or "").strip() or f"第 {len(self.chapters) + 1} 章",
                    "draftIds": [], "currentDraftId": "", "finalDraftId": ""}
            self.chapters.append(chap)
            self.bump()
        # 新建章自动带一篇「一稿」并设为当前稿（v2 规则）
        self.new_draft(cid, "", "")
        return self._chapter(cid) or chap

    def rename_chapter(self, cid: str, title: str) -> bool:
        title = (title or "").strip()
        if not title:
            return False
        with self.lock:
            for chap in self.chapters:
                if chap["id"] == cid:
                    chap["title"] = title
                    self.bump()
                    break
            else:
                return False
        self.save_project(force=True)
        return True

    def delete_chapter(self, cid: str, force: bool = False) -> tuple[bool, str]:
        """删章。章里还有稿时默认拒绝，force=True 才连稿一起删（含 texts/<id>.txt）。"""
        with self.lock:
            drafts = self._drafts_of(cid)
            if drafts and not force:
                names = "、".join(d["title"] for d in drafts[:3])
                more = f" 等 {len(drafts)} 篇" if len(drafts) > 3 else ""
                return False, f"这一章里还有 {names}{more}，确认要一起删吗"
            doomed = [d["id"] for d in drafts]
            self.drafts = [d for d in self.drafts if d.get("chapterId") != cid]
            for did in doomed:
                self.draft_text.pop(did, None)
            self.chapters = [c for c in self.chapters if c["id"] != cid]
            if self.outline:
                self.outline["bindings"] = [
                    b for b in (self.outline.get("bindings") or []) if b.get("chap") != cid
                ]
            self.bump()
            slug = self.project_slug
        if slug and doomed:
            for did in doomed:
                (PROJECTS_DIR / slug / "texts" / f"{did}.txt").unlink(missing_ok=True)
        self.save_project(force=True)
        return True, ""

    def move_pages(self, ids: list[str], chap: str) -> int:
        """把选中的稿移到某一章（排在该章末尾）。P0 起只用于稿，图片页不参与正文页序。"""
        with self.lock:
            self._ensure_structure()
            target = next((c for c in self.chapters if c["id"] == chap), None)
            if not target:
                return 0
            moved = 0
            for did in ids:
                draft = next((d for d in self.drafts if d["id"] == did), None)
                if not draft:
                    continue
                old = self._chapter(draft["chapterId"])
                if old and did in old["draftIds"]:
                    old["draftIds"].remove(did)
                if draft["chapterId"] != chap:
                    draft["chapterId"] = chap
                    draft["title"] = draft["title"]
                if did not in target["draftIds"]:
                    target["draftIds"].append(did)
                if target["currentDraftId"] in ("", None):
                    target["currentDraftId"] = did
                moved += 1
            if moved:
                self.bump()
        if moved:
            self.save_project(force=True)
        return moved

    def _insert_after_chapter(self, path: str, chap: str) -> None:
        """把新页插到该章最后一页之后（保持章内连续）。调用方需持锁。"""
        last = -1
        for index, other in enumerate(self.order):
            if self.groups.get(other, ("", ""))[1] == chap:
                last = index
        if last < 0:
            self.order.append(path)
        else:
            self.order.insert(last + 1, path)

    def new_text_page(self, title: str = "", text: str = "", chap: str = "") -> dict | None:
        """新建文本页（草稿）。没有章节时返回 None——草稿必须挂在章下。"""
        with self.lock:
            if not self.chapters:
                return None
            chap = chap or self.chapters[0]["id"]
            target = next((c for c in self.chapters if c["id"] == chap), self.chapters[0])
            key = TEXT_PREFIX + uuid.uuid4().hex[:12]
            page = Page(path=key, kind="text")
            page.name = (title or "").strip() or "未命名章节"
            self.pages[key] = page
            self.status[key] = "done"
            self.edited[key] = text or ""
            self.groups[key] = (target["vol"], target["id"])
            self._insert_after_chapter(key, target["id"])
            self.bump()
        self.save_project(force=True)
        return self.page_row_by_path(key)

    def new_blank_page(self, title: str = "", chap: str = "") -> dict | None:
        """占位页：先占个位置，之后「重新指定图片」再补图。没有章节时返回 None。"""
        with self.lock:
            if not self.chapters:
                return None
            chap = chap or self.chapters[0]["id"]
            target = next((c for c in self.chapters if c["id"] == chap), self.chapters[0])
            key = BLANK_PREFIX + uuid.uuid4().hex[:12]
            page = Page(path=key, kind="blank")
            page.name = (title or "").strip() or "待补图表"
            self.pages[key] = page
            self.status[key] = "pending"
            self.groups[key] = (target["vol"], target["id"])
            self._insert_after_chapter(key, target["id"])
            self.bump()
        self.save_project(force=True)
        return self.page_row_by_path(key)

    def create_text_pages(self, titles: list[str], chap: str = "") -> list[dict]:
        created = []
        with self.lock:
            if not self.chapters:
                return []
            for title in titles:
                title = (title or "").strip()
                if not title:
                    continue
                chap = chap or self.chapters[0]["id"]
                target = next((c for c in self.chapters if c["id"] == chap), self.chapters[0])
                key = TEXT_PREFIX + uuid.uuid4().hex[:12]
                page = Page(path=key, kind="text")
                page.name = title
                self.pages[key] = page
                self.status[key] = "done"
                self.edited[key] = ""
                self.groups[key] = (target["vol"], target["id"])
                self._insert_after_chapter(key, target["id"])
                created.append(key)
            if created:
                self.bump()
        if created:
            self.save_project(force=True)
        return [self.page_row_by_path(key) for key in created]

    def import_to_drafts(
        self,
        ids: list[str],
        chap: str,
        mode: str = "each",
        draft_id: str = "",
        title: str = "",
        keep_image: bool = True,
    ) -> tuple[bool, str, list[dict]]:
        """把校对过的 OCR 页「归入章节」：建稿 / 合并成稿 / 追加到已有稿。

        mode: each（一页一稿）/ merge（合成一稿）/ append（追加到已有稿）
        归入后手稿页标记 transferredTo，再拖时前端会拦。
        """
        with self.lock:
            self._ensure_structure()
            target = self._chapter(chap)
            if target is None:
                return False, "请先创建章节", []
            wanted = set(ids or [])
            paths = [p for p in self.order if page_id(p) in wanted]
            if not paths:
                return False, "没有可归入的页面", []
            if not any((self.page_text(p) or "").strip() for p in paths):
                return False, "这些页还没有识别结果", []
            for path in paths:
                if path in self.transferred and mode != "append":
                    done = next((d for d in self.drafts if d["id"] == self.transferred[path]), None)
                    if done is not None:
                        return False, f"「{self.name_of(path)}」已归入 {done['title']}，请先撤销", []

            made: list[dict] = []
            if mode == "append":
                draft = next((d for d in self.drafts if d["id"] == draft_id), None)
                if draft is None:
                    return False, "找不到要追加的稿，先在左侧打开目标稿", []
                block = "\n\n".join((self.page_text(p) or "").strip() for p in paths)
                old = self.draft_text.get(draft_id, "")
                text = (old.rstrip() + "\n\n" + block).strip() if old.strip() else block
                self.draft_text[draft_id] = text
                if keep_image:
                    src = dict(draft.get("source") or {})
                    src["pageIds"] = list(dict.fromkeys(list(src.get("pageIds") or []) + [page_id(p) for p in paths]))
                    draft["source"] = src
                self.bump()
                made.append(self.draft_entry(draft))
            elif mode == "merge":
                text = "\n\n".join((self.page_text(p) or "").strip() for p in paths)
                entry = self.new_draft(
                    chap,
                    (title or "").strip() or f"{target['title']}稿",
                    text,
                    {"batchId": self.batches[0]["id"] if self.batches else "", "pageIds": [page_id(p) for p in paths]},
                )
                if entry:
                    made.append(entry)
            else:
                for path in paths:
                    name = (self.name_of(path) or "稿").rsplit(".", 1)[0]
                    entry = self.new_draft(chap, name, (self.page_text(path) or "").strip(),
                                           {"batchId": self.batches[0]["id"] if self.batches else "", "pageIds": [page_id(path)]})
                    if entry:
                        made.append(entry)
            for path in paths:
                self.transferred[path] = made[-1]["id"] if made else ""
            # 新写入的稿设为当前稿，导出/继续编辑默认落到它
            if made and mode != "append":
                last = made[-1]["id"]
                if last in [d["id"] for d in self.drafts]:
                    self.current_draft = last
                    target["currentDraftId"] = last
        self.save_project(force=True)
        return True, "", made

    def undo_import(self, page_ids: list[str], draft_ids: list[str]) -> tuple[bool, str]:
        """撤销一次「归入章节」：删掉刚建的稿，把手稿页退回未归稿。"""
        with self.lock:
            dropped = 0
            for did in draft_ids or []:
                d = next((x for x in self.drafts if x["id"] == did), None)
                if d is None:
                    continue
                self.draft_text.pop(did, None)
                self.drafts = [x for x in self.drafts if x["id"] != did]
                chap = next((c for c in self.chapters if c["id"] == d.get("chapterId")), None)
                if chap:
                    chap["draftIds"] = [x for x in chap.get("draftIds", []) if x != did]
                    if chap.get("currentDraftId") == did:
                        chap["currentDraftId"] = chap["draftIds"][-1] if chap["draftIds"] else ""
                    if chap.get("finalDraftId") == did:
                        chap["finalDraftId"] = ""
                try:
                    (PROJECTS_DIR / self.project_slug / "texts" / f"{did}.txt").unlink()
                except Exception:
                    pass
                dropped += 1
            freed = 0
            for pid in page_ids or []:
                path = self.has(pid)
                if path and path in self.transferred:
                    self.transferred.pop(path, None)
                    freed += 1
            if dropped or freed:
                self.bump()
                self.save_project(force=True)
        return True, f"已撤销（删除 {dropped} 篇稿，{freed} 页退回手稿）"

    def rename_page(self, pid: str, name: str) -> bool:
        name = (name or "").strip()
        path = self.has(pid)
        if not path or not name:
            return False
        with self.lock:
            page = self.pages.get(path)
            if page is None:
                return False
            page.name = name
            self.bump()
        self.save_project(force=True)
        return True


    def import_text_file(self, file_path: str, chap: str = "") -> tuple[bool, str, dict | None]:
        """导入本地 .txt：UTF-8 优先，失败退回 GB18030（覆盖 GBK/GB2312）。"""
        src = Path(file_path)
        if not src.is_file():
            return False, "找不到这个文件", None
        data = src.read_bytes()
        text = ""
        for encoding in ("utf-8-sig", "utf-8", "gb18030"):
            try:
                text = data.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        if not text and data:
            return False, "无法识别这个文件的编码（试试另存为 UTF-8）", None
        title = src.stem
        draft = self.new_draft(chap, title, text) if chap else None
        if draft is None:
            return False, "先创建卷和章，稿要挂在章下面", None
        return True, "", draft

    def read_outline(self, file_path: str) -> tuple[bool, str, list[str]]:
        """读大纲文件，按行提取标题（去掉 md 列表符号与空行）。"""
        src = Path(file_path)
        if not src.is_file():
            return False, "找不到这个文件", []
        data = src.read_bytes()
        text = ""
        for encoding in ("utf-8-sig", "utf-8", "gb18030"):
            try:
                text = data.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        if not text and data:
            return False, "无法识别这个文件的编码（试试另存为 UTF-8）", []
        titles = []
        for raw in text.splitlines():
            line = raw.strip()
            if not line:
                continue
            line = re.sub(r"^#{1,6}\s*", "", line)          # markdown 标题
            line = re.sub(r"^[-*+]\s+", "", line)           # 列表项
            line = re.sub(r"^\d+[.、)]\s*", "", line)       # 1. / 1、
            line = line.strip()
            if line:
                titles.append(line[:80])
        return True, "", titles

    def assets_dir(self) -> Path | None:
        if not self.project_slug:
            return None
        folder = PROJECTS_DIR / self.project_slug / "assets"
        folder.mkdir(parents=True, exist_ok=True)
        return folder

    def list_assets(self) -> list[dict]:
        folder = self.assets_dir()
        if folder is None:
            return []
        items = []
        for entry in sorted(folder.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_file():
                continue
            try:
                stat = entry.stat()
            except OSError:
                continue
            meta = self.asset_meta.get(entry.name) or {}
            items.append(
                {
                    "name": entry.name,
                    "size": stat.st_size,
                    "mtime": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(stat.st_mtime)),
                    "ext": entry.suffix.lower(),
                    "role": meta.get("role") or _asset_role(entry.name),
                    "chap": meta.get("chap") or "",
                }
            )
        return items

    def set_asset_meta(self, name: str, role: str = "", chap: str | None = None) -> bool:
        """设置大纲资产的类型（map/note）或绑定的章节。"""
        folder = self.assets_dir()
        if folder is None or not (folder / os.path.basename(name)).is_file():
            return False
        name = os.path.basename(name)
        with self.lock:
            meta = dict(self.asset_meta.get(name) or {})
            if role in ("map", "note", "other"):
                meta["role"] = role
            if chap is not None:
                if chap and chap not in [c["id"] for c in self.chapters]:
                    return False
                if chap:
                    meta["chap"] = chap
                else:
                    meta.pop("chap", None)
            self.asset_meta[name] = meta
            self.bump()
        self.save_project(force=True)
        return True

    def add_assets(self, raw_paths: list[str]) -> tuple[int, int, list[str]]:
        folder = self.assets_dir()
        if folder is None:
            return 0, len(raw_paths), []
        added = skipped = 0
        names: list[str] = []
        for raw in raw_paths:
            src = Path(str(raw))
            if not src.is_file():
                skipped += 1
                continue
            target = folder / src.name
            index = 2
            while target.exists():
                target = folder / f"{src.stem}-{index}{src.suffix}"
                index += 1
            try:
                shutil.copy2(src, target)
                added += 1
                names.append(target.name)
            except OSError:
                skipped += 1
        if added:
            self.log("info", f"资料库新增 {added} 个文件")
            self.bump()
        return added, skipped, names

    def new_asset(self, title: str, kind: str = "note") -> tuple[bool, str, str]:
        folder = self.assets_dir()
        if folder is None:
            return False, "先打开一个项目", ""
        note = kind != "map"
        stem = _safe_asset_stem(title)
        ext = ".txt" if note else ".xmind"
        target = folder / f"{stem}{ext}"
        index = 2
        while target.exists():
            target = folder / f"{stem}-{index}{ext}"
            index += 1
        try:
            if note:
                target.write_text(f"# {stem}\n", encoding="utf-8")
            else:
                _write_minimal_xmind(target, stem)
        except OSError as exc:
            return False, f"创建失败：{exc}", ""
        self.asset_meta[target.name] = {"role": "note" if note else "map", "chap": ""}
        self.log("info", f"新建{'随手记' if note else '脑图'}：{target.name}")
        self.save_project(force=True)
        self.bump()
        return True, "", target.name

    def rename_asset(self, name: str, new_name: str) -> tuple[bool, str, str]:
        """重命名资料文件（保留原扩展名），并同步 asset_meta 的键。"""
        folder = self.assets_dir()
        if folder is None:
            return False, "先打开一个项目", ""
        src = folder / os.path.basename(name)
        if not src.is_file():
            return False, "资料不存在", ""
        raw = (new_name or "").strip()
        if not raw:
            return False, "名字不能为空", ""
        # 用户可能只输入了主名：沿用原扩展名
        if not Path(raw).suffix:
            raw = raw + src.suffix
        stem = _safe_asset_stem(Path(raw).stem)
        ext = Path(raw).suffix or src.suffix
        dst = folder / f"{stem}{ext}"
        index = 2
        while dst.exists() and dst != src:
            dst = folder / f"{stem}-{index}{ext}"
            index += 1
        if dst == src:
            return True, "", src.name
        try:
            src.rename(dst)
        except OSError as exc:
            return False, f"改名失败：{exc}", ""
        with self.lock:
            old_key = src.name
            if old_key in self.asset_meta:
                self.asset_meta[dst.name] = self.asset_meta.pop(old_key)
            else:
                self.asset_meta.setdefault(dst.name, {"role": _asset_role(dst.name), "chap": ""})
            self.bump()
        self.save_project(force=True)
        return True, "", dst.name

    def delete_asset(self, name: str) -> tuple[bool, str]:
        """删除资料文件：移到项目内的 assets\\.trash 目录，可手工找回。"""
        folder = self.assets_dir()
        if folder is None:
            return False, "先打开一个项目"
        src = folder / os.path.basename(name)
        if not src.is_file():
            return False, "资料不存在"
        trash = folder / ".trash"
        trash.mkdir(exist_ok=True)
        target = trash / f"{time.strftime('%Y%m%d-%H%M%S')}-{src.name}"
        try:
            src.replace(target)
        except OSError as exc:
            return False, f"删除失败：{exc}"
        with self.lock:
            self.asset_meta.pop(src.name, None)
            self.bump()
        self.save_project(force=True)
        return True, ""

    def asset_path(self, name: str) -> Path | None:
        folder = self.assets_dir()
        if folder is None:
            return None
        target = (folder / os.path.basename(name)).resolve()
        try:
            target.relative_to(folder.resolve())
        except ValueError:
            return None
        return target if target.is_file() else None

    def remove(self, ids: list[str]) -> int:
        removed = 0
        stash: list[dict] = []
        with self.lock:
            for pid in ids:
                path = self.has(pid)
                if not path:
                    continue
                index = self.order.index(path) if path in self.order else len(self.order)
                stash.append(
                    {
                        "path": path,
                        "index": index,
                        "page": self.pages.get(path),
                        "status": self.status.get(path, "pending"),
                        "edited": self.edited.get(path),
                        "acked": set(self.acked.get(path, ())),
                        "group": self.groups.get(path),
                        "was_current": self.current == path,
                    }
                )
                self.order.remove(path)
                self.pages.pop(path, None)
                self.status.pop(path, None)
                self.edited.pop(path, None)
                self.missing.discard(path)
                self.stale_cache.pop(path, None)
                self.acked.pop(path, None)
                self.groups.pop(path, None)
                if self.current == path:
                    self.current = None
                removed += 1
            if removed:
                # 只从列表移除，磁盘上的图与 texts/*.txt 都不动；留一次撤销机会
                self.last_removed = stash
                self.bump()
        if removed:
            self.save_project(force=True)
        return removed

    def restore_removed(self) -> int:
        """撤销上一次「从列表移除」。"""
        with self.lock:
            stash = self.last_removed or []
            self.last_removed = []
            restored = 0
            for item in stash:
                path = item["path"]
                if path in self.pages:
                    continue
                page = item.get("page")
                if page is None:
                    page = Page(path=path)
                self.pages[path] = page
                index = min(int(item.get("index") or 0), len(self.order))
                self.order.insert(index, path)
                self.status[path] = item.get("status") or "pending"
                if item.get("edited") is not None:
                    self.edited[path] = item["edited"]
                if item.get("acked"):
                    self.acked[path] = set(item["acked"])
                if item.get("group"):
                    self.groups[path] = tuple(item["group"])
                if self.kind_of(path) == "image" and not os.path.exists(path):
                    self.missing.add(path)
                restored += 1
            if restored:
                self.bump()
        if restored:
            self.save_project(force=True)
        return restored

    def clear(self) -> None:
        if self.running:
            return
        with self.lock:
            self.order.clear()
            self.pages.clear()
            self.status.clear()
            self.edited.clear()
            self.missing.clear()
            self.stale_cache.clear()
            self.acked.clear()
            self.groups.clear()
            self.sources.clear()
            self.asset_meta = {}
            self.volumes = []
            self.chapters = []
            self.drafts = []
            self.draft_text = {}
            self.batches = []
            self.transferred = {}
            self.current_draft = None
            self.current = None
            self.total = self.done = 0
            self.bump()
        self.save_project(force=True)

    def relink(self, pid: str, new_path: str) -> tuple[bool, str]:
        """把一页指向新的图片文件。

        R8：换了图，旧框坐标一定对不上——清空 boxes、状态回到 pending，
        等下一次识别重新生成；已编辑的文本保留（用户可能想拿它对照）。
        """
        old_path = self.has(pid)
        if not old_path:
            return False, "页面不在列表里"
        new_path = str(Path(new_path).expanduser())
        if not os.path.isfile(new_path):
            return False, "找不到这个文件"
        if Path(new_path).suffix.lower() not in IMAGE_EXTS:
            return False, "不是支持的图片格式"
        new_path = str(Path(new_path).resolve())
        with self.lock:
            if new_path in self.pages and new_path != old_path:
                return False, "这张图已经在列表里了"
            page = self.pages.pop(old_path)
            index = self.order.index(old_path)
            rows = page.lines
            page.path = new_path
            page.lines = [Line(text=line.text, score=line.score, box=[]) for line in rows]
            page.size = image_size(new_path)
            page.prep = ""
            page.error = ""
            page.elapsed = 0.0
            self.pages[new_path] = page
            self.order[index] = new_path
            self.status[new_path] = "pending"
            self.status.pop(old_path, None)
            if old_path in self.edited:
                self.edited[new_path] = self.edited.pop(old_path)
            self.missing.discard(old_path)
            self.missing.discard(new_path)
            self.stale_cache.pop(old_path, None)
            self.stale_cache.pop(new_path, None)
            self.acked.pop(old_path, None)
            if old_path in self.groups:
                self.groups[new_path] = self.groups.pop(old_path)
            page.kind = "image"
            if page.name in ("", "待补图表", os.path.basename(old_path)):
                page.name = os.path.basename(new_path)
            if self.current == old_path:
                self.current = new_path
            self.bump()
        # 项目里每页正文是按 id 命名的文件，换图后要跟着改名，否则重开项目丢正文
        if self.project_slug:
            folder = PROJECTS_DIR / self.project_slug / "texts"
            old_file = folder / f"{pid}.txt"
            new_file = folder / f"{page_id(new_path)}.txt"
            try:
                if old_file.is_file() and not new_file.exists():
                    new_file.write_text(old_file.read_text(encoding="utf-8"), encoding="utf-8")
                    old_file.unlink()
            except OSError:
                traceback.print_exc()
        self.save_project(force=True)
        self.log("info", f"重新指定图片：{Path(old_path).name} → {Path(new_path).name}（需重新识别）")
        return True, "已重新指定，请重新识别这一页"


    # ------------------------------------------------------------ 项目
    def project_info(self) -> dict | None:
        with self.lock:
            if not self.project_slug or not self.project:
                return None
            done = sum(1 for p in self.order if self.status.get(p) == "done")
            return {
                "slug": self.project_slug,
                "name": self.project.get("name") or self.project_slug,
                "dir": str(PROJECTS_DIR / self.project_slug),
                "updated": self.project.get("updated") or "",
                "created": self.project.get("created") or "",
                "pages": len(self.order),
                "done": done,
                # 字数只算「稿子里的正文」：图片手稿是识别素材，不该混进成稿字数
                "chars": sum(len(self.draft_text.get(d["id"], "")) for d in self.drafts),
                "page_chars": sum(len(self.page_text(p)) for p in self.order),
                "merge": dict(self.project.get("merge") or {"sep": "blank", "marks": False}),
                "pending": self.project_pending,
                "assetsDir": str(self.assets_dir() or ""),
            }

    def set_acked(self, pid: str, lines: list[int], acked: bool = True) -> dict | None:
        """把若干行标成「已人工核对」（不再标红、不进问题列表），或撤销。"""
        path = self.has(pid)
        if not path:
            return None
        page = self.pages.get(path)
        if not page:
            return None
        bucket = self.acked.setdefault(path, set())
        wanted = {int(n) for n in lines if str(n).isdigit()}
        if acked:
            bucket |= wanted
        else:
            bucket -= wanted
        # 行号只对当前识别结果有效：越界的顺手清掉，避免存成垃圾
        bucket &= set(range(1, len(page.lines) + 1))
        if not bucket:
            self.acked.pop(path, None)
        self.save_project(force=True)
        self.bump()
        return {
            "ok": True,
            "acked": sorted(self.acked.get(path, ())),
            "review": self._review_left(path),
            "problems": len(self.problems()),
        }

    def _review_left(self, path: str) -> int:
        """还有多少行待复核（排除已人工确认的行）。"""
        page = self.pages.get(path)
        if not page:
            return 0
        acked = self.acked.get(path, set())
        return sum(1 for i, line in enumerate(page.lines, 1) if line.score < REVIEW_SCORE and i not in acked)

    def _page_entry(self, path: str) -> dict:
        page = self.pages.get(path)
        text = self.page_text(path)
        kind = self.kind_of(path)
        width, height = page.size if page else (0, 0)
        vol, chap = self.groups.get(path, ("", ""))
        lines = len(page.lines) if page else 0
        mean = round(page.mean_score, 4) if page else 0.0
        if kind != "image":
            lines = len(text.splitlines())
            mean = 1.0
        return {
            "id": page_id(path),
            "path": path,
            "name": self.name_of(path),
            "kind": kind,
            "vol": vol,
            "chap": chap,
            "status": self.status.get(path, "pending"),
            "lines": lines,
            "mean": mean,
            "review": self._review_left(path),
            "elapsed": round(page.elapsed, 3) if page else 0.0,
            "error": page.error if page else "",
            "edited": path in self.edited,
            "chars": len(text),
            # 正文放在 texts/<id>.txt，project.json 只存每行分数与框，避免膨胀
            "scores": [round(line.score, 4) for line in page.lines] if page else [],
            "boxes": [line.box for line in page.lines] if page else [],
            "img_w": int(width),
            "img_h": int(height),
            "prep": page.prep if page else "",
            "prepared": page.prepared if page else "",
            # 规则应用前的模型原始输出：识别原文对照的基准，重开项目也要还原
            "raw": page.raw if page else "",
            # 人工确认过的行（右键「标记为已核对」），重开项目保留
            "acked": sorted(self.acked.get(path, ())),
            # 草稿溯源：这一稿是从哪几个 OCR 页整理来的
            "sources": list(self.sources.get(path, [])),
        }

    def save_project(self, force: bool = False) -> None:
        """把当前项目写盘：project.json + texts/<pageId>.txt。"""
        with self.lock:
            slug = self.project_slug
            if not slug or not self.project:
                return
            now = time.time()
            if not force and now - self.project_saved_at < 1.5:
                self.project_pending = True
                return
            entries = [self._page_entry(path) for path in self.order]
            data = dict(self.project)
            self._ensure_structure()
            data["volumes"] = [dict(v) for v in self.volumes]
            data["chapters"] = [dict(c) for c in self.chapters]
            data["drafts"] = [dict(d) for d in self.drafts]
            data["batches"] = [dict(b) for b in self.batches]
            data["asset_meta"] = {k: dict(v) for k, v in self.asset_meta.items()}
            data["outline"] = json.loads(json.dumps(self.outline or {}))
            data["pages"] = entries
            data["order"] = list(self.order)
            data["updated"] = now_iso()
            data["tier"] = self.tier
            data["chars"] = sum(entry["chars"] for entry in entries) + sum(
                len(text.replace(" ", "").replace("\u3000", "").replace("\n", ""))
                for text in self.draft_text.values()
            )
            self.project = data
            self.project_saved_at = now
            self.project_pending = False
            texts = {entry["id"]: self.page_text(entry["path"]) for entry in entries}
            draft_texts = dict(self.draft_text)
        try:
            write_project(slug, data)
            folder = PROJECTS_DIR / slug / "texts"
            folder.mkdir(parents=True, exist_ok=True)
            for pid, text in texts.items():
                (folder / f"{pid}.txt").write_text(text, encoding="utf-8")
            for did, text in draft_texts.items():
                (folder / f"{did}.txt").write_text(text, encoding="utf-8")
        except Exception:
            traceback.print_exc()

    def flush_project(self) -> None:
        """识别/编辑过程中节流落盘，由 snapshot 定期触发。"""
        if self.project_pending and time.time() - self.project_saved_at >= 1.5:
            self.save_project(force=True)

    def new_project(self, name: str, raw_paths: list[str] | None = None) -> dict:
        name = (name or "").strip() or time.strftime(DEFAULT_PROJECT_NAME)
        slug = slugify(name)
        with self.lock:
            self.order.clear()
            self.pages.clear()
            self.status.clear()
            self.edited.clear()
            self.missing.clear()
            self.stale_cache.clear()
            self.acked.clear()
            self.groups.clear()
            self.sources.clear()
            self.asset_meta = {}
            self.volumes = []
            self.chapters = []
            self.drafts = []
            self.draft_text = {}
            self.batches = []
            self.transferred = {}
            self.current_draft = None
            self.current = None
            self.total = self.done = 0
            self.project = {
                "name": name,
                "created": now_iso(),
                "updated": now_iso(),
                "tier": self.tier,
                "schema": PROJECT_SCHEMA,
                "export": {"sep": "blank", "marks": False},
                "chars": 0,
            }
            self.project_slug = slug
            self.lex.set_project(PROJECTS_DIR / slug)
            self.canon.set_project(PROJECTS_DIR / slug)
            self.project_saved_at = 0.0
            self.project_pending = False
            self.bump()
        if raw_paths:
            self.add(raw_paths)
        self.save_project(force=True)
        self.log("info", f"新建项目：{name}")
        self.touch_recent_project(slug)
        return self.project_info() or {}

    def adopt_project(self, name: str) -> dict:
        """把「当前列表里的页」直接存成一个新项目，不清空页。

        用于关窗前的安全网：用户忘了建项目，识别/校对结果还只在内存里。
        """
        name = (name or "").strip() or time.strftime("自动保存-%Y%m%d-%H%M")
        slug = slugify(name)
        with self.lock:
            self.project = {
                "name": name,
                "created": now_iso(),
                "updated": now_iso(),
                "tier": self.tier,
                "schema": PROJECT_SCHEMA,
                "export": {"sep": "blank", "marks": False},
                "chars": 0,
            }
            self.project_slug = slug
            self.lex.set_project(PROJECTS_DIR / slug)
            self.canon.set_project(PROJECTS_DIR / slug)
            self.project_saved_at = 0.0
            self.project_pending = False
            # 转成正式项目时给一个起点章，用户接着 Ctrl+N 就能写草稿
            self._ensure_structure(force=True)
            self.bump()
        self.save_project(force=True)
        self.log("info", f"已保存为项目：{name}（{len(self.order)} 页）")
        self.touch_recent_project(slug)
        return self.project_info() or {}

    def open_project(self, slug: str) -> tuple[bool, str]:
        data = read_project(slug)
        if not data:
            return False, "项目不存在或已损坏"
        if int(data.get("schema") or 0) < PROJECT_SCHEMA:
            data, log = model_v5.migrate(data, PROJECTS_DIR / slug / "texts")
            try:
                write_project(slug, data)
            except OSError:
                traceback.print_exc()
            for line in log:
                self.log("info", line)
        with self.lock:
            if self.running:
                return False, "正在识别，先停止识别再切换项目"
            texts_dir = PROJECTS_DIR / slug / "texts"
            self.order.clear()
            self.pages.clear()
            self.status.clear()
            self.edited.clear()
            self.missing.clear()
            self.stale_cache.clear()
            self.acked.clear()
            self.groups.clear()
            self.sources.clear()
            self.drafts = []
            self.draft_text = {}
            self.batches = [dict(b) for b in (data.get("batches") or []) if isinstance(b, dict)]
            self.outline = json.loads(json.dumps(data.get("outline") or {}))
            self.transferred = {}
            self.current_draft = None
            self.asset_meta = {str(k): dict(v) for k, v in (data.get("asset_meta") or {}).items() if isinstance(v, dict)}
            self.volumes = [dict(v) for v in (data.get("volumes") or [])]
            self.chapters = [dict(c) for c in (data.get("chapters") or [])]
            for item in data.get("drafts") or []:
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                draft = dict(item)
                did = str(draft["id"])
                try:
                    text = (texts_dir / f"{did}.txt").read_text(encoding="utf-8")
                except OSError:
                    text = str(draft.pop("_text", "") or "")
                draft.pop("_text", None)
                self.drafts.append(draft)
                self.draft_text[did] = text
            self.current = None
            self.total = self.done = 0
            for item in data.get("pages") or []:
                path = (item.get("path") or "").strip()
                if not path or path in self.pages:
                    continue
                pid = item.get("id") or page_id(path)
                text_file = texts_dir / f"{pid}.txt"
                content = ""
                try:
                    if text_file.exists():
                        content = text_file.read_text(encoding="utf-8")
                except OSError:
                    content = ""
                if not content:
                    content = str(item.get("text") or "")
                scores = item.get("scores") or []
                boxes = item.get("boxes") or []
                mean = float(item.get("mean") or 0.0)
                lines = []
                for index, line_text in enumerate(content.split("\n")):
                    score = float(scores[index]) if index < len(scores) else (mean or 0.95)
                    box = boxes[index] if index < len(boxes) and isinstance(boxes[index], list) else []
                    lines.append(Line(text=line_text, score=score, box=box))
                if item.get("edited") and len(lines) != len(boxes):
                    # 手工改过行数后，旧的框已经对不上行了：宁可不画框，也不要画错
                    for line in lines:
                        line.box = []
                page = Page(path=path, lines=lines, elapsed=float(item.get("elapsed") or 0))
                page.kind = str(item.get("kind") or "image")
                page.name = str(item.get("name") or "") or _default_name(path)
                self.groups[path] = (str(item.get("vol") or ""), str(item.get("chap") or ""))
                srcs = item.get("sources") or []
                if isinstance(srcs, list) and srcs:
                    self.sources[path] = [str(s) for s in srcs]
                page.size = (int(item.get("img_w") or 0), int(item.get("img_h") or 0))
                page.prep = str(item.get("prep") or "")
                page.prepared = str(item.get("prepared") or "")
                page.raw = str(item.get("raw") or "")
                if not page.raw and not item.get("edited"):
                    page.raw = content
                acked_lines = item.get("acked") or []
                if acked_lines:
                    self.acked[path] = {int(n) for n in acked_lines if str(n).isdigit()}
                if item.get("error"):
                    page.error = str(item["error"])
                self.pages[path] = page
                self.order.append(path)
                status = item.get("status") or "pending"
                if status == "running":
                    status = "pending"
                self.status[path] = status
                kind = str(item.get("kind") or "image")
                if item.get("edited") or kind != "image":
                    self.edited[path] = content
                if kind == "image" and not os.path.exists(path):
                    self.missing.add(path)
            saved_order = [p for p in (data.get("order") or []) if p in self.pages]
            saved_order = list(dict.fromkeys(saved_order))
            for path in self.order:
                if path not in saved_order:
                    saved_order.append(path)
            self.order = saved_order
            self.project = {k: v for k, v in data.items() if k != "slug"}
            self.project_slug = slug
            self.lex.set_project(PROJECTS_DIR / slug)
            self.canon.set_project(PROJECTS_DIR / slug)
            self.project_saved_at = time.time()
            self.project_pending = False
            self.bump()
        self.log("info", f"打开项目：{data.get('name') or slug}（{len(self.order)} 页）")
        self.touch_recent_project(slug)
        self.warm_lexicon()
        return True, ""

    def touch_recent_project(self, slug: str) -> None:
        if not slug:
            return
        with self.lock:
            recent = [s for s in (self.settings.get("recent_projects") or []) if s != slug]
            recent.insert(0, slug)
            self.settings["recent_projects"] = recent[:8]
        save_settings(self.settings)

    def close_project(self) -> None:
        self.save_project(force=True)
        with self.lock:
            self.project = None
            self.project_slug = None
            self.project_pending = False
            self.lex.set_project(None)
            self.canon.set_project(None)
            self.bump()

    def rename_project(self, name: str) -> bool:
        name = (name or "").strip()
        if not name or not self.project_slug:
            return False
        with self.lock:
            self.project = dict(self.project or {})
            self.project["name"] = name
            self.bump()
        self.save_project(force=True)
        return True

    def delete_project(self, slug: str) -> bool:
        target = PROJECTS_DIR / slug
        if not target.exists():
            return False
        if slug == self.project_slug:
            with self.lock:
                self.project = None
                self.project_slug = None
                self.lex.set_project(None)
                self.canon.set_project(None)
        try:
            shutil.rmtree(target)
        except OSError:
            return False
        self.bump()
        return True

    def reorder(self, ids: list[str]) -> bool:
        with self.lock:
            mapping = {page_id(path): path for path in self.order}
            ordered = [mapping[pid] for pid in ids if pid in mapping]
            ordered += [path for path in self.order if path not in ordered]
            if ordered == self.order:
                return False
            self.order = ordered
            self.bump()
        self.save_project(force=True)
        return True

    def set_merge(self, sep: str, marks: bool) -> None:
        with self.lock:
            if not self.project:
                return
            self.project = dict(self.project)
            self.project["merge"] = {"sep": sep if sep in MERGE_SEPS else "blank", "marks": bool(marks)}
        self.save_project(force=True)

    def merge_text(
        self,
        sep: str = "blank",
        marks: bool = False,
        ids: list[str] | None = None,
    ) -> dict:
        joiner = MERGE_SEPS.get(sep, MERGE_SEPS["blank"])
        wanted = set(ids) if ids else None
        with self.lock:
            paths = [p for p in self.order if not wanted or page_id(p) in wanted]
            chunks: list[str] = []
            stats = []
            for index, path in enumerate(paths):
                text = self.page_text(path).strip("\n")
                name = self.name_of(path)
                piece = f"〔第 {index + 1} 页 · {name}〕\n{text}" if marks else text
                if piece.strip():
                    chunks.append(piece.strip("\n"))
                stats.append({"id": page_id(path), "name": name, "chars": len(text)})
        merged = joiner.join(chunks)
        if self.project:
            filename = (self.project or {}).get("name") or ""
        else:
            # 没有项目时也要有个确定的默认名（评审 P2-10）
            stamp = time.strftime("%Y%m%d")
            first = Path(self.name_of(paths[0])).stem if paths else ""
            filename = f"合并文本-{stamp}" + (f"-{first}" if first else "")
        return {
            "text": merged,
            "chars": len(merged),
            "pages": stats,
            "sep": sep,
            "marks": bool(marks),
            "filename": filename,
        }

    def export_merge(
        self,
        target_dir: str | None,
        filename: str | None,
        sep: str = "blank",
        marks: bool = False,
        ids: list[str] | None = None,
    ) -> str:
        result = self.merge_text(sep, marks, ids)
        folder = Path(target_dir) if target_dir else Path(self.settings.get("export_dir") or ROOT_DIR)
        folder.mkdir(parents=True, exist_ok=True)
        name = (filename or result.get("filename") or "合并文本").strip() or "合并文本"
        name = re.sub(r'[\\/:*?"<>|]+', "_", name)
        if not name.lower().endswith(".txt"):
            name += ".txt"
        target = folder / name
        target.write_text(result["text"], encoding="utf-8-sig")
        self.log("info", f"已导出合并文本：{target}")
        return str(target)

    # ------------------------------------------------------------ 导出构建器
    def _pick_drafts(self, scope: str, ids: list[str] | None = None) -> list[dict]:
        """按导出范围挑稿：同一章优先定稿，否则当前稿。

        scope: draft（指定稿）/ chapter（整章）/ volume（整卷）/ all（全书）
        """
        wanted = set(ids or [])
        picked: list[dict] = []
        if scope == "draft":
            return [d for d in self.drafts if d["id"] in wanted]
        chapters = list(self.chapters)
        if scope == "chapter":
            chapters = [c for c in chapters if c["id"] in wanted]
        elif scope == "volume":
            chapters = [c for c in chapters if c.get("vol") in wanted]
        for chap in chapters:
            drafts = self._drafts_of(chap["id"])
            if not drafts:
                continue
            chosen = next((d for d in drafts if d["id"] == chap.get("finalDraftId")), None)
            if chosen is None:
                chosen = next((d for d in drafts if d["id"] == chap.get("currentDraftId")), None)
            if chosen is None:
                chosen = drafts[-1]
            picked.append(chosen)
        picked.sort(key=lambda d: (
            next((c.get("order", 0) for c in self.chapters if c["id"] == d["chapterId"]), 0), d.get("order", 0)
        ))
        return picked

    def export_build(
        self,
        scope: str = "all",
        ids: list[str] | None = None,
        sep: str = "blank",
        marks: bool = False,
        target_dir: str | None = None,
        merge: bool = False,
        filename: str = "",
    ) -> dict:
        with self.lock:
            picked = self._pick_drafts(scope, ids)
            chapters = {c["id"]: c for c in self.chapters}
            volumes = {v["id"]: v for v in self.volumes}
            jobs = []
            for draft in picked:
                chap = chapters.get(draft["chapterId"], {})
                vol = volumes.get(chap.get("vol", ""), {})
                jobs.append({
                    "id": draft["id"],
                    "title": draft["title"],
                    "chapter": chap.get("title", ""),
                    "volume": vol.get("title", ""),
                    "text": self.draft_text.get(draft["id"], ""),
                })
        jobs = [job for job in jobs if (job["text"] or "").strip()]
        skipped = len(picked) - len(jobs)
        if not jobs:
            return {"ok": False, "error": "勾选的章都是空的：先写点内容，或把手稿页「归入章节」"}
        if not self.project_slug:
            return {"ok": False, "error": "先打开一个项目再导出（稿存在项目里）"}
        folder = Path(target_dir) if target_dir else (PROJECTS_DIR / self.project_slug / "exports")
        folder.mkdir(parents=True, exist_ok=True)
        separator = MERGE_SEPS.get(sep, "\n\n")
        written: list[str] = []
        blocks: list[str] = []
        for index, job in enumerate(jobs, 1):
            body = job["text"].strip()
            label = f"{job['chapter']}·{job['title']}" if job["chapter"] else job["title"]
            if marks:
                body = f"【{label}】\n\n{body}" if body else f"【{label}】"
            name = re.sub(r'[\\/:*?"<>|]+', "_", label) or f"稿{index}"
            target = folder / f"{name}.txt"
            if target.exists():
                target = folder / f"{name}-{index}.txt"
            target.write_text(body, encoding="utf-8-sig")
            written.append(str(target))
            blocks.append(body)
        merged_path = ""
        if merge and len(blocks) > 1:
            name = (filename or (self.project or {}).get("name") or "合并文本").strip() or "合并文本"
            name = re.sub(r'[\\/:*?"<>|]+', "_", name)
            if not name.lower().endswith(".txt"):
                name += ".txt"
            merged_path = str(folder / name)
            Path(merged_path).write_text(separator.join(blocks), encoding="utf-8-sig")
        self.log("info", f"导出 {len(written)} 篇" + (f"，合并为 {Path(merged_path).name}" if merged_path else ""))
        return {
            "ok": True,
            "dir": str(folder),
            "rel": (lambda: (
                str(folder.relative_to(PROJECTS_DIR / self.project_slug))
                if str(folder).lower().startswith(str(PROJECTS_DIR / self.project_slug).lower())
                else str(folder)
            ))(),
            "files": written,
            "merged": merged_path,
            "count": len(written),
            "skipped": skipped,
        }

    # ------------------------------------------------------------ 识别
    def start(
        self,
        tier: str,
        ids: list[str] | None = None,
        keep_text: bool = False,
        overwrite: bool = False,
    ) -> tuple[bool, str]:
        """ids 为页 id 列表时只（重）识别这些页；进度分母永远是本次 targets 的页数。

        keep_text=True：对已经手工编辑过的页，识别后**保留用户文本**，只更新框与置信度
        （行数不一致时以新框为准截断，并在日志里提示）。这是评审 P0-2 的第二种选项。
        overwrite=True：明确要覆盖——先丢掉该页的手工编辑，再按识别结果写入。
        """
        if tier in ("", "auto"):
            tier = self.batch_tier() or tier
        if tier not in TIERS:
            return False, f"未知档位: {tier}"
        with self.lock:
            if self.running:
                return False, "正在识别中"
            if not self.order:
                return False, "列表为空，先添加图片"
            if ids:
                wanted = set(ids)
                pending = [p for p in self.order if page_id(p) in wanted]
                if not pending:
                    return False, "这些页不在列表里了"
            else:
                pending = [
                    p for p in self.order
                    if self.status.get(p) != "done" and self.kind_of(p) == "image"
                ]
                if not pending:
                    has_image = any(self.kind_of(p) == "image" for p in self.order)
                    return False, "所有图片都已识别" if has_image else "没有需要识别的图片页"
            # 文本页/占位页没有图，不进识别队列
            pending = [p for p in pending if self.kind_of(p) == "image"]
            if not pending:
                return False, "这些页不是图片页，不需要识别"
            self.running = True
            self.stop_flag = False
            self.tier = tier
            self.settings["tier"] = tier
            self.total = len(pending)
            self.done = 0
            for path in pending:
                self.status[path] = "pending"
            # 记住这一批用哪档识别得最好：下次批量识别默认沿用它
            if self.batches:
                self.batches[0]["tier"] = tier
            self.bump()
        try:
            save_settings(self.settings)
        except Exception:
            traceback.print_exc()
        try:
            self.worker = threading.Thread(
                target=self._worker, args=(pending, tier, keep_text, overwrite), daemon=True
            )
            self.worker.start()
        except Exception as exc:
            self.log("error", f"无法启动识别线程: {exc}")
            with self.lock:
                self.running = False
                self.bump()
            return False, "无法启动识别线程"
        return True, ""

    def batch_tier(self) -> str:
        """本批稿子上一次用的识别档位（换档重识别会写进来）。"""
        with self.lock:
            for batch in self.batches:
                value = batch.get("tier")
                if value in TIERS:
                    return str(value)
        return ""

    def retry(
        self, ids: list[str] | None = None, keep_text: bool = False, overwrite: bool = False
    ) -> tuple[bool, str]:
        """重试失败的页；不传 ids 时重试全部失败的页。"""
        with self.lock:
            failed_ids = [page_id(p) for p in self.order if self.status.get(p) == "error"]
        targets = list(ids) if ids else failed_ids
        if not targets:
            return False, "没有失败的页需要重试"
        return self.start(self.tier, targets, keep_text=keep_text, overwrite=overwrite)

    def stop(self) -> None:
        with self.lock:
            if not self.running:
                return
            self.stop_flag = True
            self.bump()

    # ------------------------------------------------------------ 纠错规则
    def _keep_edited_text(self, path: str, page: Page) -> int:
        """识别后用用户已校对过的文本覆盖回来，只保留新识别出的框与置信度。

        行数不一致时：以新识别的行数为准，多出来的新行文本留空、多出来的旧行丢弃
        （用户可以在编辑器里看到并补回）。返回保留的文本行数。
        """
        edited = self.edited.get(path)
        if edited is None:
            return 0
        keep = edited.split("\n")
        has_boxes = any(line.box for line in page.lines)
        rebuilt = []
        for index, line in enumerate(page.lines):
            text = keep[index] if index < len(keep) else ""
            rebuilt.append(
                Line(text=text, score=line.score, box=list(line.box) if has_boxes else [])
            )
        page.lines = rebuilt
        return len(keep)

    def apply_rules_to_page(self, page: Page) -> tuple[str, int]:
        rules = self.settings.get("rules") or []
        hits = 0
        for line in page.lines:
            new_text, count = apply_rules(line.text, rules)
            if count:
                line.text = new_text
                hits += count
        return page.text, hits

    def apply_rules_all(self) -> tuple[int, int]:
        """把当前规则表应用到已识别、且没被手工编辑过的页。返回 (改动页数, 命中次数)。"""
        rules = self.settings.get("rules") or []
        pages_touched = 0
        hits = 0
        with self.lock:
            for path in self.order:
                page = self.pages.get(path)
                if not page or not page.lines or path in self.edited:
                    continue
                _, count = self.apply_rules_to_page(page)
                if count:
                    pages_touched += 1
                    hits += count
            if pages_touched:
                self.stale_cache.clear()
                self.bump()
        if pages_touched:
            self.save_project(force=True)
            self.log("info", f"纠错规则应用到 {pages_touched} 页，命中 {hits} 处")
        return pages_touched, hits

    def preprocess_options(self) -> dict:
        return dict(self.settings.get("preprocess") or {})

    def current_prep_key(self, path: str) -> str:
        options = self.preprocess_options()
        if not any(options.values()):
            return ""
        return prep_key(path, options)

    def reapply_preprocess(
        self, ids: list[str] | None = None, keep_text: bool = True
    ) -> tuple[bool, str]:
        """改了预处理开关后，让已识别的页按新开关重跑一遍。

        默认 keep_text=True：用户已经校对过的文本不能因为换个预处理开关就没了（评审 P0-2）。
        """
        with self.lock:
            if self.running:
                return False, "正在识别，先停止识别"
            wanted = set(ids) if ids else None
            targets = [
                page_id(path)
                for path in self.order
                if wanted is None or page_id(path) in wanted
            ]
            self.stale_cache.clear()
        if not targets:
            return False, "没有可重新识别的页"
        return self.start(self.tier, targets, keep_text=keep_text)

    def _worker(
        self, paths: list[str], tier: str, keep_text: bool = False, overwrite: bool = False
    ) -> None:
        try:
            if self.engine is None or self.engine.tier != tier:
                self.engine = OcrEngine(tier=tier)
            self.log("info", f"开始识别 {len(paths)} 张，档位 {TIERS[tier][0]}")
            for path in paths:
                if self.stop_flag:
                    break
                with self.lock:
                    self.status[path] = "running"
                    self.current = path
                    # 行号会被新结果改写，旧的人工核对记录不能留
                    self.acked.pop(path, None)
                    self.bump()
                prep = dict(self.settings.get("preprocess") or {})
                notes: list[str] = []
                if overwrite:
                    # 明确覆盖：先丢掉这一页的手工编辑，避免旧文本又被 page_text 优先返回
                    with self.lock:
                        self.edited.pop(path, None)
                page = self.engine.recognize(
                    path,
                    prep_opts=prep,
                    refine=bool(self.settings.get("refine", True)),
                    notes=notes,
                )
                page.kind = "image"
                if not page.name:
                    page.name = self.name_of(path)
                kept = False
                if page.ok and keep_text and path in self.edited:
                    kept = self._keep_edited_text(path, page)
                    if kept:
                        self.log(
                            "info",
                            f"{Path(path).name} · 已保留你的文本，只更新框与置信度"
                            f"（新识别 {len(page.lines)} 行 / 你的文本 {kept} 行）",
                        )
                if page.ok:
                    if page.refined:
                        self.log("info", f"{Path(path).name} · 二次识别改进了 {page.refined} 行")
                    if page.prep_note:
                        self.log("warn", f"{Path(path).name} · {page.prep_note}")
                    if not kept:
                        # 保留文本时不跑规则：用户改过的字不该被自动再改一遍
                        text, hits = self.apply_rules_to_page(page)
                        if hits:
                            self.log("info", f"{Path(path).name} · 纠错规则命中 {hits} 处")
                with self.lock:
                    self.pages[path] = page
                    self.status[path] = "done" if page.ok else "error"
                    self.stale_cache.pop(path, None)
                    self.done += 1
                    self.bump()
                if page.ok:
                    self.log("info", f"{Path(path).name} · {len(page.lines)} 行 · {page.elapsed:.2f}s")
                else:
                    reason = (page.error or "").strip().splitlines()[-1:] or ["未知错误"]
                    self.log("error", f"{Path(path).name} · 识别失败：{reason[0][:160]}")
                self.save_project(force=False)
        except Exception:
            self.log("error", traceback.format_exc(limit=3))
        finally:
            with self.lock:
                self.running = False
                self.current = None
                self.stop_flag = False
                self.bump()
            self.save_project(force=True)

    # ------------------------------------------------------------ 序列化
    def page_text(self, path: str) -> str:
        if path in self.edited:
            return self.edited[path]
        page = self.pages.get(path)
        return page.text if page else ""

    def _boxes_stale(self, path: str) -> bool:
        """已存的框是否还能用：识别图尺寸变了、或预处理开关变了，都不能再画。"""
        page = self.pages.get(path)
        if not page or not page.lines:
            return False
        if not any(line.box for line in page.lines):
            return False
        cached = self.stale_cache.get(path)
        if cached is not None:
            return cached
        # 开关变化会让派生图重新生成，旧的框就落在另一张图上了
        if self.current_prep_key(path) != page.prep:
            self.stale_cache[path] = True
            return True
        width, height = page.size or (0, 0)
        if not width:
            return False
        source = path
        if page.prep:
            try:
                source = prepare_image(path, self.preprocess_options())
            except Exception:
                return True
        actual = image_size(source)
        stale = bool(actual[0]) and (actual[0], actual[1]) != (width, height)
        self.stale_cache[path] = stale
        return stale

    def page_payload(self, pid: str) -> dict | None:
        path = self.has(pid)
        if not path:
            return None
        page = self.pages[path]
        text = self.page_text(path)
        acked = self.acked.get(path, set())
        kind = self.kind_of(path)
        vol, chap = self.groups.get(path, ("", ""))
        return {
            "id": pid,
            "name": self.name_of(path),
            "kind": kind,
            "path": path,
            "vol": vol,
            "chap": chap,
            "text": text,
            # 识别原文 = 规则应用前的模型输出；人工编辑与规则都算「改动」
            "original": (page.raw or page.text) if kind == "image" else text,
            "prep_note": page.prep_note,
            "mean": round(page.mean_score, 4) if kind == "image" else 1.0,
            "review": page.review_count if kind == "image" else 0,
            "img_w": int(page.size[0]) if page.size else 0,
            "img_h": int(page.size[1]) if page.size else 0,
            "prep": page.prep,
            "boxes_stale": self._boxes_stale(path) if kind == "image" else False,
            "missing": kind == "image" and (path in self.missing or not os.path.exists(path)),
            "error": page.error,
            "lines": [
                {
                    "i": i,
                    "text": line.text,
                    "score": round(line.score, 4),
                    "box": line.box,
                    "acked": i in acked,
                }
                for i, line in enumerate(page.lines, 1)
            ],
        }

    def page_row(self, path: str) -> dict:
        page = self.pages[path]
        status = self.status.get(path, "pending")
        kind = self.kind_of(path)
        vol, chap = self.groups.get(path, ("", ""))
        preview = page.lines[0].text[:60] if page.lines else ""
        text = self.page_text(path)
        lines = len(page.lines)
        mean = round(page.mean_score, 4)
        if kind != "image":
            lines = len(text.splitlines())
            mean = 1.0
            preview = text.strip().splitlines()[0][:60] if text.strip() else ""
        return {
            "id": page_id(path),
            "name": self.name_of(path),
            "path": path,
            "kind": kind,
            "vol": vol,
            "chap": chap,
            "status": status,
            "elapsed": round(page.elapsed, 3),
            "lines": lines,
            "mean": mean,
            "review": self._review_left(path),
            "low": page.low_conf_count if kind == "image" else 0,
            "preview": preview,
            "edited": path in self.edited,
            "missing": kind == "image" and (path in self.missing or not os.path.exists(path)),
            "boxes_stale": self._boxes_stale(path) if kind == "image" else False,
            "error": page.error,
            "chars": len(text.replace(" ", "").replace("\u3000", "").replace("\n", "")),
            # 手稿页的生命周期：识别 → 校对（有核对动作）→ 已归稿
            "hand_status": (
                "transferred" if path in self.transferred
                else "proofed" if self.acked.get(path)
                else "recognized" if status == "done"
                else status
            ),
            "transferredTo": self.transferred.get(path, ""),
        }

    def page_row_by_path(self, path: str) -> dict:
        return self.page_row(path)

    # ------------------------------------------------------------ 词库
    def lexicon_enabled(self) -> bool:
        return bool((self.settings.get("lexicon") or {}).get("enabled"))

    def complete_enabled(self) -> bool:
        return bool((self.settings.get("complete") or {}).get("enabled"))

    def targets_enabled(self) -> bool:
        return bool((self.settings.get("targets") or {}).get("enabled"))

    def targets_set_enabled(self, enabled: bool) -> dict:
        self.settings["targets"] = {"enabled": bool(enabled)}
        save_settings(self.settings)
        self.bump()
        return {"ok": True, "enabled": bool(enabled)}

    def complete_set_enabled(self, enabled: bool) -> dict:
        with self.lock:
            self.settings["complete"] = {"enabled": bool(enabled)}
            try:
                save_settings(self.settings)
            except OSError:
                traceback.print_exc()
            self.bump()
        return {"ok": True, "enabled": self.complete_enabled()}

    def lexicon_info(self) -> dict:
        with self.lock:
            self.lex.maybe_reload()
            stats = self.lex.stats()
            return {
                "enabled": self.lexicon_enabled(),
                "user": stats["user"],
                "project": stats["project"],
                "ignore": stats["ignore"],
                "base": stats["base"],
                "stats": stats,
            }

    def canon_info(self) -> dict:
        """专名基准：统计 + 两份 Markdown 原文（前端编辑用）。"""
        return {
            "stats": self.canon.stats(),
            "person": self.canon.read_file("person"),
            "setting": self.canon.read_file("setting"),
        }

    def canon_save(self, kind: str, content: str) -> dict:
        if kind not in ("person", "setting"):
            return {"ok": False, "error": "kind 只能是 person 或 setting"}
        self.canon.write_file(kind, content or "")
        self.bump()
        return {"ok": True, "stats": self.canon.stats()}

    def canon_page(self, pid: str) -> dict:
        """本页「像基准名但写错了」的串。"""
        with self.lock:
            path = next((p for p in self.order if page_id(p) == pid), None)
            if path is None:
                return {"has_base": False, "hits": []}
            text = self.page_text(path)
        self.canon.maybe_reload()
        if not self.canon.has_base():
            return {"has_base": False, "hits": []}
        rows = self.canon.check(text, self.lex.conf)
        return {"has_base": True, "hits": rows, "stats": self.canon.stats()}

    def lexicon_brief(self) -> dict:
        stats = self.lex.stats()
        return {
            "enabled": self.lexicon_enabled(),
            "complete": self.complete_enabled(),
            "targets": self.targets_enabled(),
            "user": stats["user"],
            "project": stats["project"],
            "ignore": stats["ignore"],
            "max_word_len": MAX_WORD_LEN,
        }

    def lexicon_set_enabled(self, enabled: bool) -> dict:
        with self.lock:
            self.settings["lexicon"] = {"enabled": bool(enabled)}
            try:
                save_settings(self.settings)
            except OSError:
                traceback.print_exc()
            self.bump()
        return self.lexicon_info()

    def lexicon_add(self, words, scope: str = "project") -> dict:
        try:
            added = self.lex.add(words, "project" if scope == "project" else "user")
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        with self.lock:
            self.bump()
        return {"ok": True, "added": added, "stats": self.lex.stats()}

    def lexicon_ignore(self, words) -> dict:
        try:
            count = self.lex.ignore(words)
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        with self.lock:
            self.bump()
        return {"ok": True, "ignored": count, "stats": self.lex.stats()}

    def lexicon_lists(self) -> dict:
        return {
            "ok": True,
            "user": self.lex.words_of("user"),
            "project": self.lex.words_of("project"),
            "ignore": self.lex.words_of("ignore"),
            "stats": self.lex.stats(),
        }

    def lexicon_merge(self, src: str, dst: str, words=None) -> dict:
        try:
            result = self.lex.merge(src, dst, words)
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        with self.lock:
            self.bump()
        return {"ok": True, **result, "stats": self.lex.stats()}

    def lexicon_unignore(self, words) -> dict:
        count = self.lex.unignore(words)
        with self.lock:
            self.bump()
        return {"ok": True, "restored": count, "stats": self.lex.stats()}

    def lexicon_export(self, scope: str) -> str:
        return self.lex.export_text(scope)

    def lexicon_remove(self, word: str, scope: str = "project") -> dict:
        removed = self.lex.remove(word, "project" if scope == "project" else "user")
        with self.lock:
            self.bump()
        return {"ok": True, "removed": removed, "stats": self.lex.stats()}

    def lexicon_import(self, source: str, scope: str = "user") -> dict:
        path = Path(source or "").expanduser()
        if not path.is_file():
            return {"ok": False, "error": "文件不存在"}
        added = self.lex.import_file(path, "project" if scope == "project" else "user")
        with self.lock:
            self.bump()
        return {"ok": True, "added": added, "stats": self.lex.stats()}

    def _lex_auto_words(self) -> dict[str, int]:
        """项目里反复出现的「词」自动当成本项目词（人名、自造词），不提示。

        只统计未收录词：它们本来就要进词库，出现 3 次以上再提示就是噪声。
        """
        with self.lock:
            texts = [self.page_text(path) for path in self.order]
            # 稿子也是本书的一部分：只统计图片手稿，会让稿子里的人名反复被标
            texts.extend(self.draft_text.get(d["id"], "") for d in self.drafts)
        fingerprint = tuple(len(text) for text in texts)
        cached = self._lex_auto
        if cached.get("fp") == fingerprint:
            return cached["words"]
        with self._lex_warm_lock:
            # 后台预热和第一次请求可能同时到，拿到锁后再看一眼缓存
            cached = self._lex_auto
            if cached.get("fp") == fingerprint:
                return cached["words"]
            counter: dict[str, int] = {}
            for text in texts:
                if not text:
                    continue
                for hit in self.lex.detect(text):
                    word = hit["word"]
                    counter[word] = counter.get(word, 0) + 1
            words = {w: n for w, n in counter.items() if n >= AUTO_WORD_MIN_COUNT}
            self._lex_auto = {"fp": fingerprint, "words": words, "counts": counter}
            return words

    def _lex_word_counts(self) -> dict[str, int]:
        """全书每个未收录词的出现次数（不过滤），「疑似专名」判断要用。"""
        self._lex_auto_words()
        return self._lex_auto.get("counts") or {}

    def warm_lexicon(self) -> None:
        """后台预热词库：首次扫全项目要 1–2 秒，别让第一次补全卡住。"""
        if not self.lexicon_enabled():
            return
        try:
            threading.Thread(target=self._warm_lexicon_worker, name="lex-warm", daemon=True).start()
        except RuntimeError:
            traceback.print_exc()

    def _warm_lexicon_worker(self) -> None:
        try:
            self.lex.reload()
            self._lex_auto_words()
            with self.lock:
                pid = page_id(self.order[0]) if self.order else ""
            if pid:
                self.lexicon_page(pid)
        except Exception:
            traceback.print_exc()

    def lexicon_page(self, pid: str) -> dict | None:
        with self.lock:
            path = next((p for p in self.order if page_id(p) == pid), None)
            if path is None:
                # 草稿（成稿正文、粘贴进来的文本）也能跑词库校对：
                # 用来快速把书里的专名、人名收进本项目词库
                if not any(d.get("id") == pid for d in self.drafts):
                    return None
                text = self.draft_text.get(pid, "")
                acked = set()
            else:
                text = self.page_text(path)
                acked = self.acked.get(path, set())
        self.lex.maybe_reload()
        auto = self._lex_auto_words()
        page_obj = self.pages.get(path)
        is_scan = bool(page_obj) and getattr(page_obj, "kind", "img") != "text"
        hits = [
            hit
            for hit in self.lex.detect_cached(pid, text, allow_phrase=is_scan)
            if hit["line"] not in acked and hit["word"] not in auto
        ]
        counts = self._lex_word_counts()
        lines = text.split("\n")
        for hit in hits:
            word = hit["word"]
            index = hit["line"] - 1
            line_text = lines[index] if 0 <= index < len(lines) else ""
            # 本书里反复出现、又从不嵌在更长的词里：大概率是人名/地名，不是错字
            if (
                counts.get(word, 1) >= 2
                and not self.lex.is_embedded(word, line_text, hit["start"], hit["end"])
            ):
                hit["susp_name"] = True

        words: dict[str, dict] = {}
        for hit in hits:
            rec = words.get(hit["word"])
            if rec is None:
                rec = {
                    "word": hit["word"],
                    "count": 0,
                    "suggest": hit.get("suggest") or [],
                    "span_text": hit.get("span_text") or hit["word"],
                    "line": hit["line"],
                    "start": hit.get("span_start", hit["start"]),
                    "end": hit.get("span_end", hit["end"]),
                    "kind": hit.get("kind") or "",
                }
                words[hit["word"]] = rec
            rec["count"] += 1
        # 只给「低置信行」的建议：高置信行里的未收录词多半是新人名/新词，改了反而错
        # 文本页（用户自己新建/粘贴的）没有识别分，不参与这条过滤
        low_lines = {
            index + 1
            for index, line in enumerate(page_obj.lines if page_obj and is_scan else [])
            if line.score < LOW_CONF_SCORE
        }
        for hit in hits:
            if not is_scan:
                continue
            if hit.get("suggest") and hit["line"] not in low_lines:
                hit["suggest"] = []

        canon_hits: list[dict] = []
        canon_entries = self.canon.names()
        canon_names: set[str] = set()
        for item in canon_entries:
            canon_names.add(item["name"])
            canon_names.update(item.get("aliases") or ())
        if canon_names:
            # 基准里写明的专名一律免检：它们是「正确写法」，不该被当生词
            hits = [hit for hit in hits if hit["word"] not in canon_names]
            words = {w: rec for w, rec in words.items() if w not in canon_names}
            line_starts = [0]
            for line_text in text.split("\n")[:-1]:
                line_starts.append(line_starts[-1] + len(line_text) + 1)
            name_spans: list[tuple[int, int]] = []
            for name in canon_names:
                idx = text.find(name)
                while idx >= 0:
                    name_spans.append((idx, idx + len(name)))
                    idx = text.find(name, idx + 1)
            if name_spans:

                def _span_of(hit: dict) -> tuple[int, int]:
                    row = hit["line"] - 1
                    base = line_starts[row] if 0 <= row < len(line_starts) else 0
                    return base + hit["start"], base + hit["end"]

                hits = [
                    hit
                    for hit in hits
                    if not any(
                        a < hb and ha < b
                        for a, b in name_spans
                        for ha, hb in [_span_of(hit)]
                    )
                ]
        if self.canon.has_base():
            for row in self.canon.check(text, self.lex.conf):
                canon_hits.append(
                    {
                        "line": row["line"],
                        "start": row["start"],
                        "end": row["end"],
                        "word": row["word"],
                        "kind": "canon",
                        "expect": row["expect"],
                        "canon_kind": row["kind"],
                        "count": row["count"],
                        "suggest": [{"word": row["expect"], "kind": "canon"}],
                        "span_text": row["word"],
                    }
                )
        if canon_hits:
            # 词典命中的「杨伊走」与基准命中的「杨伊」会重叠：以基准为准
            def _overlaps(a: dict, b: dict) -> bool:
                return (
                    a["line"] == b["line"]
                    and a["start"] < b["end"]
                    and b["start"] < a["end"]
                )

            hits = [
                hit
                for hit in hits
                if not any(_overlaps(hit, canon) for canon in canon_hits)
            ]
            hits = sorted(hits + canon_hits, key=lambda hit: (hit["line"], hit["start"]))
            for hit in canon_hits:
                rec = words.get(hit["word"])
                if rec is None:
                    rec = {
                        "word": hit["word"],
                        "count": 0,
                        "suggest": hit["suggest"],
                        "span_text": hit["span_text"],
                        "line": hit["line"],
                        "start": hit["start"],
                        "end": hit["end"],
                        "kind": "canon",
                        "expect": hit["expect"],
                    }
                    words[hit["word"]] = rec
                rec["count"] += hit["count"]
        target_rows: list[dict] = []
        if self.targets_enabled() and self.targets.has_common():
            target_rows = self.targets.scan(
                text, tuple(sorted(canon_names)) if canon_names else ()
            )
        return {
            "enabled": self.lexicon_enabled(),
            "hits": hits,
            "canon_hits": canon_hits,
            "targets": target_rows,
            "words": sorted(words.values(), key=lambda item: (-item["count"], item["word"])),
            "stats": self.lex.stats(),
            "canon": self.canon.stats(),
        }

    def lexicon_complete(self, tail: str, manual: bool = False) -> dict:
        """输入补全：把光标前最后几个字依次当候选前缀，取最长的那个有结果的。

        前端传的是「光标前的中文串」（一段话），这里从长到短退，直到词表里有
        以它开头的词——相当于把刚打的那个词挑出来。manual=True 是 Ctrl+空格
        手动唤出，即使自动提示被关掉也照样给候选。

        候选只取「本书里反复出现的词 + 我的词库 + 本项目词库」，不碰基础词典：
        写小说时想补的是人名地名，打「阳」不该弹「阳新县」这种通用词。
        """
        tail = (tail or "").strip()
        if not tail or not self.lexicon_enabled():
            return {"prefix": "", "items": []}
        if not manual and not self.complete_enabled():
            return {"prefix": "", "items": []}
        self.lex.maybe_reload()
        auto = self._lex_auto_words()
        rank = {"project": 0, "user": 1, "base": 2}
        longest = min(len(tail), COMPLETE_TAIL_MAX)
        for size in range(longest, 0, -1):
            prefix = tail[-size:]
            items = self.lex.complete(prefix, COMPLETE_SCAN, kinds=("project", "user"))
            if not items and not any(w.startswith(prefix) and w != prefix for w in auto):
                continue
            merged: dict[str, dict] = {}
            for order, item in enumerate(items):
                merged[item["word"]] = {
                    "word": item["word"],
                    "kind": item["kind"],
                    "count": int(auto.get(item["word"], 0)),
                    "order": order,
                }
            for word, count in auto.items():
                if word == prefix or not word.startswith(prefix) or len(word) > MAX_WORD_LEN:
                    continue
                if word in merged:
                    merged[word]["count"] = max(merged[word]["count"], int(count))
                    continue
                merged[word] = {"word": word, "kind": "project", "count": int(count), "order": -1}
            rows = sorted(
                merged.values(),
                key=lambda it: (rank.get(it["kind"], 3), -it["count"], it["order"], len(it["word"]), it["word"]),
            )
            if rows:
                return {"prefix": prefix, "items": rows[:COMPLETE_MAX_ITEMS]}
        return {"prefix": "", "items": []}

    def problems(self) -> list[dict]:
        items: list[dict] = []
        for path in self.order:
            page = self.pages[path]
            pid = page_id(path)
            acked = self.acked.get(path, set())
            for i, line in enumerate(page.lines, 1):
                if line.score < REVIEW_SCORE and i not in acked:
                    items.append(
                        {
                            "id": pid,
                            "file": Path(path).name,
                            "line": i,
                            "score": round(line.score, 4),
                            "text": line.text[:80],
                        }
                    )
        items.sort(key=lambda item: item["score"])
        return items

    def snapshot(self, since: int) -> dict:
        self.flush_project()
        with self.lock:
            if since and since == self.rev:
                return {"rev": self.rev, "unchanged": True}
            problems = self.problems()
            self._ensure_structure()
            return {
                "rev": self.rev,
                "unchanged": False,
                # 置信度阈值由后端定义，前端不要重复写 0.8 / 0.9
                "thresholds": {"review": REVIEW_SCORE, "low": LOW_CONF_SCORE},
                "running": self.running,
                "tier": self.tier,
                "total": self.total,
                "done": self.done,
                "current": Path(self.current).name if self.current else "",
                "edited_count": len(self.edited),
                "problems": len(problems),
                "problem_items": problems[:500],
                "project": self.project_info(),
                "structure": {
                    "volumes": [dict(v) for v in self.volumes],
                    "chapters": [dict(c) for c in self.chapters],
                },
                "drafts": [self.draft_entry(d) for d in self.drafts],
                "batches": self.batch_list(),
                "current_draft": self.current_draft or "",
                "outline": self.outline_get(),
                "assets": self.list_assets(),
                "missing": [page_id(p) for p in self.missing],
                "lexicon": self.lexicon_brief(),
                "pages": [self.page_row(p) for p in self.order],
                "logs": self.logs[-80:],
            }

    def search(self, query: str, limit: int = 200) -> list[dict]:
        needle = query.lower()
        results: list[dict] = []
        if not needle:
            return results
        with self.lock:
            for path in self.order:
                pid = page_id(path)
                text = self.page_text(path)
                for i, line in enumerate(text.split("\n"), 1):
                    pos = line.lower().find(needle)
                    if pos < 0:
                        continue
                    end = pos + len(needle)
                    results.append(
                        {
                            "id": pid,
                            "file": Path(path).name,
                            "line": i,
                            "col": pos + 1,
                            "before": line[max(0, pos - 10) : pos],
                            "match": line[pos:end],
                            "after": line[end : end + 10],
                            "snippet": line.strip()[:120],
                        }
                    )
                    if len(results) >= limit:
                        return results
        return results


# ---------------------------------------------------------------- HTTP

class OcrServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    state: AppState


class Handler(BaseHTTPRequestHandler):
    server_version = "LocalOCR/2.0"
    protocol_version = "HTTP/1.1"

    # ---- 工具
    @property
    def state(self) -> AppState:
        return self.server.state  # type: ignore[attr-defined]

    def log_message(self, fmt, *args):  # 静默
        return

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            self.close_connection = True

    def send_json(self, data, code: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_bytes(self, data: bytes, mime: str, cache: str = "no-store") -> None:
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(data)

    def error(self, message: str, code: int = 400) -> None:
        self.send_json({"error": message}, code)

    def query(self) -> dict:
        parsed = urllib.parse.urlparse(self.path)
        return {
            k: v[0] if v else ""
            for k, v in urllib.parse.parse_qs(parsed.query).items()
        }

    def _read_body(self) -> bytes:
        """把请求体完整读出来并缓存。

        必须在每个 POST 分支入口调用（哪怕用不到 body）：浏览器走 keep-alive，
        没读完的字节会被当成下一个请求的起始行，于是出现 ``Unsupported method ('{}POST')``。
        """
        if getattr(self, "_body_cache", None) is None:
            length = int(self.headers.get("Content-Length") or 0)
            self._body_cache = self.rfile.read(length) if length > 0 else b""
        return self._body_cache

    def body_json(self) -> dict:
        raw = self._read_body()
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    # ---- GET
    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        if path in ("/", "/index.html"):
            return self.serve_static("index.html")
        if path.startswith("/web/"):
            return self.serve_static(path[len("/web/"):])
        if path in ("/window/image", "/window/image/"):
            return self.serve_static("image.html")
        if path == "/api/state":
            return self.send_json(self.state.snapshot(int(self.query().get("rev") or 0)))
        if path == "/api/page":
            payload = self.state.page_payload(self.query().get("id", ""))
            return self.send_json(payload) if payload else self.error("页面不存在", 404)
        if path == "/api/image":
            raw = (self.query().get("raw") or "") in ("1", "true")
            return self.send_image(self.query().get("id", ""), thumb=False, raw=raw)
        if path == "/api/thumb":
            try:
                size = max(48, min(320, int(self.query().get("size") or 96)))
            except ValueError:
                size = 96
            raw = (self.query().get("raw") or "") in ("1", "true")
            return self.send_image(self.query().get("id", ""), thumb=True, size=size, raw=raw)
        if path == "/api/search":
            return self.send_json(
                {"items": self.state.search(self.query().get("q", ""), 200)}
            )
        if path == "/api/settings":
            return self.send_json(self.state.settings)
        if path == "/api/rules/presets":
            return self.send_json({"ok": True, "presets": RULE_PRESETS})
        if path == "/api/lexicon":
            return self.send_json(self.state.lexicon_info())
        if path == "/api/canon":
            return self.send_json(self.state.canon_info())
        if path == "/api/canon/page":
            return self.send_json(self.state.canon_page(self.query().get("id", "")))
        if path == "/api/lexicon/lists":
            return self.send_json(self.state.lexicon_lists())
        if path == "/api/lexicon/export":
            scope = (self.query().get("scope") or ["user"])[0]
            body = self.state.lexicon_export(scope).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Disposition", f'attachment; filename="lexicon-{scope}.txt"')
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/api/lexicon/page":
            payload = self.state.lexicon_page(self.query().get("id", ""))
            return self.send_json(payload) if payload else self.error("页面不存在", 404)
        if path == "/api/lexicon/complete":
            query = self.query()
            tail = query.get("tail") or query.get("prefix", "")
            return self.send_json(
                self.state.lexicon_complete(
                    tail,
                    str(query.get("manual", "")) in ("1", "true", "yes"),
                )
            )
        if path == "/api/draft":
            payload = self.state.draft_payload(self.query().get("id", ""))
            return self.send_json(payload) if payload else self.error("稿不存在", 404)
        if path == "/api/batches":
            return self.send_json({"items": self.state.batch_list()})
        if path == "/api/migrate/scan":
            self.send_json({"ok": True, "items": scan_legacy_projects()})
            return
        if path == "/api/outline":
            return self.send_json({"ok": True, "outline": self.state.outline_get()})
        if path == "/api/projects":
            return self.send_json(
                {
                    "items": list_projects(),
                    "current": self.state.project_info(),
                    "structure": self.state.structure(),
                    "assets": self.state.list_assets(),
                }
            )
        if path == "/api/assets":
            return self.send_json({"items": self.state.list_assets()})
        if path == "/api/asset":
            target = self.state.asset_path(self.query().get("name", ""))
            if target is None:
                return self.error("资料不存在", 404)
            try:
                data = target.read_bytes()
            except OSError:
                return self.error("读取失败", 404)
            mime = IMAGE_MIME.get(target.suffix.lower(), "application/octet-stream")
            return self.send_bytes(data, mime, "max-age=3600")
        if path == "/api/merge":
            query = self.query()
            sep = query.get("sep") or (self.state.project or {}).get("merge", {}).get("sep", "blank")
            marks = (query.get("marks") or "0") not in ("0", "false", "")
            return self.send_json(self.state.merge_text(sep, marks))
        if path == "/api/logs":
            return self.send_json({"logs": self.state.logs[-200:]})
        return self.error("未知路径", 404)

    # ---- POST
    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        # 先把请求体读干净：否则 keep-alive 下残留字节会污染下一个请求
        self._body_cache = None
        self._read_body()
        try:
            if path == "/api/add":
                data = self.body_json()
                raw = [str(p) for p in (data.get("paths") or []) if str(p).strip()]
                added, skipped = self.state.add(raw)
                return self.send_json({"added": added, "skipped": skipped})
            if path == "/api/upload":
                return self.handle_upload()
            if path == "/api/remove":
                return self.send_json({"removed": self.state.remove(self.body_json().get("ids") or [])})
            if path == "/api/clear":
                self.state.clear()
                return self.send_json({"ok": True})
            if path == "/api/lexicon/toggle":
                data = self.body_json()
                return self.send_json(self.state.lexicon_set_enabled(bool(data.get("enabled"))))
            if path == "/api/lexicon/add":
                data = self.body_json()
                words = [str(w) for w in (data.get("words") or []) if str(w).strip()]
                return self.send_json(self.state.lexicon_add(words, str(data.get("scope") or "project")))
            if path == "/api/lexicon/ignore":
                data = self.body_json()
                words = [str(w) for w in (data.get("words") or []) if str(w).strip()]
                return self.send_json(self.state.lexicon_ignore(words))
            if path == "/api/lexicon/remove":
                data = self.body_json()
                return self.send_json(
                    self.state.lexicon_remove(str(data.get("word") or ""), str(data.get("scope") or "project"))
                )
            if path == "/api/lexicon/import":
                data = self.body_json()
                return self.send_json(
                    self.state.lexicon_import(str(data.get("path") or ""), str(data.get("scope") or "user"))
                )
            if path == "/api/lexicon/merge":
                data = self.body_json()
                words = data.get("words")
                picked = [str(w) for w in words if str(w).strip()] if isinstance(words, list) else None
                return self.send_json(
                    self.state.lexicon_merge(
                        str(data.get("from") or "project"),
                        str(data.get("to") or "user"),
                        picked,
                    )
                )
            if path == "/api/lexicon/unignore":
                data = self.body_json()
                words = [str(w) for w in (data.get("words") or []) if str(w).strip()]
                return self.send_json(self.state.lexicon_unignore(words))
            if path == "/api/canon/save":
                data = self.body_json()
                return self.send_json(
                    self.state.canon_save(str(data.get("kind", "")), str(data.get("content", "")))
                )
            if path == "/api/complete/toggle":
                data = self.body_json()
                return self.send_json(self.state.complete_set_enabled(bool(data.get("enabled"))))
            if path == "/api/targets/toggle":
                data = self.body_json()
                return self.send_json(self.state.targets_set_enabled(bool(data.get("enabled"))))
            if path == "/api/start":
                payload = self.body_json()
                tier = str(payload.get("tier") or self.state.tier)
                ids = [str(i) for i in (payload.get("ids") or [])]
                keep_text = bool(payload.get("keep_text"))
                overwrite = bool(payload.get("overwrite"))
                ok, message = self.state.start(
                    tier, ids or None, keep_text=keep_text, overwrite=overwrite
                )
                return self.send_json({"ok": ok, "message": message}) if ok else self.error(message, 400)
            if path == "/api/stop":
                self.state.stop()
                return self.send_json({"ok": True})
            if path == "/api/page/save":
                data = self.body_json()
                pid = str(data.get("id") or "")
                raw_path = self.state.has(pid)
                if not raw_path:
                    return self.error("页面不存在", 404)
                text = str(data.get("text") if data.get("text") is not None else "")
                with self.state.lock:
                    self.state.edited[raw_path] = text
                    # 行数变了的话，超出的「已核对」行号就没意义了
                    bucket = self.state.acked.get(raw_path)
                    if bucket:
                        bucket &= set(range(1, len(text.split("\n")) + 1))
                        if not bucket:
                            self.state.acked.pop(raw_path, None)
                    self.state.bump()
                # 项目内自动保存：编辑内容立刻落盘到 texts/<id>.txt
                if self.state.project_slug:
                    try:
                        folder = PROJECTS_DIR / self.state.project_slug / "texts"
                        folder.mkdir(parents=True, exist_ok=True)
                        (folder / f"{pid}.txt").write_text(text, encoding="utf-8")
                    except OSError:
                        traceback.print_exc()
                    self.state.save_project(force=True)
                return self.send_json({"ok": True})
            if path == "/api/format/plan":
                data = self.body_json()
                pid = str(data.get("page") or data.get("id") or "")
                raw_path = self.state.has(pid)
                if not raw_path:
                    return self.error("页面不存在", 404)
                keys = data.get("rules")
                keys = [str(k) for k in keys] if isinstance(keys, list) else None
                with self.state.lock:
                    text = self.state.page_text(raw_path)
                result = format_scan(text, keys)
                return self.send_json(
                    {
                        "ok": True,
                        "rules": [
                            {"key": rule.key, "label": rule.label, "desc": rule.desc}
                            for rule in FORMAT_RULES
                        ],
                        "hits": result["hits"][:80],
                        "stats": result["stats"],
                    }
                )
            if path == "/api/format/apply":
                data = self.body_json()
                pid = str(data.get("page") or data.get("id") or "")
                raw_path = self.state.has(pid)
                if not raw_path:
                    return self.error("页面不存在", 404)
                keys = data.get("rules")
                keys = [str(k) for k in keys] if isinstance(keys, list) else None
                with self.state.lock:
                    text = self.state.page_text(raw_path)
                result = format_apply(text, keys)
                if not result["changed"]:
                    return self.send_json({"ok": True, "changed": 0})
                with self.state.lock:
                    self.state.edited[raw_path] = result["text"]
                    bucket = self.state.acked.get(raw_path)
                    if bucket:
                        bucket &= set(range(1, len(result["text"].split("\n")) + 1))
                        if not bucket:
                            self.state.acked.pop(raw_path, None)
                    self.state.bump()
                if self.state.project_slug:
                    try:
                        folder = PROJECTS_DIR / self.state.project_slug / "texts"
                        folder.mkdir(parents=True, exist_ok=True)
                        (folder / f"{pid}.txt").write_text(result["text"], encoding="utf-8")
                    except OSError:
                        traceback.print_exc()
                    self.state.save_project(force=True)
                return self.send_json(
                    {
                        "ok": True,
                        "changed": result["changed"],
                        "stats": result["stats"],
                        "text": result["text"],
                    }
                )
            if path == "/api/line/ack":
                data = self.body_json()
                pid = str(data.get("id") or "")
                lines = data.get("lines")
                if lines is None:
                    lines = [data.get("line")] if data.get("line") is not None else []
                acked = bool(data.get("acked", True))
                result = self.state.set_acked(pid, [int(n) for n in lines], acked)
                if result is None:
                    return self.error("页面不存在", 404)
                return self.send_json(result)
            if path == "/api/retry":
                data = self.body_json() if self.headers.get("Content-Length") else {}
                ids = [str(i) for i in (data.get("ids") or [])]
                keep_text = bool(data.get("keep_text"))
                overwrite = bool(data.get("overwrite"))
                ok, message = self.state.retry(
                    ids or None, keep_text=keep_text, overwrite=overwrite
                )
                return self.send_json({"ok": ok, "message": message, "total": self.state.total}) if ok else self.error(message, 400)
            if path == "/api/restore":
                restored = self.state.restore_removed()
                return self.send_json({"ok": True, "restored": restored})
            if path == "/api/project/adopt":
                name = str(self.body_json().get("name") or "")
                return self.send_json({"ok": True, "project": self.state.adopt_project(name)})
            if path == "/api/open-path":
                target = Path(str(self.body_json().get("path") or ""))
                if not target.exists():
                    return self.error("路径不存在", 404)
                try:
                    os.startfile(str(target if target.is_dir() else target.parent))  # type: ignore[attr-defined]
                except Exception:
                    traceback.print_exc()
                    return self.error("无法打开文件夹", 500)
                return self.send_json({"ok": True})
            if path == "/api/export":
                return self.handle_export()
            if path == "/api/relink":
                data = self.body_json()
                new_path = str(data.get("path") or "")
                ok, message = self.state.relink(str(data.get("id") or ""), new_path)
                if not ok:
                    return self.error(message, 400)
                # 换成真实图片后页 id 会变（id 由路径算），前端要换标签
                return self.send_json({"ok": True, "message": message, "id": page_id(new_path)})
            if path == "/api/page/new":
                data = self.body_json()
                kind = str(data.get("kind") or "text")
                chap = str(data.get("chap") or "")
                if kind == "blank":
                    row = self.state.new_blank_page(str(data.get("title") or ""), chap)
                else:
                    row = self.state.new_text_page(
                        str(data.get("title") or ""), str(data.get("text") or ""), chap
                    )
                if row is None:
                    return self.error("请先创建卷和章，草稿要挂在章下面", 400)
                return self.send_json({"ok": True, "page": row})
            if path == "/api/page/import":
                data = self.body_json()
                ok, message, row = self.state.import_text_file(
                    str(data.get("path") or ""), str(data.get("chap") or "")
                )
                return self.send_json({"ok": True, "draft": row}) if ok else self.error(message, 400)
            if path == "/api/page/rename":
                data = self.body_json()
                ok = self.state.rename_page(str(data.get("id") or ""), str(data.get("name") or ""))
                return self.send_json({"ok": True}) if ok else self.error("改名失败", 400)
            if path == "/api/pages/outline":
                data = self.body_json()
                titles = [str(t).strip() for t in (data.get("titles") or []) if str(t).strip()]
                chap = str(data.get("chap") or "")
                src = str(data.get("path") or "")
                if src and not titles:
                    ok, message, lines = self.state.read_outline(src)
                    if not ok:
                        return self.error(message, 400)
                    if data.get("preview"):
                        return self.send_json({"ok": True, "titles": lines, "mode": "preview"})
                    titles = lines
                if not titles:
                    return self.error("这个文件里没有可用的标题行", 400)
                rows = self.state.create_text_pages(titles, chap)
                return self.send_json({"ok": True, "created": len(rows), "pages": rows, "mode": "titles"})
            if path == "/api/pages/move":
                data = self.body_json()
                ids = [str(i) for i in (data.get("ids") or [])]
                moved = self.state.move_pages(ids, str(data.get("chap") or ""))
                return self.send_json({"ok": True, "moved": moved})
            if path == "/api/volume/new":
                vol = self.state.add_volume(str(self.body_json().get("title") or ""))
                return self.send_json({"ok": True, "volume": vol})
            if path == "/api/volume/rename":
                data = self.body_json()
                ok = self.state.rename_volume(str(data.get("id") or ""), str(data.get("title") or ""))
                return self.send_json({"ok": True}) if ok else self.error("改名失败", 400)
            if path == "/api/volume/delete":
                ok, message = self.state.delete_volume(str(self.body_json().get("id") or ""))
                return self.send_json({"ok": True}) if ok else self.error(message, 400)
            if path == "/api/chapter/new":
                data = self.body_json()
                chap = self.state.add_chapter(
                    str(data.get("vol") or ""), str(data.get("title") or "")
                )
                return self.send_json({"ok": True, "chapter": chap}) if chap else self.error("卷不存在", 400)
            if path == "/api/chapter/rename":
                data = self.body_json()
                ok = self.state.rename_chapter(str(data.get("id") or ""), str(data.get("title") or ""))
                return self.send_json({"ok": True}) if ok else self.error("改名失败", 400)
            if path == "/api/chapter/delete":
                data = self.body_json()
                ok, message = self.state.delete_chapter(
                    str(data.get("id") or ""), force=bool(data.get("force"))
                )
                return self.send_json({"ok": True}) if ok else self.error(message, 400)
            if path == "/api/export/build":
                data = self.body_json()
                result = self.state.export_build(
                    scope=str(data.get("scope") or "all"),
                    ids=[str(i) for i in (data.get("ids") or [])],
                    sep=str(data.get("sep") or "blank"),
                    marks=bool(data.get("marks")),
                    target_dir=str(data.get("dir") or "") or None,
                    merge=bool(data.get("merge")),
                    filename=str(data.get("name") or ""),
                )
                if not result.get("ok"):
                    return self.error(result.get("error") or "导出失败", 400)
                return self.send_json(result)
            if path == "/api/draft/undo":
                data = self.body_json()
                ok, message = self.state.undo_import(
                    [str(i) for i in (data.get("pageIds") or [])],
                    [str(i) for i in (data.get("draftIds") or [])],
                )
                if not ok:
                    return self.error(message, 400)
                return self.send_json({"ok": True, "message": message})
            if path == "/api/draft/import":
                data = self.body_json()
                ok, message, rows = self.state.import_to_drafts(
                    [str(i) for i in (data.get("ids") or [])],
                    str(data.get("chap") or ""),
                    mode=str(data.get("mode") or "each"),
                    draft_id=str(data.get("draft") or ""),
                    title=str(data.get("title") or ""),
                    keep_image=bool(data.get("keep_image", True)),
                )
                if not ok:
                    return self.error(message, 400)
                return self.send_json({"ok": True, "drafts": rows})
            if path == "/api/draft/new":
                data = self.body_json()
                entry = self.state.new_draft(
                    str(data.get("chap") or ""),
                    str(data.get("title") or ""),
                    str(data.get("text") or ""),
                )
                if entry is None:
                    return self.error("章不存在", 400)
                return self.send_json({"ok": True, "draft": entry})
            if path == "/api/draft/save":
                data = self.body_json()
                ok = self.state.save_draft(str(data.get("id") or ""), str(data.get("text") or ""))
                return self.send_json({"ok": True}) if ok else self.error("稿不存在", 404)
            if path == "/api/draft/duplicate":
                entry = self.state.duplicate_draft(str(self.body_json().get("id") or ""))
                return self.send_json({"ok": True, "draft": entry}) if entry else self.error("稿不存在", 404)
            if path == "/api/draft/current":
                ok = self.state.set_current_draft(str(self.body_json().get("id") or ""))
                return self.send_json({"ok": True}) if ok else self.error("设置失败", 400)
            if path == "/api/draft/final":
                ok = self.state.set_final_draft(str(self.body_json().get("id") or ""))
                return self.send_json({"ok": True}) if ok else self.error("设置失败", 400)
            if path == "/api/draft/rename":
                data = self.body_json()
                ok = self.state.rename_draft(str(data.get("id") or ""), str(data.get("title") or ""))
                return self.send_json({"ok": True}) if ok else self.error("改名失败", 400)
            if path == "/api/draft/delete":
                ok = self.state.delete_draft(str(self.body_json().get("id") or ""))
                return self.send_json({"ok": True}) if ok else self.error("删除失败", 400)
            if path == "/api/outline/add":
                data = self.body_json()
                idx = data.get("index")
                tree = self.state.outline_add(
                    str(data.get("parent") or ""),
                    -1 if idx is None else int(idx),
                    str(data.get("title") or ""),
                )
                return self.send_json({"ok": True, "outline": tree})
            if path == "/api/outline/rename":
                data = self.body_json()
                tree = self.state.outline_rename(str(data.get("id") or ""), str(data.get("title") or ""))
                return self.send_json({"ok": True, "outline": tree})
            if path == "/api/outline/delete":
                tree = self.state.outline_delete(str(self.body_json().get("id") or ""))
                return self.send_json({"ok": True, "outline": tree})
            if path == "/api/outline/move":
                data = self.body_json()
                idx = data.get("index")
                tree = self.state.outline_move(
                    str(data.get("id") or ""),
                    str(data.get("parent") or ""),
                    -1 if idx is None else int(idx),
                )
                return self.send_json({"ok": True, "outline": tree})
            if path == "/api/outline/collapse":
                data = self.body_json()
                tree = self.state.outline_collapse(
                    str(data.get("id") or ""), bool(data.get("collapsed"))
                )
                return self.send_json({"ok": True, "outline": tree})
            if path == "/api/outline/block":
                data = self.body_json()
                tree = self.state.outline_block(str(data.get("id") or ""), str(data.get("text") or ""))
                return self.send_json({"ok": True, "outline": tree})
            if path == "/api/migrate/run":
                payload = self.body_json()
                wanted = [str(x) for x in (payload.get("slugs") or [])]
                if not wanted:
                    self.error("没有选中项目", 400)
                    return
                current = self.state.project_slug
                results = []
                for slug in wanted:
                    if slug == current:
                        results.append({"slug": slug, "ok": False, "log": ["项目正在打开，请先关闭再迁移"]})
                        continue
                    folder = PROJECTS_DIR / slug
                    if not (folder / "project.json").exists():
                        results.append({"slug": slug, "ok": False, "log": ["项目不存在"]})
                        continue
                    try:
                        log = model_v5.migrate_file(folder, apply=True)
                        results.append({"slug": slug, "ok": True, "log": log})
                    except Exception as exc:  # noqa: BLE001
                        traceback.print_exc()
                        results.append({"slug": slug, "ok": False, "log": [str(exc)]})
                self.send_json({"ok": True, "results": results, "items": scan_legacy_projects()})
                return
            if path == "/api/outline/bind":
                data = self.body_json()
                ok, msg, tree = self.state.outline_bind(
                    str(data.get("node") or ""), str(data.get("chap") or "")
                )
                if not ok:
                    return self.error(msg or "绑定失败", 400)
                return self.send_json({"ok": True, "outline": tree})
            if path == "/api/outline/unbind":
                data = self.body_json()
                tree = self.state.outline_unbind(str(data.get("node") or ""), str(data.get("chap") or ""))
                return self.send_json({"ok": True, "outline": tree})
            if path == "/api/outline/reset":
                return self.send_json({"ok": True, "outline": self.state.outline_reset()})
            if path == "/api/outline/attach":
                data = self.body_json()
                return self.send_json(
                    {"ok": True, "outline": self.state.outline_attach(str(data.get("node") or ""), str(data.get("name") or ""))}
                )
            if path == "/api/outline/detach":
                data = self.body_json()
                return self.send_json({"ok": True, "outline": self.state.outline_detach(str(data.get("node") or ""))})
            if path == "/api/outline/positions":
                data = self.body_json()
                return self.send_json({"ok": True, "outline": self.state.outline_set_positions(data.get("items") or [])})
            if path == "/api/outline/layout-reset":
                return self.send_json({"ok": True, "outline": self.state.outline_clear_positions()})
            if path == "/api/asset/meta":
                data = self.body_json()
                name = str(data.get("name") or "")
                chap = data.get("chap")
                ok = self.state.set_asset_meta(
                    name,
                    role=str(data.get("role") or ""),
                    chap=None if chap is None else str(chap),
                )
                if not ok:
                    return self.error("设置失败：文件或章节不存在", 400)
                return self.send_json({"ok": True, "items": self.state.list_assets()})
            if path == "/api/assets/add":
                paths = [str(p) for p in (self.body_json().get("paths") or []) if str(p).strip()]
                added, skipped, names = self.state.add_assets(paths)
                return self.send_json({"ok": True, "added": added, "skipped": skipped, "names": names, "items": self.state.list_assets()})
            if path == "/api/asset/new":
                data = self.body_json()
                ok, message, name = self.state.new_asset(str(data.get("title") or ""), str(data.get("kind") or "note"))
                if not ok:
                    return self.error(message, 400)
                return self.send_json({"ok": True, "name": name, "items": self.state.list_assets()})
            if path == "/api/batch/rename":
                data = self.body_json()
                ok = self.state.rename_batch(str(data.get("id") or ""), str(data.get("title") or ""))
                return self.send_json({"ok": True, "batches": self.state.batch_list()}) if ok else self.error("批次不存在或名字为空", 400)
            if path == "/api/asset/rename":
                data = self.body_json()
                ok, message, name = self.state.rename_asset(
                    str(data.get("name") or ""), str(data.get("new") or "")
                )
                if not ok:
                    return self.error(message, 400)
                return self.send_json({"ok": True, "name": name, "items": self.state.list_assets()})
            if path == "/api/asset/delete":
                ok, message = self.state.delete_asset(str(self.body_json().get("name") or ""))
                if not ok:
                    return self.error(message, 400)
                return self.send_json({"ok": True, "items": self.state.list_assets()})
            if path == "/api/assets/open":
                target = self.state.asset_path(str(self.body_json().get("name") or ""))
                if target is None:
                    return self.error("资料不存在", 404)
                try:
                    os.startfile(str(target))
                except OSError as exc:
                    return self.error(f"打不开：{exc}")
                return self.send_json({"ok": True})
            if path == "/api/projects":
                return self.send_json({"items": list_projects(), "current": self.state.project_info()})
            if path == "/api/project/new":
                data = self.body_json()
                paths = [str(p) for p in (data.get("paths") or []) if str(p).strip()]
                info = self.state.new_project(str(data.get("name") or ""), paths)
                if info:
                    self.state.save_project(force=True)
                return self.send_json({"ok": True, "project": info})
            if path == "/api/project/open":
                ok, message = self.state.open_project(str(self.body_json().get("slug") or ""))
                return self.send_json({"ok": True, "project": self.state.project_info()}) if ok else self.error(message, 400)
            if path == "/api/project/close":
                self.state.close_project()
                return self.send_json({"ok": True})
            if path == "/api/project/rename":
                ok = self.state.rename_project(str(self.body_json().get("name") or ""))
                return self.send_json({"ok": True, "project": self.state.project_info()}) if ok else self.error("改名失败")
            if path == "/api/project/delete":
                slug = str(self.body_json().get("slug") or "")
                if not slug:
                    return self.error("缺少 slug")
                return self.send_json({"ok": self.state.delete_project(slug)})
            if path == "/api/project/merge":
                data = self.body_json()
                self.state.set_merge(
                    str(data.get("sep") or "blank"),
                    bool(data.get("marks")),
                )
                return self.send_json({"ok": True, "project": self.state.project_info()})
            if path == "/api/merge/export":
                data = self.body_json()
                try:
                    target = self.state.export_merge(
                        str(data.get("dir") or "") or None,
                        str(data.get("name") or "") or None,
                        str(data.get("sep") or "blank"),
                        bool(data.get("marks")),
                    )
                except OSError as exc:
                    return self.error(f"写入失败：{exc}")
                return self.send_json({"ok": True, "path": target})
            if path == "/api/reorder":
                ids = [str(i) for i in (self.body_json().get("ids") or [])]
                changed = self.state.reorder(ids)
                return self.send_json({"ok": True, "changed": changed})
            if path == "/api/rules":
                payload = self.body_json()
                with self.state.lock:
                    self.state.settings["rules"] = _clean_rules(payload.get("rules"))
                    save_settings(self.state.settings)
                    rules = list(self.state.settings["rules"])
                return self.send_json({"ok": True, "rules": rules})
            if path == "/api/rules/apply":
                pages, hits = self.state.apply_rules_all()
                return self.send_json({"ok": True, "pages": pages, "hits": hits})
            if path == "/api/preprocess/apply":
                payload = self.body_json()
                keep_text = payload.get("keep_text")
                keep_text = True if keep_text is None else bool(keep_text)
                ok, message = self.state.reapply_preprocess(payload.get("ids") or None, keep_text)
                if not ok:
                    return self.error(message, 400)
                return self.send_json({"ok": True, "total": self.state.total})
            if path == "/api/settings":
                data = self.body_json()
                with self.state.lock:
                    for key, value in data.items():
                        if key in DEFAULT_SETTINGS:
                            self.state.settings[key] = value
                    if self.state.settings.get("tier") in TIERS:
                        self.state.tier = self.state.settings["tier"]
                    # 预处理/规则一变，缩略图与"框是否过时"的缓存都必须失效
                    self.state.thumb_cache.clear()
                    self.state.stale_cache.clear()
                    save_settings(self.state.settings)
                return self.send_json({"ok": True, "settings": self.state.settings})
        except Exception:
            traceback.print_exc()
            return self.error("服务器内部错误", 500)
        return self.error("未知路径", 404)

    # ---- 静态与二进制
    def serve_static(self, rel: str) -> None:
        target = (WEB_DIR / rel).resolve()
        try:
            target.relative_to(WEB_DIR)
        except ValueError:
            return self.error("非法路径", 403)
        if not target.is_file():
            return self.error("文件不存在", 404)
        data = target.read_bytes()
        mime = MIME.get(target.suffix.lower(), "application/octet-stream")
        self.send_bytes(data, mime, cache="no-cache")

    def send_image(self, pid: str, thumb: bool, size: int = 96, raw: bool = False) -> None:
        path = self.state.has(pid)
        if not path:
            return self.error("图片不存在", 404)
        if self.state.kind_of(path) != "image":
            return self.error("这一页没有图片", 404)
        # R1/R4：显示默认用派生图（和识别输入同一张，框才对得上）；
        # ?raw=1 只给「查看原图」，此时前端要关掉叠加框。
        source = path
        if not raw:
            options = self.state.preprocess_options()
            if any(options.values()):
                source = prepare_image(path, options)
        if thumb:
            cache = self.state.thumb_cache
            key = f"{pid}_{size}_{'raw' if raw else 'prep'}"
            if key in cache:
                return self.send_bytes(cache[key], "image/jpeg", "max-age=600")
            try:
                from PIL import Image

                with Image.open(source) as img:
                    img = img.convert("RGB")
                    img.thumbnail((size, size), Image.LANCZOS)
                    buffer = io.BytesIO()
                    img.save(buffer, "JPEG", quality=82)
                    data = buffer.getvalue()
            except Exception:
                return self.send_image(pid, thumb=False)
            cache[key] = data
            if len(cache) > 300:
                cache.pop(next(iter(cache)))
            return self.send_bytes(data, "image/jpeg", "max-age=600")
        try:
            data = Path(source).read_bytes()
        except OSError:
            return self.error("读取图片失败", 404)
        mime = IMAGE_MIME.get(Path(source).suffix.lower(), "application/octet-stream")
        self.send_bytes(data, mime, "max-age=3600")

    # ---- 上传
    def handle_upload(self) -> None:
        name = urllib.parse.unquote(self.query().get("name") or "upload.png")
        name = re.sub(r"[\\/:*?\"<>|]", "_", name).strip() or "upload.png"
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return self.error("空文件")
        if length > MAX_UPLOAD:
            return self.error("文件超过 50MB", 413)
        data = self._read_body()
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        target = UPLOAD_DIR / f"{uuid.uuid4().hex[:8]}_{name}"
        target.write_bytes(data)
        added, _ = self.state.add([str(target)])
        self.send_json({"ok": added > 0, "path": str(target)})

    # ---- 导出
    def handle_export(self) -> None:
        data = self.body_json()
        out_dir = str(data.get("dir") or self.state.settings.get("export_dir") or "")
        if not out_dir:
            return self.error("请先选择导出目录")
        scope = str(data.get("scope") or "all")
        ids = [str(i) for i in (data.get("ids") or [])]
        merge = bool(data.get("merge"))
        with self.state.lock:
            order = list(self.state.order)
        if scope == "selected":
            wanted = set(ids)
        elif scope == "current":
            wanted = set(ids[:1]) or ({page_id(self.state.current)} if self.state.current else set())
        else:
            wanted = set()
        with self.state.lock:
            pages = [self.state.pages[p] for p in order if not wanted or page_id(p) in wanted]
            edited = dict(self.state.edited)
        if not pages:
            return self.error("没有可导出的页")
        written = write_outputs(pages, out_dir, edited)
        merged_file = ""
        if merge and len(pages) > 1:
            merge_cfg = (self.state.project or {}).get("merge") or {}
            sep = str(data.get("sep") or merge_cfg.get("sep") or "blank")
            marks = bool(data.get("marks")) if "marks" in data else bool(merge_cfg.get("marks"))
            try:
                merged_file = self.state.export_merge(
                    out_dir,
                    str(data.get("name") or ""),
                    sep,
                    marks,
                    [page_id(page.path) for page in pages],
                )
            except Exception:
                traceback.print_exc()
        self.state.log("info", f"已导出 {len(pages)} 页到 {out_dir}")
        self.send_json(
            {"ok": True, "dir": out_dir, "files": written, "pages": len(pages), "merged": merged_file}
        )


def scan_legacy_projects() -> list[dict]:
    """列出 schema < 5 的项目（旧结构），供迁移向导使用。"""
    items: list[dict] = []
    if not PROJECTS_DIR.exists():
        return items
    for pj in sorted(PROJECTS_DIR.glob("*/project.json")):
        try:
            data = json.loads(pj.read_text(encoding="utf-8"))
        except Exception:
            continue
        schema = int(data.get("schema") or 1)
        if schema >= PROJECT_SCHEMA:
            continue
        pages = data.get("pages") or []
        items.append(
            {
                "slug": pj.parent.name,
                "name": data.get("name") or pj.parent.name,
                "schema": schema,
                "pages": len(pages),
                "drafts": sum(1 for p in pages if isinstance(p, dict) and p.get("kind") == "text"),
                "updated": data.get("updated") or "",
                "mtime": pj.stat().st_mtime,
            }
        )
    items.sort(key=lambda it: -it["mtime"])
    return items


def start_server(port: int | None = None, state: AppState | None = None) -> tuple[OcrServer, int]:
    prepare_storage()
    state = state or AppState()
    candidates = [port] if port else list(range(DEFAULT_PORT, DEFAULT_PORT + PORT_SPAN))
    last_error: Exception | None = None
    for candidate in candidates:
        try:
            httpd = OcrServer(("127.0.0.1", candidate), Handler)
            httpd.state = state
            return httpd, candidate
        except OSError as exc:
            last_error = exc
            continue
    raise RuntimeError(f"无法绑定端口: {last_error}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--no-window", action="store_true")
    args = parser.parse_args()
    httpd, port = start_server(args.port or None)
    print(f"LocalOCR server on http://127.0.0.1:{port}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
