"""词库与未收录词检测（类似输入法词库）。

词表分六层（判定时同层优先，靠后的覆盖靠前的）：

* 基础表：``data\\dict\\word_freq.txt``（58.4 万词，带词频），保证「普通用字」不报警
* 专名表：``data\\dict\\person_name.txt`` / ``place_name.txt``（1.4 万人名 + 4.5 万地名）
* 全局词库：``<安装目录>\\lexicon\\*.txt``（一行一词，``#`` 开头是注释）
* 项目词库：``projects\\<slug>\\lexicon.txt``（人名、地名、自造词）
* 项目基准：``projects\\<slug>\\canon\\*.md``（人物/设定，见 canon 模块）
* 忽略表：``projects\\<slug>\\lexicon.ignore.txt``，用户确认「别管它」的词

基础表里的词按词频分级：``freq >= KNOWN_MIN_FREQ`` 才算「已收录」，
频次更低的长尾词只当候选来源——这样词库变大不会把错字一起放过。

判定方式**不是**「拿窗口去词表里查」（那样「她站在」这种跨词组合会成片误报），
而是让分词器自己给出它认为的「词」：jieba 打开 HMM 后，会把词典里没有、但按字序
统计像词的字串合成一个新词（人名「阳伊」、错字「玻离门」都会这样出来）。凡是
「分词器认为是词、长度 >= 2、却不在词表里」的，就是未收录词，交给用户决定：
加入词库（正确的新词）还是忽略（OCR 噪声）。
"""

from __future__ import annotations

import math as _math
import threading
from pathlib import Path

from confusion import Confusion

# 汉字范围（基本区 + 扩展 A + 兼容区），够手写稿用
_CJK_RANGES = (
    (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF),
    (0xF900, 0xFAFF),
)

MIN_WORD_LEN = 2
MAX_WORD_LEN = 12        # 长到这个程度的「词」多半是整句误检，不提示
MAX_HITS_PER_PAGE = 200  # 单页上限，防止满屏
MAX_STORED_WORD_LEN = 16  # 词表里保留的词最长多少字（再长基本是误检）
AUTO_WORD_MIN_COUNT = 3  # 项目内出现这么多次，自动当成本项目词、不再提示
# 常见的虚词/代词/量词：两个这种字凑出来的「词」多半是分词器的锅
FUNCTION_CHARS = set("的了着过是在和与就也都很有不这那大小好子来去中个把被给对从到而但才又再呢吧啊么之其所为以于而且则如若因虽每各某何谁其")
# 单字自身频次高于这个数，说明它自己就是常用词（「合」「月」），拼起来不足为奇
HOT_SINGLE_CHAR = 5000
# 判「嵌在更长词里」时，左右各扩一字组出的词只要在词典里就算数
# （「冥王星」频次只有 92，设门槛会把「王星」这种漏字碎片当成独立词）
EMBED_MIN_FREQ = 1
# 建议词（形近词候选）：默认只对 3 字以上做，2 字词候选太多、建议几乎没有价值；
# 校对模式可以传 min_len=2（手写稿里的错字大量是两字词）
SUGGEST_MIN_LEN = 3
SUGGEST_INDEX_MIN_LEN = 2  # 索引本身收 2 字词，模式按需取
SUGGEST_MAX = 2
SUGGEST_MIN_SCORE = 0.0   # 0 = 不按相似度过滤（只差一字已经够强），只用来排序
SUGGEST_MAX_DIFF = 1      # 只差一个字；放宽到 2 会放进「玻璃窗」这类不相干的词
SUGGEST_EXTEND_BELOW = 0.75
SUGGEST_MIN_WEIGHT = 7.0  # 「像不像 × 常不常用」低于这个值的候选不出，宁缺毋滥
SUGGEST_STRONG_SCORE = 0.9
SUGGEST_SAFE_WEIGHT = 8.0  # 词频×相似度够高时，即使改动处解释不通也认（「媒休→媒体」8.28）  # 形近/同音证据很硬（如「玻璃门」0.97）时免掉词频门槛  # 首字桶里连「同音/形近」级别的候选都没有，就说明首字可能认错了

# 整串匹配：中文 OCR 常把「一眨眼」错成「一日旺眼」这种，
# 只换两个字解决不了（前面的「日」还在），得把命中词前后各取几个字拼成窗口整体比一次。
PHRASE_MIN_LEN = 3        # 最短整串：两字窗口没有信息量
PHRASE_MAX_LEN = 6        # 再长就不是「词」了
PHRASE_WINDOW = 2         # 命中词左右各看几个字
PHRASE_MAX_DIST = 2       # 允许的编辑距离（「一日旺眼」→「一眨眼」是 2）
PHRASE_MIN_FREQ = 1       # 候选的最低词频；「一眨眼」这类词频只有 3，不能按常见度筛
PHRASE_MAX_ITEMS = 1      # 一个窗口只给最像的一个词，避免「一板一眼」这种凑字数的干扰

# 输入补全：打出几个字就列候选词（像 IDE 的自动提示）
COMPLETE_MIN_LEN = 1      # 打 1 个字就开始提示
COMPLETE_MAX_ITEMS = 8    # 面板里最多显示几条
COMPLETE_SCAN = 60        # 后端先取多少条再合并项目词频
COMPLETE_MIN_FREQ = 80    # 基础词典里频次低于这个数的词不进候选（长尾词太生僻）
COMPLETE_TAIL_MAX = 6     # 光标前最多取几个字往回找前缀

