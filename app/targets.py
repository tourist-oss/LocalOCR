"""人工复核靶点：数字日期、生僻字、风格化写法。

这三类地方程序判断不了对错（一个数字 OCR 成另一个数字，字形上也说得通），
所以只标出来，让人自己看一眼。不做任何替换。
"""

from __future__ import annotations

import re
from pathlib import Path

DATA_DIR_NAME = "data"
DICT_DIR_NAME = "dict"
COMMON_CHAR_FILE = "common_char_set.txt"

MAX_TARGETS = 40
"""一页最多列这么多，再多就成噪声了。"""

DIGIT_PATTERNS: list[tuple[str, str]] = [
    (r"\d{2,4}\s*年", "年份"),
    (r"\d{1,2}\s*月\s*\d{1,2}\s*[日号]", "日期"),
    (r"\d{1,2}\s*[点時时]\s*\d{0,2}\s*分?", "时刻"),
    (r"\d{1,2}\s*[:：]\s*\d{2}", "时刻"),
    (r"第\s*\d+\s*[章节回卷页班]", "编号"),
    (r"\d+(?:\.\d+)?\s*[%％]", "百分比"),
    (r"\d+\s*[-—~～]\s*\d+", "范围"),
]

STYLE_PATTERNS: list[tuple[str, str]] = [
    (r"[~～]{1,}", "波浪号"),
    (r"…{2,}", "省略号"),
    (r"[!！]{2,}", "叠感叹号"),
    (r"[?？]{2,}", "叠问号"),
    (r"[—–]{2,}", "长破折号"),
]


def _reason_for_digit(label: str) -> str:
    return f"{label}：数字容易认错，逐字核对"


def _reason_for_style(label: str) -> str:
    return f"风格化写法（{label}）：拿不准是错还是风格，保留为妙"


class Targets:
    """扫描人工复核靶点。

    ``scan(text, canon_names)`` 返回 ``[{line, start, end, word, kind, reason}]``，
    ``kind`` 取 ``digit`` / ``rare`` / ``style``。
    """

    def __init__(self, root: Path, common_path: Path | None = None) -> None:
        self.root = Path(root)
        self.dict_dir = self.root / DATA_DIR_NAME / DICT_DIR_NAME
        self.common_path = Path(common_path) if common_path else self.dict_dir / COMMON_CHAR_FILE
        self._common: set[str] | None = None
        self._digit = [(re.compile(p), label) for p, label in DIGIT_PATTERNS]
        self._style = [(re.compile(p), label) for p, label in STYLE_PATTERNS]

    def _common_chars(self) -> set[str]:
        if self._common is None:
            chars: set[str] = set()
            try:
                for line in self.common_path.read_text(encoding="utf-8").splitlines():
                    word = line.strip()
                    if word:
                        chars.update(word)
            except OSError:
                chars = set()
            self._common = chars
        return self._common

    def has_common(self) -> bool:
        return bool(self._common_chars())

    def scan(self, text: str, canon_names: tuple[str, ...] | list[str] = ()) -> list[dict]:
        if not text:
            return []
        rows: list[dict] = []
        names = [name for name in canon_names if name]

        for line_no, line in enumerate(text.split("\n"), 1):
            seen: set[tuple[int, int]] = set()

            for pattern, label in self._digit:
                for match in pattern.finditer(line):
                    start, end = match.span()
                    if end <= start or (start, end) in seen:
                        continue
                    seen.add((start, end))
                    rows.append(
                        {
                            "line": line_no,
                            "start": start,
                            "end": end,
                            "word": match.group(0),
                            "kind": "digit",
                            "reason": _reason_for_digit(label),
                        }
                    )

            for pattern, label in self._style:
                for match in pattern.finditer(line):
                    start, end = match.span()
                    if end <= start or (start, end) in seen:
                        continue
                    seen.add((start, end))
                    rows.append(
                        {
                            "line": line_no,
                            "start": start,
                            "end": end,
                            "word": match.group(0),
                            "kind": "style",
                            "reason": _reason_for_style(label),
                        }
                    )

            common = self._common_chars()
            if common and names:
                for name in names:
                    if all(ch in common for ch in name):
                        continue
                    for match in re.finditer(re.escape(name), line):
                        start, end = match.span()
                        if (start, end) in seen:
                            continue
                        seen.add((start, end))
                        rows.append(
                            {
                                "line": line_no,
                                "start": start,
                                "end": end,
                                "word": name,
                                "kind": "rare",
                                "reason": "含生僻字：对照基准或原图确认",
                            }
                        )

        rows.sort(key=lambda row: (row["line"], row["start"]))
        return rows[:MAX_TARGETS]
