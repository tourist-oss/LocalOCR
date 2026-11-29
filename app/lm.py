"""字符 3-gram 语言模型：给「这个候选词放在这里顺不顺」打分。

只做一件事：拿候选词替换前后各 2 个字的上下文，算这段字符序列的对数概率。
用来判断「一转眼」是不是比「一日旺眼」更像人话。

打分用 3-gram / 2-gram / 1-gram 的插值（Jelinek-Mercer），而不是单靠 trigram：
语料只有几百万字，手写稿里大量字串没出现过，纯 trigram 会对「没见过的正确词」
和「没见过的错词」一视同仁，插值让没见过的 3-gram 也能靠 2-gram、字频拿到分数。

语料：`synthtext/data/newsgroup/*.txt` + 可选的外部文本。模型落在
`data/lm/char3.pkl`，首次构建几秒，之后加载不到 1 秒。
"""

from __future__ import annotations

import math
import pickle
from pathlib import Path

DATA_DIR_NAME = "data"
LM_DIR_NAME = "lm"
LM_FILE_NAME = "char3.pkl"
MIN_COUNT = 2
PAD = "\u0002"  # 边界符，保证开头结尾也有上下文
VOCAB = 30000  # 平滑用的粗略词表规模
W3, W2, W1 = 0.65, 0.25, 0.10  # 插值权重


class CharLM:
    """字符级 3-gram + 2-gram + 字频插值。"""

    def __init__(self, root: Path, extra_texts: list[Path] | None = None) -> None:
        self.root = Path(root)
        self.dir = self.root / DATA_DIR_NAME / LM_DIR_NAME
        self.path = self.dir / LM_FILE_NAME
        self._tri: dict[str, int] = {}
        self._bi: dict[str, int] = {}
        self._uni: dict[str, int] = {}
        self._chars = 0
        self._loaded = False
        self._extra = extra_texts or []

    # ---------- 构建 ----------
    def _corpus_files(self) -> list[Path]:
        files = sorted((self.root / "synthtext" / "data" / "newsgroup").glob("*.txt"))
        files.extend(self._extra)
        return [path for path in files if path.exists()]

    def build(self, force: bool = False) -> dict:
        if self.path.exists() and not force:
            return self.load()
        tri: dict[str, int] = {}
        bi: dict[str, int] = {}
        uni: dict[str, int] = {}
        chars = 0
        for path in self._corpus_files():
            try:
                text = path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            clean = "".join(ch for ch in text if ch >= "\u4e00" or ch == "\n")
            for line in clean.splitlines():
                line = line.strip()
                if not line:
                    continue
                seq = PAD + PAD + line + PAD
                chars += len(line)
                for ch in line:
                    uni[ch] = uni.get(ch, 0) + 1
                for i in range(len(seq) - 3):
                    gram = seq[i:i + 3]
                    tri[gram] = tri.get(gram, 0) + 1
                    pair = gram[:2]
                    bi[pair] = bi.get(pair, 0) + 1
        pruned = {g: c for g, c in tri.items() if c >= MIN_COUNT}
        self.dir.mkdir(parents=True, exist_ok=True)
        with self.path.open("wb") as fh:
            pickle.dump({"tri": pruned, "bi": bi, "uni": uni, "chars": chars}, fh, protocol=4)
        self._tri, self._bi, self._uni, self._chars, self._loaded = pruned, bi, uni, chars, True
        return {"trigrams": len(pruned), "bigrams": len(bi), "unigrams": len(uni),
                "chars": chars, "size_mb": round(self.path.stat().st_size / 1024 / 1024, 1)}

    def load(self) -> dict:
        if self._loaded:
            return {"trigrams": len(self._tri), "bigrams": len(self._bi)}
        with self.path.open("rb") as fh:
            data = pickle.load(fh)
        self._tri = data["tri"]
        self._bi = data["bi"]
        self._uni = data.get("uni") or {}
        self._chars = data.get("chars") or 0
        self._loaded = True
        return {"trigrams": len(self._tri), "bigrams": len(self._bi), "chars": self._chars}

    # ---------- 查询 ----------
    def _logp3(self, a: str, b: str, c: str) -> float:
        """插值后的 log P(c | a b)。"""
        tri = self._tri
        bi = self._bi
        uni = self._uni
        total = max(1, self._chars)
        c_tri = tri.get(a + b + c, 0)
        c_bi = bi.get(a + b, 0)
        c_bi_a = bi.get(a + b, 0)
        c_uni_b = uni.get(b, 0)
        c_uni_c = uni.get(c, 0)
        p3 = (c_tri + 0.1) / (c_bi + 0.1 * VOCAB)
        p2 = (c_uni_c + 0.1) / (max(1, c_uni_b) + 0.1 * VOCAB) if c_uni_b else 0.0
        p1 = (c_uni_c + 0.5) / (total + 0.5 * VOCAB)
        if c_bi_a <= 0:
            p3 = 0.0
        p = W3 * p3 + W2 * p2 + W1 * p1
        return math.log(max(p, 1e-12))

    def prob(self, text: str) -> float:
        """整段文本的平均对数概率（自然对数，已归一化到字数）。"""
        if not text:
            return -99.0
        seq = PAD + PAD + text + PAD
        total = 0.0
        n = 0
        for i in range(len(seq) - 3):
            total += self._logp3(seq[i], seq[i + 1], seq[i + 2])
            n += 1
        return total / n if n else -99.0

    def gain(self, before: str, after: str) -> float:
        """替换后的概率提升（正数表示 after 更像人话）。"""
        return self.prob(after) - self.prob(before)


_instances: dict[Path, CharLM] = {}


def get_lm(root: Path) -> CharLM | None:
    """有模型文件或能建起来就返回，否则 None（调用方要能降级）。"""
    root = Path(root).resolve()
    if root in _instances:
        return _instances[root]
    lm = CharLM(root)
    try:
        if not lm.path.exists():
            lm.build()
        else:
            lm.load()
    except (OSError, pickle.UnpicklingError, KeyError):
        return None
    _instances[root] = lm
    return lm
