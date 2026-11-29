"""形近字 / 同音字判定（OCR 错字的两种主要成因）。

数据来自 ``data\\dict``：

* ``same_pinyin.txt``：``汉字  同音同调字  同音异调字``
* ``same_stroke.txt``：按笔形聚类的一组组形近字（``龙 拢 笼 庞 宠 茏 垄``）
* ``stroke.txt``：``汉字<TAB>笔顺串``（``一 h``，h横 z折 p撇），用来算更细的相似度

用法只有两个：

* :meth:`similar_chars` —— 查「这个字的同音字 / 形近字」，用于扩大候选的搜索范围
  （OCR 常把首字也认错，只按首字分桶会漏）
* :meth:`score` —— 给「词 A → 词 B」打分（0~1），用来排序候选：
  形近 > 同音 > 只是编辑距离凑巧

注意这只是**证据**，不是判定：中文同音字极多，「同音」绝不等于「该改」。
"""

from __future__ import annotations

import difflib
import threading
from pathlib import Path

PINYIN_FILE = "same_pinyin.txt"
STROKE_GROUP_FILE = "same_stroke.txt"
STROKE_FILE = "stroke.txt"
COMMON_CHAR_FILE = "common_char_set.txt"

STROKE_MIN_SIMILARITY = 0.8  # 笔顺相似度到这个程度就当成形近字


def _read_lines(path: Path) -> list[list[str]]:
    rows: list[list[str]] = []
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return rows
    for raw in text.splitlines():
        line = raw.rstrip("\n")
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        rows.append(line.split("\t") if "\t" in line else line.split())
    return rows


