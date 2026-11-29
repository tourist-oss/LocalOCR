"""专名基准（canon）：人物 / 设定的标准写法与一致性检查。

基准文件放在项目里，纯 Markdown，作者自己维护：

``projects/<项目>/canon/人物.md``::

    # 人物
    ## 主要
    - 阳伊（别名：阳伊伊、伊伊）
    - 露依
    ## 配角
    - 夏琦艳

``projects/<项目>/canon/设定.md``::

    # 设定
    ## 地点
    - 第四班
    - 校门口

检查只做一件事：正文里出现了**和基准名字形近或同音、但又不一样**的串，
就标出来「可能是写错了」，并给出基准写法。绝不自动改。

没有基准文件时 :meth:`has_base` 为 False，前端据此提示「先写基准」而不是硬猜。
"""

from __future__ import annotations

import re
import threading
from pathlib import Path

CANON_DIR = "canon"
PERSON_FILE = "人物.md"
SETTING_FILE = "设定.md"
MIN_NAME_LEN = 2
MAX_NAME_LEN = 6

# 「- 阳伊（别名：阳伊伊、伊伊）」/「* 露依」/「+ 夏琦艳」
_ITEM = re.compile(r"^\s*[-*+]\s+(.+?)\s*$")
_ALIAS = re.compile(r"[（(]\s*别名\s*[：:]\s*([^）)]+)[）)]")


def _strip_comment(text: str) -> str:
    for mark in ("<!--", "//"):
        if text.startswith(mark):
            return ""
    return text


class Canon:
    """人物/设定基准的读写与一致性检查（线程安全，按文件 mtime 失效）。"""

    def __init__(self, root: Path, project: Path | None = None) -> None:
        self.root = Path(root)
        self._lock = threading.RLock()
        self._project: Path | None = None
        self._names: list[dict] = []
        self._stamp: tuple[float, float] | None = None
        self.set_project(project)

    # ------------------------------------------------------------ 路径
    def set_project(self, project: Path | None) -> None:
        with self._lock:
            self._project = Path(project) if project else None
            self._names = []
            self._stamp = None

    @property
    def dir(self) -> Path | None:
        return (self._project / CANON_DIR) if self._project else None

    def file_for(self, kind: str) -> Path | None:
        if not self.dir:
            return None
        return self.dir / (PERSON_FILE if kind == "person" else SETTING_FILE)

    # ------------------------------------------------------------ 读写
    def _read(self, kind: str) -> list[dict]:
        path = self.file_for(kind)
        out: list[dict] = []
        if not path or not path.exists():
            return out
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except OSError:
            return out
        for line in lines:
            line = _strip_comment(line.strip())
            if not line or line.startswith("#"):
                continue
            matched = _ITEM.match(line)
            if not matched:
                continue
            body = matched.group(1).strip()
            aliases: list[str] = []
            alias_match = _ALIAS.search(body)
            if alias_match:
                aliases = [a.strip() for a in re.split(r"[、,，/]", alias_match.group(1)) if a.strip()]
                body = _ALIAS.sub("", body).strip()
            if not (MIN_NAME_LEN <= len(body) <= MAX_NAME_LEN):
                continue
            out.append({"name": body, "aliases": aliases, "kind": kind})
        return out

    def reload(self) -> None:
        with self._lock:
            names = self._read("person") + self._read("setting")
            self._names = names
            self._stamp = self._stamps()

    def _stamps(self) -> tuple[float, float]:
        out = []
        for kind in ("person", "setting"):
            path = self.file_for(kind)
            out.append(path.stat().st_mtime if path and path.exists() else 0.0)
        return (out[0], out[1])

    def maybe_reload(self) -> None:
        if self._stamp != self._stamps():
            self.reload()

    # ------------------------------------------------------------ 查询
    def has_base(self) -> bool:
        """基准目录里有文件就算有基准（哪怕是空的，也说明作者开始写了）。"""
        if not self.dir:
            return False
        return any((self.dir / name).exists() for name in (PERSON_FILE, SETTING_FILE))

    def names(self) -> list[dict]:
        self.maybe_reload()
        return list(self._names)

    def stats(self) -> dict:
        self.maybe_reload()
        person = sum(1 for item in self._names if item["kind"] == "person")
        setting = len(self._names) - person
        return {
            "has_base": self.has_base(),
            "person": person,
            "setting": setting,
            "dir": str(self.dir) if self.dir else "",
        }

    def read_file(self, kind: str) -> str:
        path = self.file_for(kind)
        if not path or not path.exists():
            return ""
        try:
            return path.read_text(encoding="utf-8")
        except OSError:
            return ""

    def write_file(self, kind: str, content: str) -> None:
        path = self.file_for(kind)
        if not path:
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        text = content.replace("\r\n", "\n").replace("\r", "\n")
        if text and not text.endswith("\n"):
            text += "\n"
        path.write_text(text, encoding="utf-8", newline="\n")
        self.reload()

    # ------------------------------------------------------------ 检查
    def _variants(self, name: str, conf) -> list[str]:
        """名字的「错一位」形近/同音变体（不含原名与已登记别名）。"""
        out: set[str] = set()
        if conf is None:
            return []
        for pos, ch in enumerate(name):
            for other in conf.similar_chars(ch):
                if other == ch:
                    continue
                out.add(name[:pos] + other + name[pos + 1 :])
        out.discard(name)
        return sorted(out)

    def check(self, text: str, conf=None, expect_counts: bool = True) -> list[dict]:
        """找出正文里「像基准名但写错了」的串。

        返回 ``[{line, start, end, word, expect, kind}]``，``word`` 是正文里的写法，
        ``expect`` 是基准写法。只报**出现 ≥2 次**的变体（一次性出现多半是别的词），
        除非 ``expect_counts`` 为 False。
        """
        self.maybe_reload()
        if not self._names or not text:
            return []
        allowed: set[str] = set()
        for item in self._names:
            allowed.add(item["name"])
            allowed.update(item["aliases"])
        found: dict[str, dict] = {}
        for item in self._names:
            for variant in self._variants(item["name"], conf):
                if variant in allowed:
                    continue
                key = variant + "#" + item["name"]
                start = text.find(variant)
                while start >= 0:
                    line = text.count("\n", 0, start) + 1
                    line_start = text.rfind("\n", 0, start) + 1
                    spot = {
                        "line": line,
                        "start": start - line_start,
                        "end": start - line_start + len(variant),
                    }
                    bucket = found.get(key)
                    if bucket is None:
                        bucket = {
                            "word": variant,
                            "expect": item["name"],
                            "kind": item["kind"],
                            "spots": [],
                        }
                        found[key] = bucket
                    bucket["spots"].append(spot)
                    start = text.find(variant, start + 1)
        rows: list[dict] = []
        for bucket in found.values():
            total = len(bucket["spots"])
            if expect_counts and total < 2:
                continue
            for spot in bucket["spots"]:
                rows.append(
                    {
                        "line": spot["line"],
                        "start": spot["start"],
                        "end": spot["end"],
                        "word": bucket["word"],
                        "expect": bucket["expect"],
                        "kind": bucket["kind"],
                        "count": 1,
                        "total": total,
                    }
                )
        rows.sort(key=lambda row: (row["line"], row["start"]))
        return rows
