// 文本编辑器内核：行号、低置信高亮、minimap、查找替换、光标追踪
import { THRESHOLDS } from "./config.js";

const PAD_TOP = 8;

export class TextEditor {
  constructor(elements, options = {}) {
    this.ta = elements.textarea;
    this.gutter = elements.gutter;
    this.highlight = elements.highlight;
    this.minimap = elements.minimap;
    this.host = elements.host;
    this.empty = elements.empty;

    this.onDirty = options.onDirty || (() => {});
    this.onCursor = options.onCursor || (() => {});
    this.onContentChange = options.onContentChange || (() => {});

    this.thr = { ...THRESHOLDS };
    this.pageId = null;
    this.lexLayer = elements.lexLayer || null;
    this.lexHits = [];
    this.targetHits = [];
    this.polishHits = [];
    this.completeBox = elements.complete || null;
    this.completer = options.completer || null;
    this.completeItems = [];
    this.completeIndex = 0;
    this.completePrefix = "";
    this.composing = false;
    this._cmpTimer = 0;
    this._cmpAnchor = -1;
    this._cmpSuppress = false;
    this._measureCtx = null;
    this.reviewLines = new Set();
    this.strongLines = new Set();
    this.ackedLines = new Set();
    this.lineScores = [];
    this.lineBoxes = [];
    this.bands = [];
    this.gutterNodes = [];
    this.originalText = "";
    this.dirty = false;
    this._bandTimer = 0;
    this._mmTimer = 0;
    this._layoutData = null;
    this._layoutKey = "";
    this._charW = new Map();

    this._bind();
    this.setFontSize(15);
    this.setFontFamily("mono");
  }

