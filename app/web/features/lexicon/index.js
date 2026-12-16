/** 词库：波浪线、建议词、补全、管理面板、专名基准、靶点、质量重识别 */
import { $ } from "../../core/dom.js";
import {
  api,
  pickTextFile,
} from "../../services/index.js";
import { QUALITY_LOW } from "../../config.js";

export class LexiconFeature {
  async refreshLexicon(id) {
    const enabled = !!(this.snapshot && this.snapshot.lexicon && this.snapshot.lexicon.enabled);
    // snapshot.pages 只含图片页（草稿在 drafts 里），用它判断，避免靠 id 前缀猜
    const isImagePage = (this.snapshot?.pages || []).some((item) => item.id === id);
    // 草稿（成稿正文 / 粘贴进来的文本）也能校对：用来快速收集本书专名
    const isDraft = (this.snapshot?.drafts || []).some((item) => item.id === id);
    if (!enabled || !id || (!isImagePage && !isDraft)) {
      this.lexWords = [];
      this.lexHits = [];
      this.targetHits = [];
      this.editor.setLexHits([]);
      this.editor.setTargetHits([]);
      this.updateLexBadge(0);
      this.updateTargetBadge(0);
      return;
    }
    try {
      const data = await api.lexiconPage(id);
      if (this.currentId !== id) return;
      // 请求期间开关可能被关掉：别把已经作废的结果画上去
      if (!(this.snapshot?.lexicon || {}).enabled) {
        this.lexWords = [];
        this.lexHits = [];
        this.targetHits = [];
        this.editor.setLexHits([]);
        this.editor.setTargetHits([]);
        this.updateLexBadge(0);
        this.updateTargetBadge(0);
        return;
      }
      this.lexWords = (data && data.words) || [];
      this.lexHits = (data && data.hits) || [];
      this.targetHits = (data && data.targets) || [];
      this.editor.setLexHits(this.lexHits);
      this.editor.setTargetHits(this.targetHits);
      this.updateLexBadge(this.lexWords.length);
      this.updateTargetBadge(this.targetHits.length);
      this.updateLexStats(data);
      this.updateCanonStats(data.canon);
    } catch (error) {
      this.editor.setLexHits([]);
      this.editor.setTargetHits([]);
      this.updateLexBadge(0);
      this.updateTargetBadge(0);
    }
  }

  updateLexBadge(count) {
    const badge = $("status-lex");
    if (!badge) return;
    const enabled = !!(this.snapshot && this.snapshot.lexicon && this.snapshot.lexicon.enabled);
    badge.hidden = !enabled;
    badge.textContent = `${count} 生词`;
    badge.dataset.count = String(count);
  }

  updateLexStats(data) {
    const line = $("lex-stats");
    if (!line) return;
    const info = data && data.stats ? data.stats : data;
    if (!info || typeof info.base !== "number") return;
    const extra = info.person || info.place
      ? ` · 人名 ${((info.person || 0) / 10000).toFixed(1)} 万 · 地名 ${((info.place || 0) / 10000).toFixed(1)} 万`
      : "";
    line.textContent =
      `基础词典 ${(info.base / 10000).toFixed(1)} 万词${extra} · 我的词库 ${info.user} 个` +
      ` · 本项目 ${info.project} 个 · 忽略 ${info.ignore} 个。` +
      `分词器认为像词、词库里却没有的字串会画橙色波浪线；右键正文可以「加入词库」或「忽略」。`;
  }

  lexHitSpan(hit) {
    const start = hit.span_start === undefined ? hit.start : hit.span_start;
    const end = hit.span_end === undefined ? hit.end : hit.span_end;
    const text = hit.span_text || hit.word;
    return { start, end, text };
  }

  async applyLexFix(item, replacement) {
    if (!item || !replacement || !this.currentId) return;
    const ta = this.editor.ta;
    if (!ta || this.editor.pageId !== this.currentId) return;
    // 面板里传进来的是「词 + 次数」汇总项，真正的行内偏移在 hits 里
    const hit = (this.lexHits || []).find((h) => h.word === item.word);
    if (!hit) {
      this.toast("没找到这个词的位置，先刷新本页", true);
      return;
    }
    const lines = ta.value.split("\n");
    const lineIndex = (hit.line || 1) - 1;
    if (lineIndex < 0 || lineIndex >= lines.length) {
      this.toast("正文已经变了，先刷新本页再改", true);
      return;
    }
    let base = 0;
    for (let i = 0; i < lineIndex; i += 1) base += lines[i].length + 1;
    const span = this.lexHitSpan(hit);
    const start = base + span.start;
    const end = base + span.end;
    if (ta.value.slice(start, end) !== span.text) {
      this.toast("正文已经变了，先刷新本页再改", true);
      return;
    }
    ta.setRangeText(replacement, start, end, "end");
    this._lexApplying = true;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    this._lexApplying = false;
    this.toast(`已把「${span.text}」改成「${replacement}」（Ctrl+Z 可撤销）`);
    await this.saveCurrent(true);
    await this.refreshLexicon(this.currentId);
    if (!$("lex-dialog").hidden) this.openLexDialog();
  }

