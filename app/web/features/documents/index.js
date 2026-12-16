// 自动拆分自 app.js 的「文档」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class DocumentsFeature {
  // ------------------------------------------------------------ 文档
  onTabActivate(id) {
    if (!id) {
      this.currentId = null;
      this.editor.clear();
      this.resetImage();
      this.sidebar.setActiveDoc(null);
      this.setMergeMode(false);
      this.setOutlineMode(false);
      return;
    }
    if (id === MERGE_TAB_ID) {
      this.setOutlineMode(false);
      this.setMergeMode(true);
      this.refreshMerge(true);
      return;
    }
    this.setMergeMode(false);
    if (id === OUTLINE_TAB_ID) {
      // 切到大纲前先把没保存的正文落盘，别让它消失
      if (this.currentId && this.editor.dirty) void this.saveCurrent(true);
      this.setOutlineMode(true);
      return;
    }
    this.setOutlineMode(false);
    if (id !== this.currentId) this.openDoc(id);
  }

  onTabClose(id) {
    if (id === MERGE_TAB_ID) {
      if (this.tabs.activeId === null || this.tabs.activeId === undefined) this.setMergeMode(false);
      return;
    }
    if (id === OUTLINE_TAB_ID) {
      if (this.tabs.activeId === null || this.tabs.activeId === undefined) this.setOutlineMode(false);
      return;
    }
    if (this.currentId === id) {
      this.currentId = null;
      this.editor.clear();
      this.resetImage();
      this.sidebar.setActiveDoc(null);
    }
  }

  /** 关窗/刷新前的最后一冲：用 sendBeacon 把编辑器里未保存的正文发给后端（尽力而为）。 */
  flushUnsaved() {
    if (!this.currentId || !this.editor || !this.editor.dirty) return;
    if (this.editor.pageId !== this.currentId) return;
    const isDraft = Boolean(this.currentPage && this.currentPage.draft);
    const url = isDraft ? "/api/draft/save" : "/api/page/save";
    try {
      const blob = new Blob([JSON.stringify({ id: this.currentId, text: this.editor.value })], {
        type: "application/json",
      });
      if (navigator.sendBeacon(url, blob)) this.editor.setDirty(false);
    } catch (_error) {
      // 尽力而为，失败就让用户回到页面后再保存
    }
  }

  /** 清掉当前页的框叠加与原图（切文档/关标签/清空列表时） */
  resetImage() {
    this.currentPage = null;
    this.hidePolish();
    this.boxes = new Map();
    this.activeBox = null;
    this.activeLine = 0;
    this.el.imageOverlay.textContent = "";
    this.el.imageEl.removeAttribute("src");
    this.el.imagePane.hidden = true;   // 没有页就不要再占着右边
    this.updateStaleBadge(null);
    $("error-bar").hidden = true;
    this.originalText = "";
    this.renderCompare();
  }

  /* ---------- 识别原文对照（只读，改过的行标黄） ---------- */

  setCompare(on, persist = true) {
    this.compareOn = !!on;
    document.body.classList.toggle("compare", this.compareOn);
    this.el.comparePane.hidden = !this.compareOn;
    if (persist) this.persistSettings({ show_original: this.compareOn }, false);
    if (this.compareOn) this.renderCompare();
  }

  toggleCompare() {
    this.setCompare(!this.compareOn);
    this.toast(this.compareOn ? "已打开识别原文对照" : "已关闭识别原文对照");
  }

  /** 用「识别原文」和「当前编辑内容」逐行对比，标出被改过的行 */
  renderCompare() {
    if (!this.compareOn) return;
    const body = this.el.compareBody;
    if (!this.compareOn || !this.currentPage) {
      body.textContent = "";
      this.el.compareName.textContent = "识别原文";
      return;
    }
    this.el.compareName.textContent = `${this.currentPage.name} · 识别原文`;
    const before = String(this.originalText ?? "").split("\n");
    const after = this.el.textarea.value.split("\n");
    const note = this.el.compareNote;
    if (note) {
      note.textContent =
        before.length === after.length
          ? "只读 · 改过的行标黄"
          : `行数已变化（原文 ${before.length} 行 / 当前 ${after.length} 行），按行号对齐，仅供参考`;
      note.classList.toggle("warn", before.length !== after.length);
    }
    const frag = document.createDocumentFragment();
    const total = Math.max(before.length, after.length);
    for (let i = 0; i < total; i += 1) {
      const row = document.createElement("div");
      row.className = "cl";
      const no = document.createElement("span");
      no.className = "ln-no";
      no.textContent = String(i + 1);
      const txt = document.createElement("span");
      if (before[i] === undefined) {
        // 当前文本比原文多出来的行：没有可比对的原文
        row.classList.add("missing");
        txt.textContent = "";
      } else {
        txt.textContent = before[i];
        if (before[i] !== (after[i] ?? "")) row.classList.add("changed");
      }
      row.append(no, txt);
      frag.append(row);
    }
    body.textContent = "";
    body.append(frag);
    this.syncCompareScroll();
  }

  syncCompareScroll() {
    if (!this.compareOn) return;
    const ta = this.el.textarea;
    const body = this.el.compareBody;
    const ratio = ta.scrollTop / Math.max(1, ta.scrollHeight - ta.clientHeight);
    body.scrollTop = ratio * Math.max(0, body.scrollHeight - body.clientHeight);
  }

  async openDoc(id, line = 0) {
    if (!id) return;
    if (id === this.currentId && !line) {
      // 点自己这一行不该重新拉取、更不该把没保存的改动冲掉
      if (this.tabs.active !== id) this.tabs.activate(id);
      return;
    }
    if (this.currentId && this.currentId !== id && this.editor.dirty) {
      await this.saveCurrent(true);
    }
    if (this.currentId && this.currentId !== id) {
      // R03：切标签前把滚动位置和光标存下来，回来时还原
      const ta = this.editor.ta;
      this.tabs.saveScroll(this.currentId, ta.scrollTop, ta.selectionStart);
    }
    // 换页**不清空**历史：每页一个独立的撤销栈（历史里的坐标是页内坐标）
    let page;
    // 不能靠 id 前缀判断草稿：图片页 id 是 16 进制哈希，也有 d 开头的（d4fba845fdb6），
    // 一律以 snapshot.pages（只含图片页）为准。
    const imagePages = this.snapshot?.pages || [];
    const isDraft = imagePages.length
      ? !imagePages.some((item) => item.id === id)
      : String(id).startsWith("d");
    try {
      page = isDraft ? await this.draftAsDoc(id) : await api.page(id);
    } catch (error) {
      this.toast(error.message, true);
      return;
    }
    this.currentId = id;
    this.currentPage = page;
    this.activeLine = 0;
    this.sidebar.setActiveDoc(id);

    const opened = this.tabs.open({ id, name: page.name });
    if (!opened) {
      this.toast(`最多同时打开 ${TAB_LIMIT} 个文件，先关掉一个吧`, true);
      return;
    }
    this.tabs.setDirty(id, false);
    this.originalText = typeof page.original === "string" ? page.original : page.text;
    this.editor.load(page);
    this.updateAckButton();
    if (isDraft || (page.kind && page.kind !== "image")) {
      // 稿没有图可对，右侧原图区分屏收起来
      this.el.imagePane.hidden = true;
      this.el.imageEl.removeAttribute("src");
      this.clearOverlay();
    } else {
      this.el.imagePane.hidden = !this.wantsImagePane();
      this.showImage(id, page.name);
    }
    if (line) this.editor.gotoLine(line);
    else {
      const saved = (this.tabs.items || []).find((item) => item.id === id);
      if (saved && typeof saved.scrollTop === "number") {
        const ta = this.editor.ta;
        ta.scrollTop = saved.scrollTop;
        if (typeof saved.caret === "number" && saved.caret <= ta.value.length) {
          ta.setSelectionRange(saved.caret, saved.caret);
        }
        this.editor.syncScroll();
        this.editor.updateCursor();
      }
    }
    this.updateStaleBadge(page);
    this.applyPolish(page);
    this.scheduleOverlay();
    this.renderCompare();
    this.showErrorBar(page);
    this.updateQuality();
    // 换页了：校对先暂停，进度留着，切回来 Ctrl+Alt+K 继续
    if (this.lexReview && this.lexReview.pageId !== page.id) this.pauseLexReview(true);

    // 草稿不在 pages 里，状态栏页码要单独处理（等下一次 state 轮询会慢半拍）
    if (isDraft) {
      const title = (page.draft && page.draft.title) || page.name || '一稿';
      $("status-page").textContent = title;
    }

    await this.refreshLexicon(page.id);
  }

  // ------------------------------------------------------------ 疑似润色行
  /** VLM 档位可能把整句改写成更通顺的版本：后端给出可疑行下标（0 起），这里只做提示 */
  polishLines(page) {
    const lines = page && Array.isArray(page.polish_lines) ? page.polish_lines : [];
    return lines.map((n) => Number(n) + 1).filter((n) => n > 0);
  }

  applyPolish(page) {
    this.polishPage = this.polishLines(page);
    this.polishShown = false;
    const mode = (this.settings && this.settings.polish_display) || "collapse";
    const bar = $("polish-bar");
    this.editor.setPolishHits(mode === "mark" ? this.polishPage : []);
    if (!bar) return;
    if (mode === "off" || !this.polishPage.length) {
      bar.hidden = true;
      return;
    }
    $("polish-text").textContent = `${this.polishPage.length} 行疑似被润色`;
    $("btn-polish-toggle").hidden = mode === "mark";
    bar.hidden = mode !== "collapse";
  }

  /** 折叠条上的「查看」：把可疑行标进正文并跳到第一处 */
  togglePolish() {
    if (!this.polishPage || !this.polishPage.length) return;
    this.polishShown = true;
    this.editor.setPolishHits(this.polishPage);
    const bar = $("polish-bar");
    if (bar) {
      bar.hidden = false;
      $("polish-text").textContent = `${this.polishPage.length} 行疑似被润色（已标出）`;
      $("btn-polish-toggle").hidden = true;
    }
    this.editor.gotoLine(this.polishPage[0]);
  }

  /** 折叠条上的「忽略」：这一页不再提示 */
  hidePolish() {
    this.polishPage = [];
    this.editor.setPolishHits([]);
    const bar = $("polish-bar");
    if (bar) bar.hidden = true;
  }

  /** 拉取当前页的未收录词（词库检查）；失败不影响正文 */  async refreshLexicon(id) {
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

  // ------------------------------------------------------------ 文本稿 / 错误条
  async draftAsDoc(id) {
    const draft = await api.draft(id);
    const text = draft.text || "";
    const chapter = (this.chapters || []).find((item) => item.id === draft.chapterId);
    return {
      id,
      name: draft.title + (chapter ? ` · ${chapter.title}` : ""),
      kind: "text",
      text,
      original: text,
      lines: [],
      mean: 1,
      review: 0,
      chapter: chapter ? chapter.title : "",
      chapterId: draft.chapterId || "",
      draft: true,
    };
  }

  showErrorBar(page) {
    const bar = $("error-bar");
    // 文本页（自己新建/粘贴的）没有图片可识别，不该出现「识别失败/重新指定图片」
    if (page && page.kind === "text") {
      bar.hidden = true;
      $("btn-relink").hidden = true;
      return;
    }
    const missing = Boolean(page && page.missing);
    const failed = Boolean(page && page.status === "error");
    bar.hidden = !failed && !missing;
    if (!failed && !missing) {
      $("btn-relink").hidden = true;
      $("btn-retry-one").hidden = false;
      return;
    }
    if (missing) {
      $("error-text").textContent = "原图找不到了（可能被移动或删除），可以重新指定一张";
      $("btn-relink").hidden = false;
      $("btn-retry-one").hidden = true;
      return;
    }
    const reason =
      (page.error || "").trim().split("\n").filter(Boolean).slice(-1)[0] || "未知错误";
    $("error-text").textContent = `这一页识别失败：${reason.slice(0, 200)}`;
    $("btn-relink").hidden = true;
    $("btn-retry-one").hidden = false;
  }
}