  // ---------------------------------------------------------------- 事件
  _bind() {
    this.ta.addEventListener("input", () => {
      this._layoutData = null;
      this.setDirty(true);
      // 文本变了，旧的词库偏移全部失效，等重新检测
      if (this.lexHits.length) {
        this.lexHits = [];
        this.buildLexLayer();
      }
      this.scheduleBands(350);
      this.scheduleMinimap(120);
      this.updateCursor();
      this.onContentChange();
      this.requestComplete();
    });

    this.ta.addEventListener("scroll", () => {
      this.syncScroll();
      if (this.completeOpen()) this.closeComplete();
    });
    this.ta.addEventListener("keyup", () => this.updateCursor());
    this.ta.addEventListener("click", () => this.updateCursor());
    this.ta.addEventListener("select", () => this.updateCursor());

    // 中文输入法：拼音阶段不能查（value 里还是字母），等组词结束
    this.ta.addEventListener("compositionstart", () => {
      this.composing = true;
      this.closeComplete();
    });
    this.ta.addEventListener("compositionend", () => {
      this.composing = false;
      this.requestComplete();
    });
    this.ta.addEventListener("blur", () => this.closeComplete());

    // 光标挪到别处（方向键、Home/End、鼠标点另一处）就把候选窗收掉
    document.addEventListener("selectionchange", () => {
      if (!this.completeOpen()) return;
      if (document.activeElement !== this.ta) {
        this.closeComplete();
        return;
      }
      if (this.ta.selectionStart !== this._cmpAnchor) this.closeComplete();
    });
    // 点页面其他地方（侧栏、按钮、空白）也收掉
    document.addEventListener("mousedown", (event) => {
      if (!this.completeOpen()) return;
      const target = event.target;
      if (target === this.ta || (this.completeBox && this.completeBox.contains(target))) return;
      this.closeComplete();
    }, true);

    this.ta.addEventListener("keydown", (event) => {
      if (this.completeOpen()) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          this.moveComplete(1);
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          this.moveComplete(-1);
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          this.acceptComplete();
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          this.closeComplete();
          return;
        }
      }
      if (event.key === " " && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        this.requestComplete(true);
        return;
      }
      if (event.key === "Tab" && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        this.insertText("    ");
      }
    });

    this.minimap.addEventListener("mousedown", (event) => {
      const rect = this.minimap.getBoundingClientRect();
      const ratio = (event.clientY - rect.top) / rect.height;
      const total = this.lineCount();
      const line = Math.max(1, Math.min(total, Math.round(ratio * total) + 1));
      this.gotoLine(line);
    });

    // 行号槽点击 = 跳到该行（低置信行复核时比用键盘快）
    this.gutter.addEventListener("click", (event) => {
      const node = event.target.closest(".ln");
      if (!node) return;
      const line = Number(node.dataset.line || 0);
      if (line) this.gotoLine(line);
    });
  }

  // ---------------------------------------------------------------- 加载
  /** 置信度阈值以服务端为准：/api/state.thresholds */
  setThresholds(next) {
    if (!next) return;
    const review = Number(next.review);
    const low = Number(next.low);
    if (!Number.isFinite(review) || !Number.isFinite(low)) return;
    if (review === this.thr.review && low === this.thr.low) return;
    this.thr = { review, low };
    if (this.pageId) this.rebuildAll();
  }

  load(page) {
    this.pageId = page.id;
    this.ta.value = page.text || "";
    this.originalText = this.ta.value;
    this.lexHits = [];
    this.polishHits = [];
    this._layoutData = null;

    this.reviewLines = new Set();
    this.strongLines = new Set();
    this.ackedLines = new Set();
    this.lineScores = [];
    this.lineBoxes = [];
    for (const line of page.lines || []) {
      const at = (line.i || 1) - 1;
      this.lineScores[at] = line.score;
      this.lineBoxes[at] = line.box || [];
      if (line.acked) {
        // 人工确认过的行不再标红，行号槽留个 ✓
        this.ackedLines.add(line.i);
        continue;
      }
      if (line.score < this.thr.low) {
        this.strongLines.add(line.i);
        this.reviewLines.add(line.i);
      } else if (line.score < this.thr.review) {
        this.reviewLines.add(line.i);
      }
    }

    this.empty.hidden = true;
    this.ta.disabled = false;
    this.setDirty(false);
    this.rebuildAll();
    this.ta.scrollTop = 0;
    this.ta.setSelectionRange(0, 0);
    this.syncScroll();
    this.updateCursor();
  }

  clear() {
    this.pageId = null;
    this.ta.value = "";
    this.originalText = "";
    this.lexHits = [];
    this.polishHits = [];
    this.reviewLines.clear();
    this.strongLines.clear();
    this.ackedLines.clear();
    this.lineScores = [];
    this.lineBoxes = [];
    this.rebuildAll();
    this.empty.hidden = false;
    this.onCursor(1, 1, 0);
  }

  // 人工确认某一（几）行：不再标红，行号槽加 ✓；acked=false 恢复按分数的标记
  setAcked(lines, acked = true) {
    const list = Array.isArray(lines) ? lines : [lines];
    for (const raw of list) {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 1) continue;
      const score = this.lineScores[n - 1];
      if (acked) {
        this.ackedLines.add(n);
        this.reviewLines.delete(n);
        this.strongLines.delete(n);
      } else {
        this.ackedLines.delete(n);
        if (typeof score === "number") {
          if (score < this.thr.low) {
            this.reviewLines.add(n);
            this.strongLines.add(n);
          } else if (score < this.thr.review) {
            this.reviewLines.add(n);
          }
        }
      }
    }
    this.buildGutter();
    this.buildBands();
    this.scheduleMinimap(0);
  }

  // ---------------------------------------------------------------- 内容
  get value() {
    return this.ta.value;
  }

  lineCount() {
    return this.ta.value.split("\n").length;
  }

  // ---------------------------------------------------------------- 排版
  /** 可写宽度（内容区，去掉 padding） */
  contentWidth() {
    const style = getComputedStyle(this.ta);
    const padL = parseFloat(style.paddingLeft) || 0;
    const padR = parseFloat(style.paddingRight) || 0;
    return Math.max(40, this.ta.clientWidth - padL - padR - 1);
  }

  /** 隐藏量尺：与正文同宽同字体，用来问浏览器「这一段折成几行」 */
  _probe() {
    if (!this._probeEl) {
      this._probeEl = document.createElement("div");
      this._probeEl.className = "editor-probe";
      this.ta.parentElement.appendChild(this._probeEl);
    }
    return this._probeEl;
  }

  _measureRows(lines, width) {
    if (!lines.length) return [];
    const probe = this._probe();
    const lineH = this.lineHeight();
    const fragment = document.createDocumentFragment();
    for (const text of lines) {
      const row = document.createElement("div");
      // 空段塞零宽空格，保证它至少占一行
      row.textContent = text || "\u200b";
      fragment.appendChild(row);
    }
    probe.style.width = `${width}px`;
    probe.replaceChildren(fragment);
    const out = new Array(lines.length);
    for (let i = 0; i < probe.children.length; i++) {
      const height = probe.children[i].getBoundingClientRect().height;
      out[i] = Math.max(1, Math.round(height / lineH));
    }
    return out;
  }

  /**
   * 排版结果（软换行后同一段会占多个视觉行）：
   * wraps[i] 第 i 段占几行、tops[i] 第 i 段顶部偏移、segOf[i] 第 i 段是第几段（空段为 0）
   */
  layout() {
    const width = this.contentWidth();
    const key = `${width}|${this.fontSize}|${this.fontFamily}`;
    if (this._layoutData && this._layoutKey === key) return this._layoutData;
    const lineH = this.lineHeight();
    const lines = this.ta.value.split("\n");
    const wraps = this._measureRows(lines, width);
    const tops = new Array(lines.length);
    const segOf = new Array(lines.length);
    let y = PAD_TOP;
    let seg = 0;
    for (let i = 0; i < lines.length; i++) {
      const rows = wraps[i] || 1;
      wraps[i] = rows;
      tops[i] = y;
      segOf[i] = lines[i].trim() ? ++seg : 0;
      y += rows * lineH;
    }
    this._layoutData = { wraps, tops, segOf, segCount: seg, height: y, lineH };
    this._layoutKey = key;
    return this._layoutData;
  }

  /** 第 line 段（1 基）的顶部像素 */
  lineTop(line) {
    const data = this.layout();
    const index = Math.max(0, Math.min(data.tops.length - 1, line - 1));
    return data.tops[index] || PAD_TOP;
  }

  /** 第 line 段是第几段（空段返回 0） */
  segmentOf(line) {
    const data = this.layout();
    return data.segOf[Math.max(0, Math.min(data.segOf.length - 1, line - 1))] || 0;
  }

  scrollToLine(line, center = true) {
    const top = this.lineTop(line);
    const view = this.ta.clientHeight;
    this.ta.scrollTop = Math.max(0, center ? top - view / 2 : top);
    this.syncScroll();
  }

  setDirty(dirty) {
    if (this.dirty === dirty) return;
    this.dirty = dirty;
    this.onDirty(dirty);
  }

  setText(text, silent = false) {
    this.ta.value = text;
    this._layoutData = null;
    if (!silent) this.setDirty(true);
    this.rebuildAll();
    this.scheduleMinimap(0);
  }

  insertText(text) {
    const start = this.ta.selectionStart;
    const end = this.ta.selectionEnd;
    this.ta.setRangeText(text, start, end, "end");
    this.ta.dispatchEvent(new Event("input"));
  }

  // ---------------------------------------------------------------- 渲染
  rebuildAll() {
    this._layoutData = null;
    this.buildGutter();
    this.buildBands();
    this.scheduleMinimap(0);
  }

  buildGutter() {
    const data = this.layout();
    const total = data.wraps.length;
    const fragment = document.createDocumentFragment();
    this.gutterNodes = [];
    const lexLines = new Set((this.lexHits || []).map((hit) => hit.line));
    for (let i = 1; i <= total; i++) {
      const node = document.createElement("div");
      const review = this.reviewLines.has(i);
      const strong = this.strongLines.has(i);
      const acked = this.ackedLines.has(i);
      const lex = lexLines.has(i);
      const segNo = data.segOf[i - 1];
      node.className =
        "ln" +
        (review ? " review" : "") +
        (strong ? " strong" : "") +
        (acked ? " acked" : "") +
        (lex && !acked ? " lex" : "");
      node.style.height = `${data.wraps[i - 1] * data.lineH}px`;
      node.textContent = segNo ? String(segNo) : "";
      node.dataset.line = String(i);
      node.dataset.seg = String(segNo);
      // 长稿不为每一段拼 title（几千段的字符串拼接是主要开销），只在复核段上给提示
      if (total <= 400 || review || strong || lex) {
        const score = this.lineScores[i - 1];
        const scoreText = typeof score === "number" ? ` · 置信度 ${score.toFixed(2)}` : "";
        const lexText = lex ? " · 有未收录词" : "";
        const segText = segNo ? `第 ${segNo} 段` : "空段";
        node.title = `${segText}${scoreText}${lexText}（${acked ? "已核对，右键可恢复" : "右键可标记为已核对"}）`;
      }
      fragment.appendChild(node);
      this.gutterNodes.push(node);
    }
    this.gutter.textContent = "";
    if (!this._gutterInner) {
      this._gutterInner = document.createElement("div");
      this._gutterInner.className = "gutter-inner";
    }
    this._gutterInner.textContent = "";
    this._gutterInner.appendChild(fragment);
    this.gutter.appendChild(this._gutterInner);
    this.syncScroll();
  }

  buildBands() {
    const data = this.layout();
    const total = data.wraps.length;
    this.highlight.textContent = "";
    const sizer = document.createElement("div");
    sizer.style.height = `${data.height}px`;
    sizer.style.width = "1px";
    this.highlight.appendChild(sizer);

    this.bands = [];
    const lines = [...this.reviewLines].sort((a, b) => a - b);
    for (const line of lines) {
      if (line < 1 || line > total) continue;
      const band = document.createElement("div");
      band.className = "band" + (this.strongLines.has(line) ? " strong" : "");
      band.style.top = `${data.tops[line - 1]}px`;
      band.style.height = `${data.wraps[line - 1] * data.lineH}px`;
      this.highlight.appendChild(band);
      this.bands.push(band);
    }
    this.syncScroll();
  }

  scheduleBands(delay) {
    clearTimeout(this._bandTimer);
    this._bandTimer = setTimeout(() => {
      this.buildGutter();
      this.buildBands();
    }, delay);
  }

  /** 词库未收录词：hits = [{line, start, end, word}] */
  setLexHits(hits) {
    this.lexHits = Array.isArray(hits) ? hits : [];
    this.buildGutter();
    this.buildLexLayer();
    this.syncScroll();
  }

  /** 人工复核靶点：hits = [{line, start, end, word, kind, reason}] */
  setTargetHits(hits) {
    this.targetHits = Array.isArray(hits) ? hits : [];
    this.buildLexLayer();
    this.syncScroll();
  }

  /** 疑似被模型润色的行：lines = [1 基行号]，整行标出来 */
  setPolishHits(lines) {
    this.polishHits = (Array.isArray(lines) ? lines : []).map((line) => ({
      line: Number(line) || 0,
      start: 0,
      end: 1e6,
      cls: "polish",
      title: "这一行的字数明显多于原图，可能被模型改写过（只提示，不改字）",
    }));
    this.buildLexLayer();
    this.syncScroll();
  }

  /** 两类标记合并成一条序列（词库命中的波浪线优先，靶点用虚线） */
  marks() {
    const out = [];
    for (const hit of this.lexHits || []) {
      out.push({ ...hit, cls: "lex", title: `未收录：${hit.word}` });
    }
    for (const hit of this.targetHits || []) {
      out.push({ ...hit, cls: "tgt", title: hit.reason || "待核对" });
    }
    for (const hit of this.polishHits || []) out.push(hit);
    return out;
  }

  buildLexLayer() {
    if (!this.lexLayer) return;
    const lines = this.ta.value.split("\n");
    const byLine = new Map();
    for (const hit of this.marks()) {
      const at = Number(hit.line) || 0;
      if (!byLine.has(at)) byLine.set(at, []);
      byLine.get(at).push(hit);
    }
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i];
      const hits = (byLine.get(i + 1) || []).slice().sort((a, b) => a.start - b.start);
      let cursor = 0;
      for (const hit of hits) {
        const start = Math.max(cursor, Number(hit.start) || 0);
        const end = Math.min(text.length, Number(hit.end) || 0);
        if (end <= start) continue;
        if (start > cursor) fragment.appendChild(document.createTextNode(text.slice(cursor, start)));
        const span = document.createElement("span");
        span.className = hit.cls;
        span.textContent = text.slice(start, end);
        span.title = hit.title;
        fragment.appendChild(span);
        cursor = end;
      }
      if (cursor < text.length) fragment.appendChild(document.createTextNode(text.slice(cursor)));
      if (i < lines.length - 1) fragment.appendChild(document.createTextNode("\n"));
    }
    this.lexLayer.textContent = "";
    this.lexLayer.appendChild(fragment);
  }

  setCompleter(fn) {
    this.completer = fn;
  }

  // ---------------------------------------------------------------- 输入补全
  completeOpen() {
    return !!this.completeBox && !this.completeBox.hidden;
  }

  closeComplete() {
    clearTimeout(this._cmpTimer);
    if (!this.completeBox) return;
    this.completeBox.hidden = true;
    this.completeBox.textContent = "";
    this.completeItems = [];
    this.completeIndex = 0;
    this.completePrefix = "";
  }

  /** 光标前刚打出来的中文串（1–6 字），送给后端自己找最长能命中的前缀 */
  currentTail() {
    const index = this.ta.selectionStart;
    if (index !== this.ta.selectionEnd) return "";
    const before = this.ta.value.slice(0, index);
    const match = /([\u3400-\u9fff]{1,6})$/.exec(before);
    return match ? match[1] : "";
  }

  requestComplete(manual = false) {
    if (!this.completer || !this.completeBox) return;
    if (this.composing && !manual) return;
    if (this._cmpSuppress && !manual) return;
    clearTimeout(this._cmpTimer);
    const tail = this.currentTail();
    if (!tail) {
      this.closeComplete();
      return;
    }
    const index = this.ta.selectionStart;
    this._cmpAnchor = index;
    this._cmpTimer = setTimeout(async () => {
      let data = null;
      try {
        data = await this.completer(tail, manual);
      } catch (err) {
        data = null;
      }
      // 等结果期间光标动了就别弹了，否则补到错误的位置
      if (this.ta.selectionStart !== index) return;
      this.showComplete(data);
    }, manual ? 0 : 90);
  }

  showComplete(data) {
    const prefix = (data && data.prefix) || "";
    const items = (data && data.items) || [];
    const rows = items
      .filter((item) => item && item.word && item.word !== prefix && String(item.word).startsWith(prefix))
      .slice(0, 8);
    if (!prefix || !rows.length) {
      this.closeComplete();
      return;
    }
    this.completePrefix = prefix;
    this.completeItems = rows;
    this.completeIndex = 0;
    const box = this.completeBox;
    box.textContent = "";
    rows.forEach((item, i) => {
      const row = document.createElement("div");
      row.className = "cmp-item" + (i === 0 ? " active" : "");
      const word = document.createElement("span");
      word.className = "cmp-word";
      word.textContent = item.word;
      const kind = document.createElement("span");
      kind.className = "cmp-kind";
      kind.textContent = item.kind === "project" ? "本书" : item.kind === "user" ? "我的词库" : "词典";
      row.appendChild(word);
      row.appendChild(kind);
      if (item.count) {
        const count = document.createElement("span");
        count.className = "cmp-count";
        count.textContent = `×${item.count}`;
        row.appendChild(count);
      }
      // mousedown 而不是 click：click 前 textarea 会先失焦
      row.addEventListener("mousedown", (event) => {
        event.preventDefault();
        this.acceptComplete(i);
      });
      box.appendChild(row);
    });
    box.hidden = false;
    this.positionComplete();
  }

  moveComplete(step) {
    const total = this.completeItems.length;
    if (!total) return;
    this.completeIndex = (this.completeIndex + step + total) % total;
    [...this.completeBox.children].forEach((row, i) => {
      row.classList.toggle("active", i === this.completeIndex);
    });
  }

  acceptComplete(index = this.completeIndex) {
    const item = this.completeItems[index];
    if (!item) {
      this.closeComplete();
      return;
    }
    const end = this.ta.selectionStart;
    const start = end - this.completePrefix.length;
    this.ta.setRangeText(item.word, start, end, "end");
    this.closeComplete();
    // 刚补完不要立刻又弹一层（否则按完 Enter 马上又出现候选）
    this._cmpSuppress = true;
    clearTimeout(this._cmpSuppressTimer);
    this._cmpSuppressTimer = setTimeout(() => {
      this._cmpSuppress = false;
    }, 300);
    this.ta.dispatchEvent(new Event("input"));
  }

  positionComplete() {
    const box = this.completeBox;
    if (!box) return;
    const style = getComputedStyle(this.ta);
    const padLeft = parseFloat(style.paddingLeft) || 12;
    const padTop = parseFloat(style.paddingTop) || 8;
    const lineH = this.lineHeight();
    const rect = this.ta.getBoundingClientRect();
    const before = this.ta.value.slice(0, this.ta.selectionStart);
    const lineStart = before.lastIndexOf("\n") + 1;
    const lineText = before.slice(lineStart);
    const lineIndex = before.split("\n").length - 1;
    const x = rect.left + padLeft + this._textWidth(lineText) - this.ta.scrollLeft + 1;
    let y = rect.top + padTop + (lineIndex + 1) * lineH - this.ta.scrollTop + 2;
    box.style.left = `${Math.round(x)}px`;
    box.style.top = `${Math.round(y)}px`;
    const height = box.offsetHeight;
    const width = box.offsetWidth;
    if (y + height > window.innerHeight - 8) {
      y = Math.max(8, y - lineH - height - 4);
      box.style.top = `${Math.round(y)}px`;
    }
    if (x + width > window.innerWidth - 8) {
      box.style.left = `${Math.round(Math.max(8, window.innerWidth - width - 8))}px`;
    }
  }

  /** 等宽字体：用 canvas 量前缀宽度，比镜像 DOM 轻 */
  _textWidth(text) {
    if (!text) return 0;
    if (!this._measureCtx) {
      this._measureCtx = document.createElement("canvas").getContext("2d");
    }
    const style = getComputedStyle(this.ta);
    this._measureCtx.font = `${style.fontSize} ${style.fontFamily}`;
    return this._measureCtx.measureText(text).width;
  }

  scheduleMinimap(delay) {
    clearTimeout(this._mmTimer);
    this._mmTimer = setTimeout(() => this.drawMinimap(), delay);
  }

  syncScroll() {
    const top = this.ta.scrollTop;
    // 段号槽、红带层没有自己的滚动容器（内容比 textarea 的 45vh 底部留白短），
    // 用整体平移对齐；之前直接写 scrollTop 在内容不够长时会被钳成 0，滚动时就不跟了。
    if (this._gutterInner) {
      this._gutterInner.style.transform = `translateY(${-top}px)`;
    }
    this.highlight.style.transform = `translateY(${-top}px)`;
    if (this.lexLayer) {
      // 词库层和 textarea 同坐标系：整体平移即可对齐（含横向滚动）
      this.lexLayer.style.transform = `translate(${-this.ta.scrollLeft}px, ${-top}px)`;
    }
    this.drawMinimap();
  }

  refit() {
    this._layoutData = null;
    this._layoutKey = "";
    this.buildBands();
    this.buildGutter();
    this.scheduleMinimap(0);
  }

  // ---------------------------------------------------------------- 外观
  setFontSize(px) {
    this.fontSize = px;
    this._charW = new Map();
    this._layoutData = null;
    const lineH = Math.max(16, Math.round(px * 1.6));
    document.documentElement.style.setProperty("--ed-size", `${px}px`);
    document.documentElement.style.setProperty("--line-h", `${lineH}px`);
    this.refit();
  }

  setFontFamily(kind) {
    this.fontFamily = kind;
    this._charW = new Map();
    this._layoutData = null;
    const mono = '"Cascadia Mono", "Consolas", "Microsoft YaHei UI", monospace';
    const sans = '"Microsoft YaHei UI", "Segoe UI", sans-serif';
    document.documentElement.style.setProperty("--mono", kind === "sans" ? sans : mono);
    this.refit();
  }

  lineHeight() {
    const value = getComputedStyle(document.documentElement).getPropertyValue("--line-h");
    const parsed = parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 24;
  }

  // ---------------------------------------------------------------- 光标
  position() {
    const text = this.ta.value;
    const index = this.ta.selectionStart;
    const before = text.slice(0, index);
    const line = before.split("\n").length;
    const col = index - before.lastIndexOf("\n");
    return { line, seg: this.segmentOf(line), col, index };
  }

  updateCursor() {
    const { line, seg, col, index } = this.position();
    const chars = this.ta.value.replace(/\s/g, "").length;
    this.onCursor(seg, col, chars, line);
  }

  gotoLine(line) {
    const total = this.lineCount();
    const target = Math.max(1, Math.min(total, line));
    const lines = this.ta.value.split("\n");
    let index = 0;
    for (let i = 0; i < target - 1; i++) index += lines[i].length + 1;
    this.ta.focus();
    this.ta.setSelectionRange(index, index + (lines[target - 1] || "").length);
    this.scrollToLine(target);
    this.updateCursor();
  }

  gotoOffset(start, end) {
    this.ta.focus();
    this.ta.setSelectionRange(start, end);
    const before = this.ta.value.slice(0, start);
    const lineIndex = before.split("\n").length;
    this.scrollToLine(lineIndex);
    this.updateCursor();
  }

  // ---------------------------------------------------------------- 查找
  find(query, from, backward = false) {
    if (!query) return null;
    const text = this.ta.value;
    const needle = query.toLowerCase();
    const hay = text.toLowerCase();
    let index;
    if (backward) {
      index = hay.lastIndexOf(needle, Math.max(0, from - 1));
      if (index < 0) index = hay.lastIndexOf(needle);
    } else {
      index = hay.indexOf(needle, from);
      if (index < 0) index = hay.indexOf(needle);
    }
    if (index < 0) return null;
    return { start: index, end: index + query.length };
  }

  countMatches(query) {
    if (!query) return 0;
    const hay = this.ta.value.toLowerCase();
    const needle = query.toLowerCase();
    let count = 0;
    let index = hay.indexOf(needle);
    while (index >= 0) {
      count += 1;
      index = hay.indexOf(needle, index + needle.length);
    }
    return count;
  }

  replaceAll(query, replacement) {
    if (!query) return 0;
    const parts = this.ta.value.split(query);
    const count = parts.length - 1;
    if (count <= 0) return 0;
    this.setText(parts.join(replacement));
    return count;
  }

  // ---------------------------------------------------------------- minimap
  drawMinimap() {
    const canvas = this.minimap;
    const host = canvas.parentElement;
    const width = 64;
    const height = Math.max(1, host.clientHeight);
    if (canvas.width !== width * devicePixelRatio || canvas.height !== height * devicePixelRatio) {
      canvas.width = width * devicePixelRatio;
      canvas.height = height * devicePixelRatio;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const lines = this.ta.value.split("\n");
    const total = Math.max(1, lines.length);
    const step = height / total;
    let maxLen = 1;
    for (const line of lines) maxLen = Math.max(maxLen, line.length);

    const style = getComputedStyle(document.documentElement);
    const dim = style.getPropertyValue("--fg-faint").trim() || "#9aa0a6";
    const danger = style.getPropertyValue("--danger").trim() || "#e5484d";

    ctx.globalAlpha = 0.55;
    const barH = Math.max(1, Math.min(3, step * 0.72));
    for (let i = 0; i < lines.length; i++) {
      const len = lines[i].length;
      if (!len) continue;
      const w = Math.max(1, (len / maxLen) * (width - 10));
      ctx.fillStyle = this.reviewLines.has(i + 1) ? danger : dim;
      ctx.fillRect(4, i * step, w, barH);
    }
    ctx.globalAlpha = 1;

    // 视口框
    const lineH = this.lineHeight();
    const viewTop = this.ta.scrollTop / (total * lineH || 1);
    const viewH = Math.min(1, this.ta.clientHeight / (total * lineH || 1));
    ctx.strokeStyle = "rgba(37, 99, 235, .55)";
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, viewTop * height + 0.5, width - 1, Math.max(6, viewH * height));
  }
}
