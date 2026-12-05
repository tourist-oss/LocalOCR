/** 逐条校对浮条、整段替换、撤销历史 */
import { $ } from "../../core/dom.js";

export class ReviewFeature {
  async startLexReview(resume = false) {
    if (!this.currentId) {
      this.toast("先打开一页要校对的正文", true);
      return;
    }
    if (this.lexReview && this.lexReview.pageId === this.currentId && !resume) {
      if (this.lexReview.active) {
        this.toast("已经在逐条校对了");
        return;
      }
    }
    if (!resume) {
      await this.refreshLexicon(this.currentId);
      this.lexReview = {
        pageId: this.currentId,
        total: (this.lexHits || []).length,
        skip: new Set(),
        active: false,
        index: 0,
        buttons: [],
      };
    }
    if (!this.lexReview) {
      this.toast("还没有可继续的校对，按 Ctrl+Alt+K 从头开始", true);
      return;
    }
    if (!this.lexReview.active && this.lexReview.pageId !== this.currentId) {
      this.toast("上次的校对在另一页，切回去再按 Ctrl+Alt+K", true);
      return;
    }
    this.lexReview.active = true;
    this.lexReview.index = 0;
    this.showLexReviewItem();
  }

  lexReviewKey(hit) {
    return `${hit.line}:${hit.start}:${hit.word}`;
  }

  currentLexReviewHit() {
    const hits = this.lexHits || [];
    for (const hit of hits) {
      if (!this.lexReview.skip.has(this.lexReviewKey(hit))) return hit;
    }
    return null;
  }

  pauseLexReview(silent = false) {
    if (!this.lexReview || !this.lexReview.active) return;
    this.lexReview.active = false;
    $("lex-review").hidden = true;
    if (!silent) this.toast("已暂停：改完别处按 Ctrl+Alt+K 继续");
  }

  finishLexReview() {
    const done = this.lexReview ? this.lexReview.total : 0;
    this.lexReview = null;
    $("lex-review").hidden = true;
    this.toast(done ? `本页词库校对处理完了（共 ${done} 处）` : "本页没有需要校对的未收录词");
  }

