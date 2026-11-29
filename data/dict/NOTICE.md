# data/dict 里的数据来自哪

这些文件是 [pycorrector](https://github.com/shibing624/pycorrector) 1.1.4 自带的词典数据，
本项目**没有**安装 pycorrector 的运行时（它依赖 transformers/datasets 一家子，几百 MB），
只取了数据文件用于词库与形近/同音判断。

| 文件 | 内容 | 来源 |
| --- | --- | --- |
| `word_freq.txt` | 583,280 条 `词 频次 词性` | pycorrector `pycorrector/data/word_freq.txt` |
| `person_name.txt` | 13,661 条人名 + 频次 | `pycorrector/data/person_name.txt` |
| `place_name.txt` | 44,702 条地名 + 频次 | `pycorrector/data/place_name.txt` |
| `same_pinyin.txt` | 同音字组（1672 组） | `pycorrector/data/same_pinyin.txt` |
| `same_stroke.txt` | 笔形聚类字组 | `pycorrector/data/same_stroke.txt` |
| `stroke.txt` | 12235 字的笔顺序列 | `pycorrector/data/stroke.txt` |
| `common_char_set.txt` | 3502 个常用字 | `pycorrector/data/common_char_set.txt` |

pycorrector 以 Apache License 2.0 发布，数据文件随仓库分发。如果你要再分发本项目，
请连同这份说明一起保留。

`word_freq.txt` 与 jieba 的 `dict.txt` 高度重合（并集只多一个词），换用它主要是为了
拿到人名/地名表和形近/同音字组；词库规模本身不是重点。