class Confusion:
    """形近 / 同音字表，懒加载，线程安全。"""

    def __init__(self, dict_dir: Path) -> None:
        self.dict_dir = Path(dict_dir)
        self.common_path = self.dict_dir / COMMON_CHAR_FILE
        self._lock = threading.RLock()
        self._pinyin: dict[str, set[str]] | None = None
        self._groups: dict[str, set[str]] | None = None   # 笔形聚类
        self._strokes: dict[str, str] | None = None
        self._sim_cache: dict[tuple[str, str], float] = {}

    # ------------------------------------------------------------ 数据
    def _load(self) -> None:
        if self._pinyin is not None:
            return
        with self._lock:
            if self._pinyin is not None:
                return
            pinyin: dict[str, set[str]] = {}
            for row in _read_lines(self.dict_dir / PINYIN_FILE):
                if len(row) < 2:
                    continue
                head = row[0].strip()
                if not head:
                    continue
                mates: set[str] = pinyin.setdefault(head, set())
                for col in row[1:]:
                    for ch in col:
                        if ch.strip() and ch != head:
                            mates.add(ch)
                # 反向也记一份：同音是双向的
                for ch in mates:
                    pinyin.setdefault(ch, set()).add(head)
            groups: dict[str, set[str]] = {}
            for row in _read_lines(self.dict_dir / STROKE_GROUP_FILE):
                chars = [ch for ch in "".join(row) if ch.strip()]
                for ch in chars:
                    groups.setdefault(ch, set()).update(c for c in chars if c != ch)
            strokes: dict[str, str] = {}
            for row in _read_lines(self.dict_dir / STROKE_FILE):
                if len(row) < 2:
                    continue
                word = row[0].strip()
                if len(word) == 1:
                    strokes[word] = row[1].strip().lower()
            self._pinyin = pinyin
            self._groups = groups
            self._strokes = strokes

    def _stroke_similarity(self, a: str, b: str) -> float:
        self._load()
        if a == b:
            return 1.0
        key = (a, b) if a <= b else (b, a)
        cached = self._sim_cache.get(key)
        if cached is not None:
            return cached
        sa = (self._strokes or {}).get(a, "")
        sb = (self._strokes or {}).get(b, "")
        if not sa or not sb:
            score = 0.0
        else:
            score = difflib.SequenceMatcher(None, sa, sb).ratio()
        if len(self._sim_cache) > 200000:
            self._sim_cache.clear()
        self._sim_cache[key] = score
        return score

    # ------------------------------------------------------------ 查询
    def same_pinyin(self, a: str, b: str) -> bool:
        self._load()
        return b in (self._pinyin or {}).get(a, ())

    def near_stroke(self, a: str, b: str) -> bool:
        if a == b:
            return False
        self._load()
        if b in (self._groups or {}).get(a, ()):
            return True
        return self._stroke_similarity(a, b) >= STROKE_MIN_SIMILARITY

    def _common_chars(self) -> list[str]:
        """常用字表（笔顺相似度兜底搜索用）。"""
        self._load()
        if not hasattr(self, "_common"):
            self._common: list[str] = []
            if self.common_path.exists():
                try:
                    self._common = [
                        line.strip()
                        for line in self.common_path.read_text(encoding="utf-8").splitlines()
                        if len(line.strip()) == 1
                    ]
                except OSError:
                    self._common = []
        return self._common

    def _stroke_neighbours(self, ch: str) -> set[str]:
        """笔顺相似度 ≥ 阈值 的字（同组表里没有、但笔形接近，如「己/已」）。"""
        if not hasattr(self, "_near_cache"):
            self._near_cache: dict[str, set[str]] = {}
        cached = self._near_cache.get(ch)
        if cached is not None:
            return cached
        out: set[str] = set()
        for cand in self._common_chars():
            if cand == ch:
                continue
            if self._stroke_similarity(ch, cand) >= STROKE_MIN_SIMILARITY:
                out.add(cand)
        self._near_cache[ch] = out
        return out

    def strong_near(self, a: str, b: str) -> bool:
        """强证据：同音，或同一笔形组且笔顺确实接近，或笔顺几乎同形。

        阈值是量出来的（见 `_eval_suggest_quality.py`）：
        「己/已」「末/未」=1.0、「睛/晴」=0.96 该留；「休/体」=0.92、「袭/袋」=0.82、
        「来/采」=0.8 全是假对齐，一律挡掉。所以纯笔顺要 ≥0.95；
        同笔形组还要 0.5 以上（「毯/毛」正好卡在 0.5，属于组内但笔形差很远）。
        """
        if a == b:
            return True
        try:
            if self.same_pinyin(a, b):
                return True
        except Exception:
            pass
        try:
            groups = self._groups
            group = groups.get(a) if groups else None
            if group and b in group:
                return self._stroke_similarity(a, b) > 0.5
        except Exception:
            pass
        try:
            if abs(len(a) - len(b)) <= 1 and a and b and self._stroke_similarity(a, b) >= 0.95:
                return True
        except Exception:
            pass
        return False

    def similar_chars(self, ch: str, limit: int = 40) -> list[str]:
        """和 ch 同音或形近的常用字，按相似度从高到低（用于扩大首字搜索范围）。

        必须是**有序**列表：调用方会截断前 N 个，集合的顺序每次不同，
        会把「已」（己的形近字）随机挤掉，导致「己经→已经」时好时坏。
        """
        self._load()
        out: set[str] = set()
        out.update((self._pinyin or {}).get(ch, ()))
        out.update((self._groups or {}).get(ch, ()))
        out.update(self._stroke_neighbours(ch))
        out.discard(ch)
        return sorted(out, key=lambda c: (-self._char_score(ch, c), c))[:limit]

    def _char_score(self, a: str, b: str) -> float:
        """单字相似度：同字 1、形近 0.9、同音 0.75、否则 0。"""
        if a == b:
            return 1.0
        if self.near_stroke(a, b):
            return 0.9
        if self.same_pinyin(a, b):
            return 0.75
        return 0.0

    def score(self, word: str, cand: str) -> float:
        """按字对齐给「word 像不像 cand 的错写」打分（0~1）。

        * 同位置同字：1
        * 形近（笔顺相似度 ≥0.8）：0.9
        * 同音（同音同调/异调）：0.75
        * 否则：0

        只比长度相同的词；长度不同返回 0（长度差由调用方的编辑距离管）。
        """
        if len(word) != len(cand) or not word:
            return 0.0
        total = 0.0
        for a, b in zip(word, cand):
            total += self._char_score(a, b)
        return total / len(word)