# 词表文件名（改这里就够，别在下面各方法里写死）
USER_DIR_NAME = "lexicon"
USER_FILE_NAME = "user.txt"
PROJECT_FILE_NAME = "lexicon.txt"
PROJECT_ALT_FILE_NAME = "words.txt"
IGNORE_FILE_NAME = "lexicon.ignore.txt"

# 内置数据（随安装目录走，不写绝对路径）
DATA_DIR_NAME = "data"
DICT_DIR_NAME = "dict"
WORD_FREQ_FILE = "word_freq.txt"      # 词 频次 词性
PERSON_FILE = "person_name.txt"       # 人名 \t 频次
PLACE_FILE = "place_name.txt"         # 地名 \t 频次
COMMON_CHAR_FILE = "common_char_set.txt"  # 3502 个常用简体字，用来给繁体/生僻词降权
KNOWN_MIN_FREQ = 1                    # 基础表里频次低于这个数只当候选；1 = 全收（词表本身就是筛过的）

# 词库层级（数字越小越优先）
KIND_RANK = {"canon": 0, "project": 1, "user": 2, "person": 3, "place": 4, "base": 5}

# 建议词的层级权重：用户加过的词优先，其余（人名/地名/基础词）交给词频排，
# 免得「显视」被同音的冷僻人名「显亲」挤掉。
SUGGEST_RANK = {"canon": 0, "project": 0, "user": 0, "person": 1, "place": 1, "base": 1}


def is_cjk(ch: str) -> bool:
    code = ord(ch)
    for lo, hi in _CJK_RANGES:
        if lo <= code <= hi:
            return True
    return False


def _read_words(path: Path) -> set[str]:
    words: set[str] = set()
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return words
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        # 允许「词 词频 词性」这种 jieba 格式，也允许纯词
        word = line.split()[0].strip()
        if word:
            words.add(word)
    return words


def _read_freq(path: Path | None, sep: str | None = None) -> dict[str, int]:
    """读「词 频次 [词性]」格式的词典，返回 词 → 频次。"""
    out: dict[str, int] = {}
    if path is None or not path.exists():
        return out
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return out
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(sep) if sep else line.split()
        if len(parts) < 2:
            continue
        word = parts[0].strip()
        if not word:
            continue
        try:
            count = int(parts[1].strip())
        except ValueError:
            continue
        out[word] = count
    return out


def _jieba_dict_path() -> Path | None:
    try:
        import jieba  # noqa: WPS433
    except Exception:
        return None
    path = Path(jieba.__file__).parent / "dict.txt"
    return path if path.exists() else None


