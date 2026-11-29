"""格式规范：把 OCR 出来的标点/格式整成通行的中文写法。

和「纠错规则」（用户自己写的正则替换）分工不同：这里只放**不需要判断对错**
的规范化——引号成对、破折号、省略号、全半角、多余空白。每条都能单独关掉，
应用前先给预览（改了哪些行、改成什么）。

设计约束：
- 幂等：同一段文字跑两遍，第二遍不该再有变化。
- 保守：只在「前后都是汉字」时把半角标点转全角，不动数字、英文、代码。
- 不碰正文内容：不改字、不改词序，只动标点与空白。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

CJK = r"\u3400-\u9fff"

# 引号成对：英文双引号按出现顺序交替成 “ ”
_ASCII_DOUBLE = '"'
_ASCII_SINGLE = "'"


@dataclass
class Rule:
    key: str
    label: str
    desc: str


RULES: list[Rule] = [
    Rule("quote", "引号成对", "英文 \" \" 按出现顺序换成中文 “ ”"),
    Rule("single_quote", "单引号成对", "英文 ' ' 换成中文 ‘ ’（人名、引语里常见）"),
    Rule("dash", "破折号统一", "把 --、— 统一成 ——（数字之间的连字符不动）"),
    Rule("ellipsis", "省略号统一", "把 ... 、。。。 统一成 ……"),
    Rule("punct", "半角标点转全角", "两个汉字之间的 , . ? ! : ; 换成 ，。？！：；"),
    Rule("space", "清理多余空白", "行尾空格、连续空格（中文之间）压成一个"),
]


def _is_cjk(ch: str) -> bool:
    return "\u3400" <= ch <= "\u9fff"


def _apply_quote(line: str) -> str:
    if _ASCII_DOUBLE not in line:
        return line
    out: list[str] = []
    opened = False
    for ch in line:
        if ch == _ASCII_DOUBLE:
            out.append("”" if opened else "“")
            opened = not opened
        else:
            out.append(ch)
    return "".join(out)


def _apply_single_quote(line: str) -> str:
    if _ASCII_SINGLE not in line:
        return line
    out: list[str] = []
    opened = False
    for ch in line:
        if ch == _ASCII_SINGLE:
            out.append("’" if opened else "‘")
            opened = not opened
        else:
            out.append(ch)
    return "".join(out)


def _apply_dash(line: str) -> str:
    # -- 或连续 — 统一成 ——；但「2020-2021」「3-1」这种数字连字符不动
    line = re.sub(r"(?<![0-9])-{2,}(?![0-9])", "——", line)
    line = re.sub(r"—{1,}", "——", line)
    return line


def _apply_ellipsis(line: str) -> str:
    line = re.sub(r"\.{3,}", "……", line)
    line = re.sub(r"。{3,}", "……", line)
    line = re.sub(r"…{2,}", "……", line)
    return line


_PUNCT_MAP = {
    ",": "，",
    ".": "。",
    "?": "？",
    "!": "！",
    ":": "：",
    ";": "；",
}


def _apply_punct(line: str) -> str:
    out: list[str] = []
    for index, ch in enumerate(line):
        if ch in _PUNCT_MAP:
            left = line[index - 1] if index else ""
            right = line[index + 1] if index + 1 < len(line) else ""
            # 右边界是中文引号或行尾也算（说完话紧跟右引号：`你是谁?"`）
            if _is_cjk(left) and (_is_cjk(right) or right in "”’“" or right == ""):
                out.append(_PUNCT_MAP[ch])
                continue
        out.append(ch)
    return "".join(out)


def _apply_space(line: str) -> str:
    line = line.rstrip()
    # 中文之间的连续空格压掉；英文之间保留（可能是排版）
    line = re.sub(r"(?<=[\u3400-\u9fff])[ \t]{2,}(?=[\u3400-\u9fff])", " ", line)
    return line


_APPLIERS = {
    "quote": _apply_quote,
    "single_quote": _apply_single_quote,
    "dash": _apply_dash,
    "ellipsis": _apply_ellipsis,
    "punct": _apply_punct,
    "space": _apply_space,
}


def normalize(line: str, keys: list[str] | None = None) -> str:
    """按顺序套用规则。keys 为空表示全开。"""
    active = keys if keys else [rule.key for rule in RULES]
    out = line
    for key in active:
        fn = _APPLIERS.get(key)
        if fn:
            out = fn(out)
    return out


def scan(text: str, keys: list[str] | None = None) -> dict:
    """返回改动清单与统计（预览用）。

    每条 hit 给出：行号、原行、新行、触发的规则（粗略：逐条规则单独试，
    看哪条造成了变化）。
    """
    lines = text.split("\n")
    hits: list[dict] = []
    per_rule: dict[str, int] = {rule.key: 0 for rule in RULES}
    for index, line in enumerate(lines, 1):
        new = normalize(line, keys)
        if new == line:
            continue
        hit_rules: list[str] = []
        cursor = line
        for key in [rule.key for rule in RULES] if not keys else keys:
            fn = _APPLIERS.get(key)
            if not fn:
                continue
            step = fn(cursor)
            if step != cursor:
                hit_rules.append(key)
                per_rule[key] = per_rule.get(key, 0) + 1
                cursor = step
        hits.append(
            {
                "line": index,
                "before": line,
                "after": new,
                "rules": hit_rules,
            }
        )
    return {
        "hits": hits,
        "stats": {
            "lines": len(lines),
            "changed": len(hits),
            "per_rule": per_rule,
        },
    }


def apply(text: str, keys: list[str] | None = None) -> dict:
    """直接返回改好的全文与统计。"""
    result = scan(text, keys)
    lines = text.split("\n")
    for hit in result["hits"]:
        lines[hit["line"] - 1] = hit["after"]
    return {
        "text": "\n".join(lines),
        "changed": result["stats"]["changed"],
        "hits": result["hits"],
        "stats": result["stats"],
    }