  async applyLexFixAt(hit, replacement, options = {}) {
    if (!hit || !replacement || !this.currentId) return;
    const ta = this.editor.ta;
    if (!ta) return;
    const lines = ta.value.split("\n");
    const lineIndex = (hit.line || 1) - 1;
    if (lineIndex < 0 || lineIndex >= lines.length) {
      this.toast("正文已经变了，先刷新本页再改", true);
      return;
    }
    let base = 0;
    for (let i = 0; i < lineIndex; i += 1) base += lines[i].length + 1;
    const span = this.lexHitSpan(hit);
    const start = base + span.start;
    const end = base + span.end;
    if (ta.value.slice(start, end) !== span.text) {
      this.toast("正文已经变了，先刷新本页再改", true);
      return;
    }
    ta.setRangeText(replacement, start, end, "end");
    this.lexHistoryOf(this.currentId).push({
      pageId: this.currentId,
      line: hit.line,
      start: span.start,
      end: span.end,
      before: span.text,
      after: replacement,
      manual: Boolean(options.manual),
    });
    this._lexApplying = true;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    this._lexApplying = false;
    await this.saveCurrent(true);
    await this.refreshLexicon(this.currentId);
    if (this.lexReview && this.lexReview.active) this.showLexReviewItem();
    else if (!$("lex-dialog").hidden) this.openLexDialog();
  }

  async completeWords(tail, manual = false) {
    if (!tail || !this.currentId) return { prefix: "", items: [] };
    if (!manual && (this.snapshot?.lexicon || {}).complete === false) return { prefix: "", items: [] };
    try {
      const data = await api.lexiconComplete(tail, manual);
      return data || { prefix: "", items: [] };
    } catch (err) {
      return { prefix: "", items: [] };
    }
  }

  openLexDialog() {
    const box = $("lex-words");
    const words = (this.lexWords || []).slice();
    $("lex-hint").textContent = words.length ? `本页 ${words.length} 个` : "";
    box.textContent = "";
    if (!words.length) {
      const empty = document.createElement("div");
      empty.className = "hint";
      empty.textContent = this.currentId
        ? "本页没有未收录词。"
        : "先打开一页再看；如果没开词库检查，先在设置里勾上。";
      box.appendChild(empty);
    }
    for (const item of words) {
      const chip = document.createElement("button");
      chip.className = "lex-chip";
      chip.type = "button";
      const label = document.createElement("span");
      label.className = "lex-word";
      label.textContent = item.count > 1 ? `${item.word} ×${item.count}` : item.word;
      chip.appendChild(label);
      // 形近词建议：点「→ X」直接替换，仍然是一次明确的人工选择
      const fixes = Array.isArray(item.suggest) ? item.suggest : [];
      for (const fix of fixes) {
        const btn = document.createElement("span");
        btn.className = "lex-fix";
        btn.textContent = `→ ${fix.word}`;
        btn.title = `把「${item.word}」改成「${fix.word}」（替换后可 Ctrl+Z 撤销）`;
        btn.addEventListener("click", (event) => {
          event.stopPropagation();
          void this.applyLexFix(item, fix.word);
        });
        chip.appendChild(btn);
      }
      chip.title = fixes.length
        ? "点击加入词库；Shift+点击忽略；点「→」替换成建议词"
        : "点击加入词库；Shift+点击忽略";
      chip.addEventListener("click", (event) => {
        if (event.target.closest(".lex-fix")) return;
        if (event.shiftKey) void this.addLexWords([item.word], "ignore");
        else void this.addLexWords([item.word], "add");
      });
      box.appendChild(chip);
    }
    $("lex-dialog").hidden = false;
  }

  async addLexWords(words, mode) {
    if (!words || !words.length) return;
    try {
      if (mode === "ignore") {
        const data = await api.lexiconIgnore(words);
        if (data && data.ok) this.toast(`已忽略 ${words.length} 个词`);
      } else {
        const data = await api.lexiconAdd(words, "project");
        if (data && data.ok) this.toast(`已加入词库 ${data.added || words.length} 个`);
      }
    } catch (error) {
      this.toast(error.message, true);
      return;
    }
    await this.refreshLexicon(this.currentId);
    if (!$("lex-dialog").hidden) this.openLexDialog();
  }