  showLexReviewItem() {
    if (!this.lexReview || !this.lexReview.active) return;
    const hit = this.currentLexReviewHit();
    if (!hit) {
      this.finishLexReview();
      return;
    }
    $("lex-review").hidden = false;
    const ta = this.editor.ta;
    const lines = ta.value.split("\n");
    const span = this.lexHitSpan(hit);
    const lineText = lines[(hit.line || 1) - 1] || "";
    // 整段原文放进可编辑框：用户想直接改字就改这里，改完回车整段写回正文
    this.lexLine = { line: hit.line || 1, base: lineText };
    const ctx = $("lr-context");
    ctx.value = lineText;
    ctx.classList.remove("dirty");
    $("lr-line").textContent = `第 ${hit.line || 1} 段`;
    $("lr-ctx-state").textContent = "原文，可直接改";
    ctx.title = span.text ? `原文里标红的是「${span.text}」` : "";
    this.autoGrowContext();

    const remaining = (this.lexHits || []).filter(
      (h) => !this.lexReview.skip.has(this.lexReviewKey(h)),
    ).length;
    $("lr-progress").textContent = `剩 ${remaining} 处 · 共 ${this.lexReview.total}`;
    const suspect = Boolean(hit.susp_name);
    $("lr-word").textContent =
      span.text && span.text !== hit.word ? `${hit.word} · 整段「${span.text}」` : hit.word;
    if (suspect) {
      const tag = document.createElement("span");
      tag.className = "lr-tag";
      tag.textContent = "疑似专名";
      tag.title = "这本书里出现过不止一次、又不和旁边的字连成别的词，大概率是人名/地名";
      $("lr-word").append(tag);
    }

    const actions = $("lr-actions");
    actions.textContent = "";
    const buttons = [];
    if (suspect) {
      buttons.push({ label: "加入词库", primary: true, run: () => this.reviewAdd(hit) });
    }
    const fixes = Array.isArray(hit.suggest) ? hit.suggest : [];
    for (const fix of fixes.slice(0, 3)) {
      buttons.push({
        label: `改成「${fix.word}」`,
        primary: !suspect,
        run: () => this.applyLexFixAt(hit, fix.word),
      });
    }
    if (!suspect) buttons.push({ label: "加入词库", run: () => this.reviewAdd(hit) });
    buttons.push({ label: "忽略这个词", run: () => this.reviewIgnore(hit) });
    buttons.push({ label: "保留不动", run: () => this.reviewSkip(hit) });
    buttons.forEach((btn, i) => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = "lr-act" + (btn.primary ? " primary" : "") + (i === 0 ? " active" : "");
      el.textContent = btn.label;
      el.addEventListener("click", () => void btn.run());
      el.addEventListener("mouseenter", () => this.setLexReviewIndex(i));
      actions.appendChild(el);
    });
    this.lexReview.buttons = buttons;
    this.lexReview.index = 0;
    this.focusLexReviewHit(hit);
  }

  setLexReviewIndex(index) {
    if (!this.lexReview) return;
    const buttons = $("lr-actions").children;
    if (!buttons.length) return;
    const next = (index + buttons.length) % buttons.length;
    this.lexReview.index = next;
    for (let i = 0; i < buttons.length; i += 1) buttons[i].classList.toggle("active", i === next);
  }

  focusLexReviewHit(hit) {
    const ta = this.editor.ta;
    if (!ta) return;
    const lines = ta.value.split("\n");
    const lineIndex = (hit.line || 1) - 1;
    let base = 0;
    for (let i = 0; i < lineIndex && i < lines.length; i += 1) base += lines[i].length + 1;
    const span = this.lexHitSpan(hit);
    const start = base + span.start;
    const end = base + span.end;
    ta.setSelectionRange(start, end);
    this.editor.scrollToLine(hit.line || 1);
    this.editor.updateCursor();
    // 焦点给编辑框（用户多半是要改这一段的字），并在框里选中标红的词
    const ctx = $("lr-context");
    if (ctx) {
      ctx.focus({ preventScroll: true });
      ctx.setSelectionRange(span.start, span.end);
    }
  }

  async reviewAdd(hit) {
    await this.addLexWords([hit.word], "add");
    await this.afterLexReviewStep();
  }

  async reviewIgnore(hit) {
    await this.addLexWords([hit.word], "ignore");
    await this.afterLexReviewStep();
  }

  reviewSkip(hit) {
    this.lexReview.skip.add(this.lexReviewKey(hit));
    this.showLexReviewItem();
  }

  async afterLexReviewStep() {
    await this.refreshLexicon(this.currentId);
    if (this.lexReview && this.lexReview.active) this.showLexReviewItem();
  }

  onLexReviewKey(event) {
    if (!this.lexReview || !this.lexReview.active) return false;
    const ctx = $("lr-context");
    if (ctx && document.activeElement === ctx) {
      // 上下文里：改过字 → Enter 整段写回；没改 → Enter 执行选中的候选按钮
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        const dirty = Boolean(this.lexLine) && ctx.value !== this.lexLine.base;
        if (dirty) {
          void this.applyContextEdit();
        } else {
          const btn = this.lexReview.buttons[this.lexReview.index];
          if (btn) void btn.run();
        }
        return true;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.showLexReviewItem();
        ctx.blur();
        this.pauseLexReview();
        return true;
      }
      return false;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      this.pauseLexReview();
      return true;
    }
    if (event.key === "ArrowDown" || event.key === "j") {
      event.preventDefault();
      this.setLexReviewIndex(this.lexReview.index + 1);
      return true;
    }
    if (event.key === "ArrowUp" || event.key === "k") {
      event.preventDefault();
      this.setLexReviewIndex(this.lexReview.index - 1);
      return true;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const btn = this.lexReview.buttons[this.lexReview.index];
      if (btn) void btn.run();
      return true;
    }
    return false;
  }

  async applyContextEdit() {
    const hit = this.currentLexReviewHit();
    const ctx = $("lr-context");
    if (!hit || !ctx || !this.lexLine) return;
    const value = ctx.value;
    const base = this.lexLine.base;
    if (value === base) {
      this.reviewSkip(hit);
      return;
    }
    if (!value.trim()) {
      this.toast("整段不能改成空的；不想改就点「保留不动」", true);
      return;
    }
    const ta = this.editor.ta;
    const lines = ta.value.split("\n");
    const lineIndex = this.lexLine.line - 1;
    if (lineIndex < 0 || lineIndex >= lines.length) {
      this.toast("定位不到这一段了，刷新一下再试", true);
      return;
    }
    let start = 0;
    for (let i = 0; i < lineIndex; i += 1) start += lines[i].length + 1;
    const end = start + base.length;
    if (ta.value.slice(start, end) !== base) {
      this.toast("正文在这一段之后被改过了，先刷新再校对", true);
      return;
    }
    ta.setRangeText(value, start, end, "end");
    this.lexHistoryOf(this.currentId).push({
      pageId: this.currentId,
      line: this.lexLine.line,
      start: 0,
      end: base.length,
      before: base,
      after: value,
      manual: true,
    });
    this._lexApplying = true;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    this._lexApplying = false;
    await this.saveCurrent(true);
    await this.refreshLexicon(this.currentId);
    if (this.lexReview && this.lexReview.active) this.showLexReviewItem();
    this.toast("已替换整段（「撤销」可回退）");
  }

  autoGrowContext() {
    const ctx = $("lr-context");
    if (!ctx) return;
    ctx.style.height = "auto";
    ctx.style.height = `${Math.min(ctx.scrollHeight, 140)}px`;
  }

  lexHistoryOf(pageId) {
    const key = pageId || this.currentId;
    if (!this.lexHistory.has(key)) this.lexHistory.set(key, []);
    return this.lexHistory.get(key);
  }

  undoEntryOnce(entry) {
    const ta = this.editor.ta;
    const lines = ta.value.split("\n");
    const lineIndex = (entry.line || 1) - 1;
    if (lineIndex < 0 || lineIndex >= lines.length) return false;
    let base = 0;
    for (let i = 0; i < lineIndex; i += 1) base += lines[i].length + 1;
    const start = base + entry.start;
    const end = start + entry.after.length;
    if (ta.value.slice(start, end) !== entry.after) return false;
    ta.setRangeText(entry.before, start, end, "end");
    return true;
  }

  async undoLexStep() {
    const history = this.lexHistoryOf(this.currentId);
    if (!history.length) {
      this.toast("这一页还没有替换可撤销");
      return;
    }
    const last = history[history.length - 1];
    if (!this.undoEntryOnce(last)) {
      this.toast("正文又改过了，没法定位这一处", true);
      return;
    }
    history.pop();
    this._lexApplying = true;
    this.editor.ta.dispatchEvent(new Event("input", { bubbles: true }));
    this._lexApplying = false;
    await this.saveCurrent(true);
    await this.refreshLexicon(this.currentId);
    if (this.lexReview && this.lexReview.active) this.showLexReviewItem();
    this.toast(`已撤销：「${last.after}」改回「${last.before}」`);
  }

  async undoToStep(index) {
    const history = this.lexHistoryOf(this.currentId);
    if (!history.length) return;
    let done = 0;
    for (let i = history.length - 1; i > index; i -= 1) {
      if (this.undoEntryOnce(history[i])) done += 1;
    }
    history.length = Math.max(0, index + 1);
    this._lexApplying = true;
    this.editor.ta.dispatchEvent(new Event("input", { bubbles: true }));
    this._lexApplying = false;
    await this.saveCurrent(true);
    await this.refreshLexicon(this.currentId);
    if (this.lexReview && this.lexReview.active) this.showLexReviewItem();
    this.renderUndoList();
    this.toast(done ? `已撤销 ${done} 处` : "没有可撤销的改动");
  }

  async undoAllSteps() {
    await this.undoToStep(-1);
  }

  openUndoDialog() {
    const history = this.lexHistoryOf(this.currentId);
    if (!history.length) {
      this.toast("这一页还没有替换记录");
      return;
    }
    $("undo-dialog").hidden = false;
    this.renderUndoList();
  }

  renderUndoList() {
    const box = $("undo-list");
    const history = this.lexHistoryOf(this.currentId);
    box.textContent = "";
    $("undo-title").textContent = `替换历史 · 本页 ${history.length} 步`;
    if (!history.length) {
      const empty = document.createElement("div");
      empty.className = "undo-empty";
      empty.textContent = "这一页还没有替换记录。";
      box.append(empty);
      return;
    }
    history.forEach((entry, index) => {
      const row = document.createElement("div");
      row.className = "undo-row";
      const no = document.createElement("span");
      no.className = "undo-no";
      no.textContent = `#${index + 1}`;
      const body = document.createElement("span");
      body.className = "undo-body";
      body.textContent = `L${entry.line}「${entry.before}」→「${entry.after}」`;
      const go = document.createElement("button");
      go.className = "btn small";
      go.type = "button";
      go.textContent = index === history.length - 1 ? "撤销这一步" : "回到这一步之后";
      go.addEventListener("click", () => {
        // 最后一步 = 撤掉它自己；中间的 = 保留它，撤掉它后面的
        const list = this.lexHistoryOf(this.currentId);
        const target = index === list.length - 1 ? index - 1 : index;
        void this.undoToStep(target);
      });
      row.append(no, body, go);
      box.append(row);
    });
  }
}