class Lexicon:
    """基础词典 + 用户词库 + 项目词库 + 忽略表，带文件时间戳热重载。"""

    def __init__(self, root: Path, project: Path | None = None) -> None:
        self.root = Path(root)
        self.user_dir = self.root / USER_DIR_NAME
        self.dict_dir = self.root / DATA_DIR_NAME / DICT_DIR_NAME
        self.project_dir: Path | None = None
        self._base: set[str] = set()
        self._names: dict[str, str] = {}   # 专名 → person / place
        self._common: set[str] | None = None  # 常用简体字（懒加载）
        self._known: set[str] = set()  # _base|_user|_project|_names|_ignore 的合并集
        self.conf = Confusion(self.dict_dir)  # 形近/同音字表（懒加载）
        self._user: set[str] = set()
        self._project: set[str] = set()
        self._ignore: set[str] = set()
        self._base_loaded = False
        self._cache: dict[str, tuple[int, list[dict]]] = {}
        self._stamp: dict[str, float] = {}
        self._suggest_index: dict[tuple[int, str], list[str]] | None = None
        self._suggest_cache: dict[str, list[dict]] = {}
        self._phrase_index: dict[tuple[int, str], list[str]] | None = None
        self._phrase_cache: dict[str, dict | None] = {}
        self._complete_index: dict[str, list[str]] | None = None
        self._base_freq: dict[str, int] | None = None
        self._false_boundaries_cache: dict[str, set[int]] = {}
        self._lm = self._load_lm()
        self._lock = threading.RLock()
        self._version = 0
        if project is not None:
            self.project_dir = Path(project)
        self.reload()

    # ------------------------------------------------------------ 词表
    def set_project(self, project: Path | None) -> None:
        with self._lock:
            self.project_dir = Path(project) if project else None
            self.reload()

    def _sources(self) -> list[Path]:
        files: list[Path] = []
        if self.user_dir.is_dir():
            files.extend(sorted(p for p in self.user_dir.glob("*.txt") if p.is_file()))
        if self.project_dir:
            for name in (PROJECT_FILE_NAME, PROJECT_ALT_FILE_NAME, IGNORE_FILE_NAME):
                path = self.project_dir / name
                if path.is_file():
                    files.append(path)
        return files

    def _load_common(self) -> set[str]:
        """读取常用简体字表（用于给繁体/生僻词降权）。"""
        if self._common is None:
            self._common = _read_words(self.dict_dir / COMMON_CHAR_FILE)
        return self._common

    def _rare_count(self, word: str) -> int:
        """词里有多少个字不在常用简体字表里（繁体字、生僻字都算）。"""
        common = self._load_common()
        if not common:
            return 0
        return sum(1 for ch in word if ch not in common)

    def _load_base(self) -> None:
        """加载基础词表：优先内置的 58.4 万词表，缺失时退回 jieba 自带词典。"""
        if self._base_loaded:
            return
        freq = _read_freq(self.dict_dir / WORD_FREQ_FILE)
        if freq:
            # 内置词表：全量保留频次（整串匹配要用低频词），只把高频的算「已收录」
            self._base_freq = freq
            self._base = {w for w, c in freq.items() if c >= KNOWN_MIN_FREQ}
            person = _read_freq(self.dict_dir / PERSON_FILE, sep="\t")
            place = _read_freq(self.dict_dir / PLACE_FILE, sep="\t")
            names: dict[str, str] = {}
            for word in person:
                names[word] = "person"
            for word in place:
                names.setdefault(word, "place")
            self._names = names
        else:
            path = _jieba_dict_path()
            self._base = _read_words(path) if path else set()
        self._base_loaded = True

    def reload(self) -> None:
        with self._lock:
            self._load_base()
            user: set[str] = set()
            project: set[str] = set()
            ignore: set[str] = set()
            stamp: dict[str, float] = {}
            for path in self._sources():
                try:
                    stamp[str(path)] = path.stat().st_mtime
                except OSError:
                    continue
                words = _read_words(path)
                if path.name == IGNORE_FILE_NAME:
                    ignore |= words
                elif self.project_dir and path.parent == self.project_dir:
                    project |= words
                else:
                    user |= words
            self._user = {w for w in user if len(w) <= MAX_STORED_WORD_LEN}
            self._project = {w for w in project if len(w) <= MAX_STORED_WORD_LEN}
            self._ignore = {w for w in ignore if len(w) <= MAX_STORED_WORD_LEN}
            self._stamp = stamp
            # 合并成一个大集合缓存起来：detect 每页都要用它做「是否收录」判断，
            # 每次现 union 一份 64 万词的 set 要 130ms，不能放在热路径上
            self._known = self._base | self._user | self._project | set(self._names) | self._ignore
            self._version += 1
            # 词表变了，之前的缓存全部作废
            self._cache.clear()
            self._suggest_index = None
            self._suggest_cache.clear()
            self._phrase_index = None
            self._phrase_cache.clear()
            self._complete_index = None

    def maybe_reload(self) -> bool:
        """文件被外部改过就重载；返回是否重载了。"""
        with self._lock:
            now: dict[str, float] = {}
            for path in self._sources():
                try:
                    now[str(path)] = path.stat().st_mtime
                except OSError:
                    continue
            if now != self._stamp:
                self.reload()
                return True
            return False

    @property
    def words(self) -> set[str]:
        return self._known

    def _kind_of(self, word: str) -> str:
        """词属于哪一层（越小越优先）。"""
        if word in self._project:
            return "project"
        if word in self._user:
            return "user"
        name_kind = self._names.get(word)
        if name_kind:
            return name_kind
        return "base"

    def stats(self) -> dict:
        with self._lock:
            return {
                "base": len(self._base),
                "person": sum(1 for k in self._names.values() if k == "person"),
                "place": sum(1 for k in self._names.values() if k == "place"),
                "user": len(self._user),
                "project": len(self._project),
                "ignore": len(self._ignore),
                "user_file": str(self.user_dir / USER_FILE_NAME),
                "project_file": str(self.project_dir / PROJECT_FILE_NAME) if self.project_dir else "",
                "ignore_file": (
                    str(self.project_dir / IGNORE_FILE_NAME) if self.project_dir else ""
                ),
                "files": [str(p) for p in self._sources()],
            }

    def has(self, word: str) -> bool:
        return word in self._user or word in self._project or word in self._base or word in self._names

    # ------------------------------------------------------------ 增删
    def _target_file(self, scope: str) -> Path:
        if scope == "project":
            if not self.project_dir:
                raise ValueError("当前没有打开项目")
            return self.project_dir / PROJECT_FILE_NAME
        self.user_dir.mkdir(parents=True, exist_ok=True)
        return self.user_dir / USER_FILE_NAME

    def _clean(self, words) -> list[str]:
        if isinstance(words, str):
            words = [words]
        out: list[str] = []
        for raw in words:
            word = str(raw or "").strip()
            if word and len(word) <= MAX_STORED_WORD_LEN and not any(ch.isspace() for ch in word):
                out.append(word)
        return list(dict.fromkeys(out))

    def add(self, words, scope: str = "user") -> int:
        clean = self._clean(words)
        if not clean:
            return 0
        path = self._target_file(scope)
        with self._lock:
            existing = _read_words(path)
            added = [w for w in clean if w not in existing]
            if not added:
                return 0
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a", encoding="utf-8", newline="\n") as handle:
                if path.stat().st_size == 0:
                    handle.write("# LocalOCR 词库：一行一个词，# 开头是注释\n")
                for word in added:
                    handle.write(word + "\n")
            self.reload()
            return len(added)

    def remove(self, word: str, scope: str = "user") -> bool:
        path = self._target_file(scope)
        if not path.exists():
            return False
        with self._lock:
            lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
            notes = [ln for ln in lines if ln.strip().startswith("#")]
            kept = [
                ln
                for ln in lines
                if ln.strip() and not ln.strip().startswith("#") and ln.split()[0] != word
            ]
            if len(kept) + len(notes) == len(lines):
                return False
            path.write_text("\n".join(notes + kept) + "\n", encoding="utf-8", newline="\n")
            self.reload()
            return True

    def ignore(self, words) -> int:
        """加入项目忽略表：不再当成未收录词提示。"""
        clean = self._clean(words)
        if not clean:
            return 0
        if not self.project_dir:
            raise ValueError("当前没有打开项目")
        path = self.project_dir / IGNORE_FILE_NAME
        with self._lock:
            existing = _read_words(path)
            added = [w for w in clean if w not in existing]
            if not added:
                return 0
            with path.open("a", encoding="utf-8", newline="\n") as handle:
                if path.stat().st_size == 0:
                    handle.write("# LocalOCR 忽略表：一行一个词，不再提示\n")
                for word in added:
                    handle.write(word + "\n")
            self.reload()
            return len(added)

    def unignore(self, words) -> int:
        clean = self._clean(words)
        if not clean or not self.project_dir:
            return 0
        path = self.project_dir / IGNORE_FILE_NAME
        if not path.exists():
            return 0
        with self._lock:
            lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
            drop = set(clean)
            notes = [ln for ln in lines if ln.strip().startswith("#")]
            kept = [
                ln
                for ln in lines
                if ln.strip() and not ln.strip().startswith("#") and ln.split()[0] not in drop
            ]
            if len(kept) + len(notes) == len(lines):
                return 0
            path.write_text("\n".join(notes + kept) + "\n", encoding="utf-8", newline="\n")
            self.reload()
            return len(clean)

    def import_file(self, source: str | Path, scope: str = "user") -> int:
        words = _read_words(Path(source))
        return self.add(words, scope) if words else 0

    def words_of(self, scope: str) -> list[str]:
        """某一层的词表（排序后），供管理面板展示。"""
        with self._lock:
            if scope == "user":
                data = set(self._user)
            elif scope == "project":
                data = set(self._project)
            elif scope == "ignore":
                data = set(self._ignore)
            else:
                data = set()
        return sorted(data)

    def merge(self, src: str, dst: str, words=None) -> dict:
        """把词从一层搬到另一层（先写目标、再删来源）。"""
        if src == dst:
            raise ValueError("来源和目标相同")
        picked = self._clean(words) if words else self.words_of(src)
        if not picked:
            return {"moved": 0, "skipped": 0}
        existing = set(self.words_of(dst))
        moving = [w for w in picked if w not in existing]
        skipped = len(picked) - len(moving)
        if moving:
            self.add(moving, dst)
        moved = sum(1 for word in picked if self.remove(word, src))
        return {"moved": moved, "skipped": skipped}

    def export_text(self, scope: str) -> str:
        labels = {"user": "我的词库", "project": "本项目词库", "ignore": "忽略表"}
        words = self.words_of(scope)
        head = f"# LocalOCR {labels.get(scope, scope)}：{len(words)} 个词，一行一个\n"
        return head + "".join(word + "\n" for word in words)

    # ------------------------------------------------------------ 检测
    def _tokenizer(self):
        import jieba  # noqa: WPS433

        jieba.setLogLevel(60)
        return jieba

    # -------------------------------------------------------- 边界过滤
    def _false_boundaries(self, line: str) -> set[int]:
        """关掉 HMM 分词后的词边界（累计字符位置）。

        HMM 会把两个词硬拼成一个「新词」（「这一」「好长」「子回」），这些不是错字，
        而是分词器的错。用它自己的非 HMM 切分来判定：如果这个串内部有边界，
        说明它本来就是两个词。
        """
        with self._lock:
            hit = self._false_boundaries_cache.get(line)
        if hit is not None:
            return hit
        jieba = self._tokenizer()
        bounds: set[int] = set()
        pos = 0
        for token in jieba.cut(line, HMM=False):
            pos += len(token)
            bounds.add(pos)
        with self._lock:
            if len(self._false_boundaries_cache) > 4000:
                self._false_boundaries_cache.clear()
            self._false_boundaries_cache[line] = bounds
        return bounds

    def is_embedded(self, word: str, line: str, start: int, end: int) -> bool:
        """这个词是不是某个更长词的一部分（判「疑似专名」用）。

        「莎朗」在「莎朗·斯通」里是独立的；「王星」在「冥王星」里是被切碎的片段。
        做法只看左右各扩一个字：能拼出词典里的三字词、且那个词不算生僻，就算嵌着。
        """
        freq = self._load_base_freq()
        if not freq:
            return False
        left = line[start - 1] if start > 0 else ""
        right = line[end] if end < len(line) else ""
        for cand in (left + word, word + right):
            if len(cand) < 3 or cand == word:
                continue
            if cand not in self._base:
                continue
            if freq.get(cand, 0) >= EMBED_MIN_FREQ:
                return True
        return False

    def _borderline(self, word: str, line: str, start: int, end: int) -> bool:
        """分词器硬拼出来的串：不该标红。

        2 字词只在「看起来就是两个常用字」时才放过，否则会把真错字（显视／继结）
        一起放过——那些才是要抓的。
        """
        freq = self._load_base_freq()  # 顺带确保 _base 已加载
        # 注意：这里**不能**用「它是不是某个更长词典词的一截」来判断。
        # 漏字会把「冥王星」变成「王星」、「日内瓦」变成「内瓦」，那正是要抓的错，
        # 按「长词碎片」放过就等于漏掉这一类 OCR 错误。
        if len(word) == 2:
            if not any(start < b < end for b in self._false_boundaries(line)):
                return False
            if word[0] in FUNCTION_CHARS or word[1] in FUNCTION_CHARS:
                return True
            return all(freq.get(ch, 0) >= HOT_SINGLE_CHAR for ch in word)
        # 3 字以上：内部含词典里的 2 字词，多半是跨词黏连（「孩子回」里的「孩子」）
        for index in range(len(word) - 1):
            sub = word[index : index + 2]
            if sub in self._base and freq.get(sub, 0) >= 150:
                return True
        return False

    # ------------------------------------------------------------ 建议词
    def _build_suggest_index(self) -> dict[tuple[int, str], list[str]]:
        """按 (词长, 首字) 分桶，用来给未收录词找「只差一个字」的词典词。

        只建一次；词表变了（reload）会置空重建。首字错的词找不到建议，但这样
        能把候选压到几千条，成本可忽略。
        """
        with self._lock:
            if self._suggest_index is not None:
                return self._suggest_index
            index: dict[tuple[int, str], list[str]] = {}
            freq = self._load_base_freq()
            for word in list(freq) + list(self._user) + list(self._project) + list(self._names):
                length = len(word)
                if SUGGEST_INDEX_MIN_LEN <= length <= MAX_WORD_LEN:
                    index.setdefault((length, word[0]), []).append(word)
            for bucket in index.values():
                bucket.sort()
            self._suggest_index = index
            return index

    def suggest(self, word: str, min_len: int = SUGGEST_MIN_LEN) -> list[dict]:
        """给未收录词找只差一个字的词表词，最多 SUGGEST_MAX 个。

        `min_len` 默认 3（词库面板用，2 字候选太杂）；校对模式传 2，
        因为手写 OCR 的错字里有大量两字词（显视/继结/周国）。
        """
        length = len(word)
        if length < SUGGEST_INDEX_MIN_LEN or length > MAX_WORD_LEN:
            return []
        if length < min_len:
            return []
        cache_key = word if min_len <= SUGGEST_MIN_LEN else f"{min_len}:{word}"
        cached = self._suggest_cache.get(cache_key)
        if cached is not None:
            return cached
        found: list[dict] = []
        index = self._build_suggest_index()
        seen: set[str] = set()

        def collect(head: str) -> None:
            for cand in index.get((length, head), ()):
                if cand == word or cand in seen:
                    continue
                diff = 0
                for a, b in zip(word, cand):
                    if a != b:
                        diff += 1
                        if diff > SUGGEST_MAX_DIFF:
                            break
                if diff != SUGGEST_MAX_DIFF:
                    continue
                seen.add(cand)
                found.append(
                    {
                        "word": cand,
                        "kind": self._kind_of(cand),
                        "score": self.conf.score(word, cand),
                    }
                )

        # 先按首字精确查。只有当这一层里最好的候选都够不上形近/同音
        # （说明首字本身可能被认错，如「己经」→「已经」、「末来」→「未来」）
        # 才拿同音/形近首字再扩一圈——无条件扩会把「己方/末年」这类干扰词带进来。
        collect(word[0])
        # 只看「首字没被认错」的候选：如果一条都没找到，说明首字就先错了
        # （「己经」桶里只有「几经」、「末来」桶里只有「东来」），再把同音/形近首字查一遍。
        if not any(item["score"] >= SUGGEST_EXTEND_BELOW for item in found):
            for ch in self.conf.similar_chars(word[0]):
                collect(ch)
        freq = self._load_base_freq()  # 排序要词频，顺手把它加载好（只读一次）
        # 排序看「像不像 × 常不常用」的乘积：只按词频会让「显现」压过「显示」，
        # 只按相似度会让「几经」压过「已经」。freq 取对数，避免超高频词一统天下。
        def weight(item: dict) -> float:
            count = max(freq.get(item["word"], 0), 50)  # 项目/词库里的词没有词频，给个底
            return item["score"] * _math.log1p(count)

        for item in found:
            item["weight"] = round(weight(item), 3)

        found = [
            item
            for item in found
            if (
                item["weight"] >= SUGGEST_MIN_WEIGHT
                or item.get("score", 0.0) >= SUGGEST_STRONG_SCORE
            )
            # 光「像」不够：改动的那一个字得是真能看错的（同音/同笔形组/几乎同形），
            # 或者整词权重高到「媒休→媒体」这种程度（8.28）。
            # 这样「一袭→一袋」（4.68）、「红毯→红毛」（3.74）被挡，「玻离门→玻璃门」留下
            and (
                self._explainable(word, item["word"])
                or item["weight"] >= SUGGEST_SAFE_WEIGHT
            )
        ]
        found.sort(
            key=lambda item: (
                SUGGEST_RANK.get(item["kind"], 9),
                self._rare_count(item["word"]),
                -round(item["weight"] * 100),
                item["word"],
            )
        )
        found = found[:SUGGEST_MAX]
        self._suggest_cache[cache_key] = found
        return found

    # ------------------------------------------------------------ 输入补全
    def _build_phrase_index(self) -> tuple[dict, dict]:
        """整串匹配用的索引：3–6 字，两种分桶。

        * ``by_head[(词长, 首字)]``：首字对上但尾字没对上的情况
        * ``by_frame[(词长, 首字, 尾字)]``：首尾都对上（「一X眼」这类框架），桶小得多

        收全部基础词典词（不按频次过滤）：像「一眨眼」词频只有个位数，
        但正是整串匹配要的候选；词频只用来排序，不拿来筛。
        """
        with self._lock:
            if self._phrase_index is not None:
                return self._phrase_index
            by_head: dict[tuple[int, str], list[str]] = {}
            by_frame: dict[tuple[int, str, str], list[str]] = {}
            words = list(self._load_base_freq()) + list(self._user) + list(self._project)
            for word in words:
                length = len(word)
                if PHRASE_MIN_LEN <= length <= PHRASE_MAX_LEN:
                    by_head.setdefault((length, word[0]), []).append(word)
                    by_frame.setdefault((length, word[0], word[-1]), []).append(word)
            self._phrase_index = (by_head, by_frame)
            return self._phrase_index

    @staticmethod
    def _edit_distance(a: str, b: str, cap: int) -> int:
        """带提前退出的编辑距离；超过 cap 直接返回 cap + 1。"""
        if abs(len(a) - len(b)) > cap:
            return cap + 1
        if a == b:
            return 0
        prev = list(range(len(b) + 1))
        for i, ca in enumerate(a, 1):
            cur = [i]
            best = i
            for j, cb in enumerate(b, 1):
                cost = 0 if ca == cb else 1
                val = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
                cur.append(val)
                if val < best:
                    best = val
            if best > cap:
                return cap + 1
            prev = cur
        return prev[-1]

    def phrase_suggest(self, line: str, start: int, end: int) -> dict | None:
        """给一个未收录词找「整串替换」的候选。

        例：line 里「一日旺眼」，「旺眼」是未收录词；取前后各 2 字拼窗口，
        窗口「一日旺眼」与词典词「一眨眼」编辑距离 2 → 命中，替换范围是整串。
        返回 ``{"from", "start", "end", "items": [{word, kind, freq}]}``，无命中返回 None。
        """
        key = f"{start}:{end}:{line[start:end]}"
        if key in self._phrase_cache:
            return self._phrase_cache[key]
        result = self._phrase_suggest_uncached(line, start, end)
        if len(self._phrase_cache) > 4000:
            self._phrase_cache.clear()
        self._phrase_cache[key] = result
        return result

    def _phrase_suggest_uncached(self, line: str, start: int, end: int) -> dict | None:
        by_head, by_frame = self._build_phrase_index()
        freq = self._load_base_freq()
        rank = KIND_RANK
        hits: list[tuple[int, int, int, int, int, str, str]] = []
        for left in range(0, PHRASE_WINDOW + 1):
            ws = start - left
            if ws < 0:
                continue
            for right in range(0, PHRASE_WINDOW + 1):
                we = end + right
                if we > len(line):
                    continue
                window = line[ws:we]
                if not (PHRASE_MIN_LEN <= len(window) <= PHRASE_MAX_LEN):
                    continue
                if (end - start) < 3 and len(window) < 4:
                    continue
                if any(not is_cjk(ch) for ch in window):
                    continue
                # 窗口的某一端必须落在命中词里，否则就是「借」旁边正常的字凑出的巧合
                # （「日旺眼人」首尾都是好字，要排掉；「一日旺眼」尾字在命中词里，保留）
                if not (start <= ws < end or start <= we - 1 < end):
                    continue
                for cand_len in (len(window),):
                    if cand_len < PHRASE_MIN_LEN or cand_len > PHRASE_MAX_LEN:
                        continue
                    max_dist = 1
                    framed_bucket = by_frame.get((cand_len, window[0], window[-1]))
                    bucket = framed_bucket if framed_bucket is not None else by_head.get((cand_len, window[0]), ())
                    for cand in bucket:
                        if cand == window:
                            continue
                        # 首尾字都对上时只比中间段：「一日旺眼」对「一眨眼」，
                        # 中间是「日旺」对「眨」，这样才不会因为多一个字就整条弃掉
                        if window[0] == cand[0] and window[-1] == cand[-1]:
                            dist = self._edit_distance(window[1:-1], cand[1:-1], max_dist)
                        else:
                            dist = self._edit_distance(window, cand, max_dist)
                        if dist == 0 or dist > max_dist:
                            continue
                        # 四字以上、错了两个字时，要求首字或尾字还有一个对得上，
                        # 否则「日旺眼」这种会被「日内瓦」捡走
                        if dist >= 2 and len(window) >= 4:
                            if cand[0] != window[0] and cand[-1] != window[-1]:
                                continue
                        if freq.get(cand, 0) < PHRASE_MIN_FREQ:
                            continue
                        # 首尾都对上（「一X眼」对「一日旺眼」）说明命中框架，优先给；
                        # 这条排在编辑距离前面，否则「一眨眼」这种低频词永远轮不到
                        framed = 0 if cand[0] == window[0] and cand[-1] == window[-1] else 1
                        head_same = 0 if cand[0] == window[0] else 1
                        tail_same = 0 if cand[-1] == window[-1] else 1
                        kind = self._kind_of(cand)
                        hits.append(
                            (
                                framed,
                                dist,
                                head_same + tail_same,
                                rank[kind] * 10 + self._rare_count(cand),
                                -freq.get(cand, 0),
                                ws,
                                we,
                                window,
                                cand,
                            )
                        )
        if not hits:
            return None
        hits.sort()
        _fr, _dist, _head, _rank, _negf, ws, we, window, _cand = hits[0]
        items: list[dict] = []
        seen: set[str] = set()
        for _fr, dist, _head_same, _k, neg_freq, win_ws, _we, win, cand in hits:
            # 只取与最佳窗口同一个起始位置的候选，保证「替换范围」唯一
            if win_ws != ws or win != window or cand in seen:
                continue
            seen.add(cand)
            kind = self._kind_of(cand)
            items.append({"word": cand, "kind": kind, "freq": -neg_freq, "dist": dist})
            if len(items) >= PHRASE_MAX_ITEMS:
                break
        return {"from": window, "start": ws, "end": we, "items": items}

    def _load_base_freq(self) -> dict[str, int]:
        """基础词表的词频（全量）。

        两处用途不同：输入补全只在 ``freq >= COMPLETE_MIN_FREQ`` 的常用词里挑；
        整串匹配则要看低词频词（「一眨眼」这种词频只有个位数，但它是正确的
        「整串」候选），所以这里不设阈值，过滤交给各自的调用方。
        """
        with self._lock:
            if self._base_freq is not None:
                return self._base_freq
            if not self._base_loaded:
                self._load_base()
            if self._base_freq is not None:
                return self._base_freq
            # 退回 jieba 自带的 dict.txt
            self._base_freq = _read_freq(_jieba_dict_path())
            return self._base_freq

    def _build_complete_index(self) -> dict[str, list[str]]:
        """按首字分桶，供输入时的候选词查询。只建一次，词表变了重建。"""
        with self._lock:
            if self._complete_index is not None:
                return self._complete_index
            freq = self._load_base_freq()
            index: dict[str, list[str]] = {}
            for word in self._project | self._user:
                if COMPLETE_MIN_LEN < len(word) <= MAX_WORD_LEN:
                    index.setdefault(word[0], []).append(word)
            for word in freq:
                if freq.get(word, 0) >= COMPLETE_MIN_FREQ and COMPLETE_MIN_LEN < len(word) <= MAX_WORD_LEN:
                    index.setdefault(word[0], []).append(word)
            for word in self._names:
                if COMPLETE_MIN_LEN < len(word) <= MAX_WORD_LEN:
                    index.setdefault(word[0], []).append(word)
            self._complete_index = index
            return index

    def complete(self, prefix: str, limit: int = COMPLETE_SCAN, kinds: tuple[str, ...] | None = None) -> list[dict]:
        """返回以 prefix 开头的词（不含 prefix 自己），常用的排前面。

        ``kinds`` 用来只取某一层：正文补全只要「本书 + 词库」里的专名，
        不想要基础词典那堆通用词（打「阳光」就不该弹「阳新县」）。
        """
        prefix = (prefix or "").strip()
        if len(prefix) < COMPLETE_MIN_LEN:
            return []
        limit = max(1, min(int(limit or COMPLETE_SCAN), COMPLETE_SCAN))
        bucket = self._build_complete_index().get(prefix[0], ())
        freq = self._base_freq or {}
        found: list[dict] = []
        for word in bucket:
            if word == prefix or not word.startswith(prefix):
                continue
            kind = self._kind_of(word)
            if kinds is not None and kind not in kinds:
                continue
            found.append({"word": word, "kind": kind, "freq": freq.get(word, 0)})
        rank = KIND_RANK
        found.sort(key=lambda it: (rank[it["kind"]], -it["freq"], len(it["word"]), it["word"]))
        return found[:limit]

    def _load_lm(self):
        """字符语言模型是可选增强：模型文件不存在时不报错，按原样工作。"""
        try:
            from lm import get_lm
        except ImportError:
            return None
        try:
            return get_lm(self.root)
        except Exception:
            return None

    def _explainable(self, before: str, cand: str) -> bool:
        """候选能不能解释成「看错/认错」：改动处必须是形近或同音。

        「玻离门 → 玻璃门」的离/璃同音，说得通；
        「回过神来 → 回过头来」的神/过既不形近也不同音，纯属另一个词，拒掉。
        """
        if before == cand:
            return False
        if len(before) != len(cand):
            return False
        changed = 0
        for old, new in zip(before, cand):
            if old == new:
                continue
            changed += 1
            if not self.conf.strong_near(old, new):
                return False
            if changed > 2:
                return False
        return changed > 0

    def _lm_accept(
        self, line: str, start: int, end: int, word: str, items: list[dict]
    ) -> list[dict]:
        """候选必须「解释得通」（形近/同音）且换完整行更通顺，才给建议。

        用来判断的是被标红的那个词（word），不是替换范围（span）：
        「玻离门」能被「玻璃门」解释，即使替换范围是「磨砂玻离门」。
        """
        candidates = [item for item in items if self._explainable(word, item["word"])]
        if not candidates:
            return []
        # 多个候选都「说得通」时，按来源（基准/本项目/我的词库优先）和词频挑
        order = {"canon": 0, "project": 0, "user": 0, "person": 1, "place": 1, "base": 2}
        freq = self._base_freq or {}
        candidates.sort(
            key=lambda item: (
                order.get(item.get("kind", "base"), 2),
                -freq.get(item["word"], 0),
                item["word"],
            )
        )
        return candidates[:1]

    def _lm_filter(self, before: str, items: list[dict]) -> list[dict]:
        """用字符语言模型筛掉「换完更不像人话」的候选。

        没有模型文件时原样返回（降级不影响主流程）。
        """
        lm = self._lm
        if lm is None or not items:
            return items
        scored: list[tuple[float, dict]] = []
        for item in items:
            try:
                gain = lm.gain(before, item["word"])
            except Exception:  # 模型损坏时不要影响识别
                return items
            if gain >= 0:
                scored.append((gain, item))
        scored.sort(key=lambda pair: -pair[0])
        return [item for _, item in scored]

    def detect(self, text: str, allow_phrase: bool = True) -> list[dict]:
        """返回未收录词：``[{line, start, end, word, suggest, span_*}]``。

        start/end 是行内偏移；如果整串匹配命中（「一日旺眼」→「一眨眼」），
        还会给出 ``span_start / span_end / span_text``，表示建议替换的范围。
        """
        if not text:
            return []
        jieba = self._tokenizer()
        known = self._known
        out: list[dict] = []
        for lineno, line in enumerate(text.split("\n"), 1):
            if not line:
                continue
            offset = 0
            for word in jieba.cut(line, HMM=True):
                length = len(word)
                if (
                    length >= MIN_WORD_LEN
                    and length <= MAX_WORD_LEN
                    and word not in known
                    and all(is_cjk(ch) for ch in word)
                    and not self._borderline(word, line, offset, offset + length)
                ):
                    entry = {
                        "line": lineno,
                        "start": offset,
                        "end": offset + length,
                        "word": word,
                        "suggest": [],
                    }
                    # 一级：整串匹配（跨字，「一日旺眼」→「一转眼」）
                    # 文本页（作者手打）没有 OCR 的漏字/串行，只做字级建议，别整段替换
                    phrase = (
                        self.phrase_suggest(line, offset, offset + length)
                        if allow_phrase
                        else None
                    )
                    if phrase:
                        items = self._lm_accept(
                            line, phrase["start"], phrase["end"], word, phrase["items"]
                        )
                        if items:
                            entry["suggest"] = [
                                {
                                    "word": item["word"],
                                    "kind": item["kind"],
                                    "score": item.get("score", 0.0),
                                    "weight": item.get("weight", 0.0),
                                }
                                for item in items
                            ]
                            entry["span_start"] = phrase["start"]
                            entry["span_end"] = phrase["end"]
                            entry["span_text"] = phrase["from"]
                    # 二级：同长词换一个字（「玻离门」→「玻璃门」），只在这个词上替换
                    if not entry["suggest"] and length >= 2:
                        cands = [
                            {"word": item["word"], "kind": item["kind"],
                             "score": item.get("score", 0.0),
                             "weight": item.get("weight", 0.0)}
                            for item in self.suggest(word, min_len=2)
                            if item.get("score", 0.0) >= 0.6
                        ]
                        cands = self._lm_accept(line, offset, offset + length, word, cands)
                        if cands:
                            entry["suggest"] = [
                                {
                                    "word": item["word"],
                                    "kind": item["kind"],
                                    "score": item.get("score", 0.0),
                                    "weight": item.get("weight", 0.0),
                                }
                                for item in cands
                            ]
                            entry["span_start"] = offset
                            entry["span_end"] = offset + length
                            entry["span_text"] = word
                    out.append(entry)
                offset += length
        # 相邻的未收录词可能指向同一个整串（「一日」+「旺眼」），只留第一处
        seen: set[tuple[int, int]] = set()
        unique: list[dict] = []
        for entry in out:
            if "span_start" in entry:
                mark = (entry["line"], entry["span_start"], entry["span_end"])
            else:
                mark = (entry["line"], entry["start"], entry["end"])
            if mark in seen:
                continue
            seen.add(mark)
            unique.append(entry)
        return unique[:MAX_HITS_PER_PAGE]

    def detect_cached(self, key: str, text: str, allow_phrase: bool = True) -> list[dict]:
        with self._lock:
            stamp = (self._version, len(text), hash(text))
            hit = self._cache.get(key)
            if hit and hit[0] == stamp:
                return hit[1]
        cache_key = key if allow_phrase else f"{key}:nophrase"
        with self._lock:
            hit = self._cache.get(cache_key)
            if hit and hit[0] == stamp:
                return hit[1]
        result = self.detect(text, allow_phrase=allow_phrase)
        with self._lock:
            self._cache[cache_key] = ((self._version, len(text), hash(text)), result)
        return result

    def clear_cache(self) -> None:
        with self._lock:
            self._cache.clear()