  async lexAll(mode) {
    const words = (this.lexWords || []).map((item) => item.word);
    await this.addLexWords(words, mode);
  }

  async importLexicon() {
    const picked = await pickTextFile(".txt,.md,.csv");
    if (!picked || !picked.path) return;
    try {
      const data = await api.lexiconImport(picked.path, "user");
      if (data && data.ok) {
        this.toast(`导入 ${data.added || 0} 个词`);
        this.updateLexStats(data);
        await this.refreshLexicon(this.currentId);
      } else {
        this.toast((data && data.error) || "导入失败", true);
      }
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async openLexManage() {
    $("lex-manage-dialog").hidden = false;
    await this.loadLexManage();
  }

  async loadLexManage() {
    const data = await api.lexiconLists().catch(() => null);
    this._lexLists = data && data.user ? data : { user: [], project: [], ignore: [] };
    this.renderLexManage();
  }

  renderLexManage() {
    const data = this._lexLists || { user: [], project: [], ignore: [] };
    const input = $("lexm-filter");
    const filter = (input && input.value) || "";
    const cols = [
      { scope: "user", box: $("lexm-user"), n: $("lexm-user-n"), words: data.user || [] },
      { scope: "project", box: $("lexm-project"), n: $("lexm-project-n"), words: data.project || [] },
      { scope: "ignore", box: $("lexm-ignore"), n: $("lexm-ignore-n"), words: data.ignore || [] },
    ];
    cols.forEach((col) => {
      const words = filter ? col.words.filter((w) => w.includes(filter)) : col.words;
      col.n.textContent = String(col.words.length);
      col.box.textContent = "";
      if (!words.length) {
        const empty = document.createElement("div");
        empty.className = "lexm-empty";
        empty.textContent = filter ? "没有匹配的词" : "还没有词";
        col.box.append(empty);
        return;
      }
      words.forEach((word) => {
        const row = document.createElement("div");
        row.className = "lexm-word";
        const label = document.createElement("span");
        label.textContent = word;
        label.title = word;
        row.append(label);
        if (col.scope === "ignore") {
          const back = document.createElement("button");
          back.className = "lexm-restore";
          back.type = "button";
          back.textContent = "恢复";
          back.addEventListener("click", () => this.unignoreLexicon([word]));
          row.append(back);
        }
        const del = document.createElement("button");
        del.className = "lexm-x";
        del.type = "button";
        del.textContent = "×";
        del.title = "从这一层删掉";
        del.addEventListener("click", () => this.removeLexiconWord(word, col.scope));
        row.append(del);
        col.box.append(row);
      });
    });
  }

  async removeLexiconWord(word, scope) {
    const res = await api.lexiconRemove(word, scope).catch((err) => ({ ok: false, error: String(err) }));
    if (!res || res.ok === false) {
      this.toast((res && res.error) || "删除失败", true);
      return;
    }
    await this.loadLexManage();
    this.updateLexStats(res.stats || null);
    this.refreshLexicon(this.currentId);
  }

  async unignoreLexicon(words) {
    const res = await api.lexiconUnignore(words).catch((err) => ({ ok: false, error: String(err) }));
    if (!res || res.ok === false) {
      this.toast((res && res.error) || "恢复失败", true);
      return;
    }
    await this.loadLexManage();
    this.updateLexStats(res.stats || null);
    this.refreshLexicon(this.currentId);
    this.toast(`已恢复 ${res.restored || words.length} 个词`);
  }

  async mergeLexicon(from, to) {
    const res = await api.lexiconMerge(from, to).catch((err) => ({ ok: false, error: String(err) }));
    if (!res || res.ok === false) {
      this.toast((res && res.error) || "搬运失败", true);
      return;
    }
    await this.loadLexManage();
    this.updateLexStats(res.stats || null);
    this.refreshLexicon(this.currentId);
    const label = from === "user" ? "我的词库" : "本项目词库";
    const target = to === "user" ? "我的词库" : "本项目词库";
    this.toast(res.moved ? `已把 ${res.moved} 个词从${label}搬到${target}` : "没有可搬的词");
  }

  exportLexiconLists() {
    const lists = this._lexLists || {};
    const scope = (lists.project && lists.project.length) ? "project" : "user";
    const link = document.createElement("a");
    link.href = api.lexicalExportUrl(scope);
    link.download = `lexicon-${scope}.txt`;
    document.body.append(link);
    link.click();
    link.remove();
    this.toast(`已导出${scope === "project" ? "本项目词库" : "我的词库"}`);
  }

  updateCanonStats(canon) {
    const line = $("canon-stats");
    if (!line) return;
    const info = canon || {};
    if (!info.has_base) {
      line.textContent =
        "还没有基准文件。先在「人物基准…」里写清人名（一行一个），之后正文里「杨伊 / 洋伊」这类形近写法会被标出来。";
      return;
    }
    line.textContent =
      `人物 ${info.person || 0} 个 · 设定 ${info.setting || 0} 个。` +
      "正文里和基准形近/同音、又不一样的写法会被标出来，提示改成基准里的写法；不会自动改。";
  }

  async openCanonDialog(kind) {
    this.canonKind = kind === "setting" ? "setting" : "person";
    $("canon-title").textContent = this.canonKind === "setting" ? "设定基准（地点、组织、术语）" : "人物基准（人名、称呼、译名）";
    $("canon-text").value = "";
    $("canon-dialog").hidden = false;
    try {
      const data = await api.canon();
      $("canon-text").value = (this.canonKind === "setting" ? data.setting : data.person) || "";
    } catch (err) {
      this.toast(err.message, true);
    }
    $("canon-text").focus();
  }

  closeCanonDialog() {
    $("canon-dialog").hidden = true;
  }

  async saveCanon() {
    const kind = this.canonKind || "person";
    try {
      const data = await api.canonSave(kind, $("canon-text").value);
      this.updateCanonStats(data.stats);
      this.closeCanonDialog();
      this.toast("基准已保存");
      if (this.currentId) await this.refreshLexicon(this.currentId);
    } catch (err) {
      this.toast(err.message, true);
    }
  }

  updateTargetBadge(count) {
    const badge = $("status-targets");
    if (!badge) return;
    const on = !!(this.snapshot && this.snapshot.lexicon && this.snapshot.lexicon.targets);
    badge.hidden = !on || !count;
    badge.textContent = `${count} 处待核`;
  }

  jumpNextTarget() {
    const hits = this.targetHits || [];
    if (!hits.length) return;
    const ta = this.editor.ta;
    const lines = ta.value.split("\n");
    const offsets = [0];
    for (let i = 0; i < lines.length; i++) offsets.push(offsets[i] + lines[i].length + 1);
    const at = ta.selectionStart;
    const list = hits
      .map((hit) => ({
        ...hit,
        abs: (offsets[hit.line - 1] || 0) + hit.start,
      }))
      .sort((a, b) => a.abs - b.abs);
    const next = list.find((item) => item.abs > at) || list[0];
    ta.focus();
    ta.setSelectionRange(next.abs, next.abs + Math.max(0, next.end - next.start));
    this.editor.scrollToLine(next.line);
    this.editor.updateCursor();
    this.toast(`${next.reason}（第 ${next.line} 行）`);
  }

  updateQuality(data = this.snapshot) {
    const el = $("status-quality");
    if (!el) return;
    const pages = (data && data.pages) || [];
    const page = pages.find((item) => item.id === this.currentId);
    if (!page || page.kind !== "image" || !page.lines) {
      el.hidden = true;
      return;
    }
    const mean = Number(page.mean || 0);
    const low = mean > 0 && mean < QUALITY_LOW;
    el.hidden = false;
    el.textContent = `均分 ${mean.toFixed(3)}`;
    el.classList.toggle("warn", low);
    el.title = low
      ? `本页识别质量偏低（${mean.toFixed(3)} < ${QUALITY_LOW}）：点这里换更准的档位重识，medium 通常少错 6 个点（约慢 3 倍）`
      : `本页识别均分 ${mean.toFixed(3)}（正常，≥ ${QUALITY_LOW}）`;
  }

  async reocrTier(tier, id = this.currentId) {
    const pid = id || this.currentId;
    const page = this.pageEntry(pid);
    if (!page || page.kind !== "image") {
      this.toast("这一页不是图片页，不需要重新识别", "error");
      return;
    }
    const keep = Boolean(page.edited);
    const res = await api.start(tier, [pid], keep, !keep);
    if (!res || res.error) {
      this.toast((res && res.error) || "没法开始识别", "error");
      return;
    }
    this.toast(`正在用 ${tier} 重新识别这一页（${keep ? "保留" : "替换"}你改过的文本）`);
  }

  openQualityMenu(x, y, id = this.currentId) {
    const page = this.pageEntry(id);
    const can = Boolean(page) && page.kind === "image" && !this.snapshot?.running;
    this.menu.open(x, y, [
      { label: "用 medium 重识（更准，约 3 倍慢）", disabled: !can, run: () => this.reocrTier("medium", id) },
      { label: "用 hand 重识（连笔更稳，约 4 倍慢）", disabled: !can, run: () => this.reocrTier("hand", id) },
      { separator: true },
      { label: "用 small 重识（快）", disabled: !can, run: () => this.reocrTier("small", id) },
    ]);
  }
}
