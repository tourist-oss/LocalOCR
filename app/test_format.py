"""格式规范的单元测试：规则正确 + 幂等。

跑：python app\\test_format.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import format as fmt  # noqa: E402

CASES = [
    ('他说："你是谁?"', '他说：“你是谁？”'),
    ('他说:"你是谁?"然后走了', '他说：“你是谁？”然后走了'),
    ("他说——不，他什么也没说", "他说——不，他什么也没说"),
    ("他说--不，他什么也没说", "他说——不，他什么也没说"),
    ("他犹豫了一下...然后点头", "他犹豫了一下……然后点头"),
    ("他犹豫了一下。。。然后点头", "他犹豫了一下……然后点头"),
    ("这是第2020-2021年的账,共3.5万", "这是第2020-2021年的账，共3.5万"),
    ("钟声响了,他抬头看了看", "钟声响了，他抬头看了看"),
    ("两个  汉字 之间的  空格", "两个 汉字 之间的 空格"),
    # 不该动的
    ("Python 3.13 版本", "Python 3.13 版本"),
    ("价格是 3.5 元", "价格是 3.5 元"),
]


def main() -> int:
    failed = 0
    for raw, expect in CASES:
        got = fmt.normalize(raw)
        again = fmt.normalize(got)
        if got != expect:
            print(f"FAIL  {raw!r}\n  got    {got!r}\n  expect {expect!r}")
            failed += 1
        elif again != got:
            print(f"FAIL(幂等)  {raw!r}\n  once  {got!r}\n  twice {again!r}")
            failed += 1

    sample = '他说："这是--真的..."然后看了看,笑了。'
    result = fmt.scan(sample)
    if result["stats"]["changed"] != 1:
        print(f"FAIL  scan changed={result['stats']['changed']}，应为 1")
        failed += 1
    applied = fmt.apply(sample)
    if applied["text"] != "他说：“这是——真的……”然后看了看，笑了。":
        print(f"FAIL  apply -> {applied['text']!r}")
        failed += 1
    # 只开一条规则时不该顺带改别的
    only_quote = fmt.normalize('他说:"好"', ["quote"])
    if only_quote != '他说:“好”':
        print(f"FAIL  单规则 quote -> {only_quote!r}")
        failed += 1

    print("FORMAT OK" if not failed else f"FORMAT FAILED: {failed}")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
