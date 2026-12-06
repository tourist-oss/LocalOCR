// 自动拆分自 app.js 的「文档工具/右键菜单」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class DocumentToolsFeature {
  // ------------------------------------------------------ 右键菜单
  pageEntry(id) {
    return (this.snapshot?.pages || []).find((p) => p.id === id) || null;
  }

  /** 文档列表右键 */
  openDocMenu(id, x, y) {
    const page = this.pageEntry(id);
    if (!page) return;
    const multi = this.selectedIds.size > 1;
    const running = !!this.snapshot?.running;
    this.menu.open(x, y, [
      { label: "打开", run: () => this.openDoc(id) },
      {
        label: multi ? `用当前设置重新识别这 ${this.selectedIds.size} 页` : "重新识别这一页",
        disabled: running,
        run: () => this.batchReocr ? (multi ? this.batchReocr() : this.retry([id])) : this.retry([id]),
      },
      { label: "重新指定图片…", run: async () => { await this.openDoc(id); this.relinkCurrent(); } },
      { separator: true },
      {
        label: "用 medium 重识（更准，约 3 倍慢）",
        disabled: running || page.kind !== "image",
        run: () => this.reocrTier("medium", id),
      },
      {
        label: "用 hand 重识（连笔更稳，约 4 倍慢）",
        disabled: running || page.kind !== "image",
        run: () => this.reocrTier("hand", id),
      },
      { separator: true },
      { label: "上移", hint: "Alt+↑", disabled: multi, run: () => this.moveDoc(-1) },
      { label: "下移", hint: "Alt+↓", disabled: multi, run: () => this.moveDoc(1) },
      { separator: true },
      { label: "导出这一页…", run: () => this.exportOne(id) },
      { label: "在文件夹中显示", run: () => this.revealPage(id) },
      { separator: true },
      { label: multi ? `移除这 ${this.selectedIds.size} 页` : "从列表移除", run: () => (multi ? this.batchRemove() : this.removePage(id)) },
    ]);
  }

  /** 标签页右键 */
  openTabMenu(id, x, y) {
    const items = this.tabs.items;
    const index = items.findIndex((item) => item.id === id);
    const right = items.slice(index + 1);
    this.menu.open(x, y, [
      { label: "保存", hint: "Ctrl+S", run: () => this.saveCurrent() },
      { label: "重新识别这一页", run: () => this.retry([id]) },
      { separator: true },
      { label: "关闭", hint: "Ctrl+W", run: () => this.tabs.close(id) },
      { label: `关闭其它 ${items.length - 1} 个`, disabled: items.length < 2, run: () => this.closeOtherTabs(id) },
      { label: `关闭右侧 ${right.length} 个`, disabled: !right.length, run: () => right.forEach((item) => this.tabs.close(item.id)) },
      { label: "全部关闭", disabled: !items.length, run: () => this.closeAllTabs() },
    ]);
  }

  closeOtherTabs(keepId) {
    this.tabs.items.filter((item) => item.id !== keepId).forEach((item) => this.tabs.close(item.id));
  }

  closeAllTabs() {
    this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
  }

  /** 原图右键 */
  openImageMenu(x, y) {
    const page = this.currentPage;
    this.menu.open(x, y, [
      { label: "在新窗口打开（置顶）", hint: "Ctrl+Alt+P", disabled: !page, run: () => this.popoutImage() },
      { separator: true },
      { label: "在文件夹中显示", disabled: !page?.path, run: () => this.revealPage(this.currentId) },
      { label: "重新指定图片…", disabled: !this.currentId, run: () => this.relinkCurrent() },
      { separator: true },
      { label: "切到原始图（不做预处理）", hint: "raw", disabled: !page, run: () => this.openRawImage() },
      { label: "还原显示", disabled: !page, run: () => this.showImage(this.currentId, page?.name || "") },
      { separator: true },
      {
        label: this.settings.link_boxes === false ? "显示识别框（文本 ↔ 原图联动）" : "隐藏识别框",
        disabled: !page,
        run: () => this.toggleLinkBoxes(),
      },
    ]);
  }

  /** 原图右键里直接切叠加框，不必进设置（评审 P2-15） */
  toggleLinkBoxes() {
    const next = this.settings.link_boxes === false;
    this.settings.link_boxes = next;
    const checkbox = $("set-link-boxes");
    if (checkbox) checkbox.checked = next;
    this.persistSettings({ link_boxes: next }, false);
    this.scheduleOverlay();
    this.toast(next ? "已显示识别框" : "已隐藏识别框");
  }

  /** 原图单独开一个置顶小窗（桌面壳里是新窗口，浏览器里是新标签） */
  async popoutImage(raw = false) {
    if (!this.currentId) {
      this.toast("先打开一页再开小窗", true);
      return;
    }
    const page = this.currentPage;
    const ok = await openImageViewer(this.currentId, page?.name || "", raw);
    if (!ok) this.toast("没能打开小窗，可以试试桌面版或允许弹出窗口", true);
  }

  openRawImage() {
    if (!this.currentId) return;
    this.el.imageEl.src = api.imageUrl(this.currentId, true);
    this.toast("已显示未经预处理的原始图，叠加框已禁用", false);
    this.scheduleOverlay();
  }

  /** 编辑区右键 */
  openEditorMenu(x, y) {
    const ta = this.el.textarea;
    const hasSelection = ta.selectionEnd > ta.selectionStart;
    const hasDoc = !!this.currentId;
    const line = this.editor.position().line;
    const rawSel = ta.value.slice(ta.selectionStart, ta.selectionEnd).trim();
    // 词的长度上限以后端 MAX_WORD_LEN 为准（经 snapshot.lexicon.max_word_len 下发）
    const lexMaxLen = (this.snapshot?.lexicon || {}).max_word_len || 12;
    const lexWord = rawSel && rawSel.length <= lexMaxLen && !/\s/.test(rawSel) ? rawSel : "";
    this.menu.open(x, y, [
      { label: "撤销", hint: "Ctrl+Z", disabled: !hasDoc, run: () => document.execCommand("undo") },
      { label: "重做", hint: "Ctrl+Y", disabled: !hasDoc, run: () => document.execCommand("redo") },
      { separator: true },
      { label: "剪切", hint: "Ctrl+X", disabled: !hasSelection, run: () => document.execCommand("cut") },
      { label: "复制", hint: "Ctrl+C", disabled: !hasSelection, run: () => document.execCommand("copy") },
      { label: "粘贴", hint: "Ctrl+V", disabled: !hasDoc, run: () => this.pasteIntoEditor() },
      { label: "全选", hint: "Ctrl+A", disabled: !hasDoc, run: () => ta.select() },
      { separator: true },
      { label: "查找选中内容", hint: "Ctrl+F", disabled: !hasSelection, run: () => this.findSelection() },
      { label: "复制全文", run: () => this.copyAll() },
      { label: "在原图中定位这一行", disabled: !hasDoc || !this.overlayClickable(), run: () => this.locateInImage(line) },
      { separator: true },
      { label: "保存", hint: "Ctrl+S", disabled: !hasDoc, run: () => this.saveCurrent() },
      { label: "重新识别这一页", hint: "Ctrl+Shift+R", disabled: !hasDoc || !!this.snapshot?.running, run: () => this.reocrCurrent() },
      { label: "标记这一行为已核对", disabled: !hasDoc, run: () => this.ackLines([line], true) },
      { label: "显示/隐藏识别原文对照", hint: "Ctrl+Alt+D", run: () => { this.toggleCompare(); $("set-original").checked = this.compareOn; } },
      { separator: true },
      { label: lexWord ? `加入词库「${lexWord}」` : "加入词库（先选中一个词）", disabled: !lexWord, run: () => this.addLexWords([lexWord], "add") },
      { label: lexWord ? `忽略「${lexWord}」` : "忽略这个词（先选中）", disabled: !lexWord, run: () => this.addLexWords([lexWord], "ignore") },
      { label: "查看本页未收录词", disabled: !hasDoc, run: () => this.openLexDialog() },
      {
        label: this.lexReview && this.lexReview.pageId === this.currentId && !this.lexReview.active
          ? "继续词库校对" : "词库校对：逐条过一遍本页",
        hint: "Ctrl+Alt+K",
        disabled: !hasDoc,
        run: () => void this.startLexReview(this.lexReview && this.lexReview.pageId === this.currentId),
      },
      {
        label: "暂停词库校对",
        hint: "Esc",
        disabled: !(this.lexReview && this.lexReview.active),
        run: () => this.pauseLexReview(),
      },
    ]);
  }

  /** 行号槽右键：取消/恢复标红 */
  openGutterMenu(line, x, y) {
    const acked = this.editor.ackedLines.has(line);
    const reviewLeft = this.editor.reviewLines.size;
    this.menu.open(x, y, [
      {
        label: acked ? "恢复这一行的复核标记" : "标记为已核对（取消标红）",
        hint: `第 ${line} 行`,
        run: () => this.ackLines([line], !acked),
      },
      {
        label: "标记整页为已核对",
        hint: `${reviewLeft} 行待复核`,
        disabled: reviewLeft === 0,
        run: () => this.ackLines([...this.editor.reviewLines], true),
      },
      { separator: true },
      {
        label: "整页恢复复核标记",
        hint: `${this.editor.ackedLines.size} 行`,
        disabled: this.editor.ackedLines.size === 0,
        run: () => this.ackLines([...this.editor.ackedLines], false),
      },
      { label: "跳到下一处待复核", hint: "F8", run: () => this.nextReview() },
    ]);
  }

  /** 「整页标记已核对」按钮：只在打开图片页且确实有待复核行时可点 */
  updateAckButton() {
    const btn = $("btn-ack-page");
    if (!btn) return;
    const left = this.editor.reviewLines.size;
    const live = Boolean(this.currentPage && this.currentPage.kind === "image" && left > 0);
    btn.disabled = !live;
    btn.textContent = live ? `整页标记已核对（${left} 行）` : "整页标记已核对";
  }

  /** 把这一页所有待复核行一次标成已核对（"扫一眼没大错就过"的快捷路径） */
  async ackWholePage() {
    const lines = [...(this.editor.reviewLines || [])];
    if (!lines.length) {
      this.toast("这一页没有待复核的行");
      return;
    }
    await this.ackLines(lines, true);
  }

  /** 把若干行标记为已核对（或恢复）；服务端会持久化到项目里 */
  async ackLines(lines, acked = true) {
    const id = this.currentId;
    const list = (Array.isArray(lines) ? lines : [lines]).map(Number).filter((n) => n > 0);
    if (!id || !list.length) return;
    try {
      const result = await api.ackLines(id, list, acked);
      this.editor.setAcked(list, acked);
      this.updateAckButton();
      this.lastRev = 0;
      // 剩余行数以编辑器当前视图为准（服务端那份可能在重识别后不同步）
      const left = this.editor.reviewLines.size;
      this.toast(
        acked
          ? `已标为已核对：第 ${list.join("、")} 行${left ? `，本页还剩 ${left} 行` : "，本页已无待复核"}`
          : `已恢复复核标记：第 ${list.join("、")} 行`,
      );
      this.refresh(true);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async exportOne(id) {
    if (this.currentId !== id) await this.openDoc(id);
    this.exportNow("current");
  }

  async revealPage(id) {
    const page = this.pageEntry(id);
    if (!page?.path) {
      this.toast("这一页没有可用的图片路径", true);
      return;
    }
    try {
      await openPath(page.path);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  removePage(id) {
    if (!window.confirm("从列表移除这一页？（不会删除磁盘文件）")) return;
    this.removeSelectedByIds([id]);
  }

  async removeSelectedByIds(ids) {
    try {
      const result = await api.remove(ids);
      ids.forEach((pid) => this.tabs.close(pid));
      if (ids.includes(this.currentId)) {
        this.currentId = null;
        this.editor.clear();
        this.resetImage();
      }
      this.lastRev = 0;
      await this.refresh();
      if (result && result.removed) {
        // 只从列表移除，磁盘文件与已保存的项目文本都还在，给一次撤销机会
        this.toast(`已从列表移除 ${result.removed} 页`, false, {
          label: "撤销",
          run: () => this.undoRemove(),
        });
      }
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async undoRemove() {
    try {
      const result = await api.restore();
      this.lastRev = 0;
      await this.refresh();
      this.toast(result.restored ? `已恢复 ${result.restored} 页` : "没有可恢复的页", !result.restored);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async pasteIntoEditor() {
    const ta = this.el.textarea;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      ta.setRangeText(text, start, end, "end");
      ta.dispatchEvent(new Event("input"));
    } catch {
      // WebView2 有时不给读剪贴板，退回原生粘贴快捷键
      ta.focus();
      this.toast("浏览器不允许读取剪贴板，请用 Ctrl+V", true);
    }
  }

  findSelection() {
    const ta = this.el.textarea;
    const text = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    if (!text) return;
    this.openFind(false);
    $("find-input").value = text;
    $("find-input").dispatchEvent(new Event("input"));
    this.findStep(false);
  }

  async copyAll() {
    const text = this.el.textarea.value;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      this.toast("全文已复制");
    } catch {
      this.el.textarea.select();
      document.execCommand("copy");
      this.toast("全文已复制");
    }
  }

  locateInImage(line) {
    this.activeLine = line;
    this.markActiveBox(line);
    this.highlightBox(line);
    const box = this.boxes?.get?.(line);
    if (box && typeof box.scrollIntoView === "function") {
      box.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }

  updateStaleBadge(page) {
    const badge = this.el.imageStale;
    if (!badge) return;
    const stale = Boolean(page && page.boxes_stale);
    badge.hidden = !stale;
    if (stale) {
      // 后端现在会给一句具体原因（VLM 行数对不上 / 原图尺寸变了），有就照抄
      badge.title = typeof page.boxes_stale === "string"
        ? page.boxes_stale
        : "原图尺寸与识别时不一致，框可能对不上，建议重新识别这一页";
    }
  }

  showImage(id, name) {
    const img = this.el.imageEl;
    img.src = api.imageUrl(id);
    img.style.width = "";
    img.style.maxWidth = "100%";
    this.el.imageName.textContent = name || "原图";
    const pane = this.el.imagePane;
    if (pane.hidden && this.settings.show_image !== false) pane.hidden = false;
    this.scheduleOverlay();
  }

  /** 是否启用「点原图跳文本行」：开关打开且当前页确实有框 */
  overlayClickable() {
    return Boolean(
      this.settings.link_boxes !== false &&
        this.currentPage &&
        (this.currentPage.lines || []).some((line) => line.box && line.box.length === 4)
    );
  }

  toggleImageFit() {
    const img = this.el.imageEl;
    if (img.style.width) {
      img.style.width = "";
      img.style.maxWidth = "100%";
    } else {
      img.style.maxWidth = "none";
      img.style.width = `${this.el.imageStage.clientWidth - 16}px`;
    }
    this.scheduleOverlay();
  }

  /** 图像像素 → 显示层的唯一变换；overlay 与点击反算都用它（坐标系约定见 server.py） */
  computeView() {
    const img = this.el.imageEl;
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    const ew = img.offsetWidth;
    const eh = img.offsetHeight;
    if (!nw || !nh || !ew || !eh) return null;
    const scale = Math.min(ew / nw, eh / nh);
    return { scale, offsetX: (ew - nw * scale) / 2, offsetY: (eh - nh * scale) / 2 };
  }

  /** 切到文本页时把叠加框清干净，免得残留上一次的图 */
  clearOverlay() {
    if (this.el.imageOverlay) this.el.imageOverlay.textContent = "";
    this.boxes = new Map();
    this.activeBox = null;
  }

  renderOverlay() {
    const overlay = this.el.imageOverlay;
    if (!overlay) return;
    const page = this.currentPage;
    const enabled = (this.settings || {}).link_boxes !== false;
    overlay.textContent = "";
    this.boxes = new Map();
    if (!enabled || !page || !page.lines) return;
    const view = this.computeView();
    if (!view) return;
    const fragment = document.createDocumentFragment();
    for (const line of page.lines) {
      const box = line.box;
      if (!box || box.length !== 4) continue;
      const [x1, y1, x2, y2] = box;
      const div = document.createElement("div");
      div.className =
        "line-box" + (line.score < 0.8 ? " strong" : line.score < 0.9 ? " review" : "");
      div.dataset.line = String(line.i);
      div.style.left = `${view.offsetX + x1 * view.scale}px`;
      div.style.top = `${view.offsetY + y1 * view.scale}px`;
      div.style.width = `${Math.max(2, (x2 - x1) * view.scale)}px`;
      div.style.height = `${Math.max(2, (y2 - y1) * view.scale)}px`;
      fragment.appendChild(div);
      this.boxes.set(line.i, div);
    }
    overlay.appendChild(fragment);
    this.markActiveBox(this.activeLine);
  }

  scheduleOverlay() {
    if (this.overlayRaf) return;
    this.overlayRaf = requestAnimationFrame(() => {
      this.overlayRaf = 0;
      this.renderOverlay();    });
  }

  /** 光标所在行 → 原图高亮 + 必要时滚动到该框 */
  markActiveBox(line) {
    if (!this.boxes) return;
    const target = this.boxes.get(line);
    if (this.activeBox && this.activeBox !== target) this.activeBox.classList.remove("active");
    this.activeBox = target || null;
    if (!target) return;
    target.classList.add("active");
    const stage = this.el.imageStage;
    const stageRect = stage.getBoundingClientRect();
    const boxRect = target.getBoundingClientRect();
    if (boxRect.top < stageRect.top + 8 || boxRect.bottom > stageRect.bottom - 8) {
      stage.scrollTop += boxRect.top - stageRect.top - stageRect.height / 3;
    }
  }

  highlightBox(line) {
    if (line === this.activeLine) return;
    this.activeLine = line;
    this.markActiveBox(line);
  }

  /** 点击原图：命中框则跳文本行，否则按 y 最近的一行跳过去 */
  onImageClick(event) {
    const page = this.currentPage;
    if (!page || !page.lines || event.ctrlKey) return;
    const view = this.computeView();
    if (!view) return;
    const rect = this.el.imageEl.getBoundingClientRect();
    const x = (event.clientX - rect.left - view.offsetX) / view.scale;
    const y = (event.clientY - rect.top - view.offsetY) / view.scale;
    let hit = null;
    let nearest = null;
    let nearestDistance = Infinity;
    for (const line of page.lines) {
      const box = line.box;
      if (!box || box.length !== 4) continue;
      if (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]) {
        hit = line;
        break;
      }
      const cy = (box[1] + box[3]) / 2;
      const distance = Math.abs(cy - y);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = line;
      }
    }
    if (hit) {
      this.editor.gotoLine(hit.i);
      return;
    }
    if (nearest) {
      this.editor.gotoLine(nearest.i);
      this.toast("没点在框里，已跳到离得最近的一行");
    }
  }

  async saveCurrent(quiet = false) {
    if (!this.currentId || this.editor.pageId !== this.currentId) return;
    const isDraft = Boolean(this.currentPage && this.currentPage.draft);
    if (isDraft) {
      try {
        await api.draftSave(this.currentId, this.editor.value);
        this.editor.setDirty(false);
        if (this.tabs.active && this.tabs.active.id === this.currentId) this.tabs.setDirty(this.currentId, false);
        if (!quiet) this.toast("已保存");
        this.lastRev = 0;
        await this.refresh();
      } catch (error) {
        this.toast(error.message, true);
      }
      return;
    }
    try {
      await api.save(this.currentId, this.editor.value);
      this.editor.setDirty(false);
      if (this.tabs.active && this.tabs.active.id === this.currentId) {
        this.tabs.setDirty(this.currentId, false);
      }
      if (!quiet) this.toast("已保存");
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  scheduleAutosave() {
    clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => {
      if (this.currentId && this.editor.dirty) this.saveCurrent(true);
    }, 2500);
  }

  async removeActive() {
    if (!this.currentId) return;
    const page = (this.snapshot?.pages || []).find((p) => p.id === this.currentId);
    if (page && !window.confirm(`从列表移除《${page.name}》？（不会删除磁盘文件）`)) return;
    await api.remove([this.currentId]);
    this.tabs.close(this.currentId);
    this.currentId = null;
    this.editor.clear();
    this.lastRev = 0;
    await this.refresh();
  }

  isEdited(id) {
    const row = (this.snapshot?.pages || []).find((page) => page.id === id);
    return Boolean(row && row.edited);
  }
  askReocrMode(editedCount) {
    if (!editedCount) return Promise.resolve("overwrite");
    const dialog = $("reocr-dialog");
    $("reocr-hint").textContent =
      `这 ${editedCount} 页里有你改过的文本，先选一种方式：`;
    dialog.hidden = false;
    const radios = dialog.querySelectorAll('input[name="reocr-mode"]');
    radios[0].checked = true;
    return new Promise((resolve) => {
      const finish = (value) => {
        dialog.hidden = true;
        $("btn-reocr-cancel").removeEventListener("click", onCancel);
        $("btn-reocr-run").removeEventListener("click", onRun);
        resolve(value);
      };
      const onCancel = () => finish(null);
      const onRun = () => {
        const picked = dialog.querySelector('input[name="reocr-mode"]:checked');
        finish(picked ? picked.value : "keep");
      };
      $("btn-reocr-cancel").addEventListener("click", onCancel);
      $("btn-reocr-run").addEventListener("click", onRun);
    });
  }
  async reocrCurrent() {
    if (!this.currentId) return;
    await this.saveCurrent(true);
    const mode = await this.askReocrMode(this.isEdited(this.currentId) ? 1 : 0);
    if (!mode) return;
    try {
      await api.retry([this.currentId], mode === "keep", mode === "overwrite");
      this.toast(mode === "keep" ? "已重新排队：保留你的文本，只重建框" : "已重新排队识别这一页");
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }
  async relinkCurrent() {
    if (!this.currentId) return;
    const path = await pickImage();
    if (!path) return;
    const oldId = this.currentId;
    try {
      const result = await api.relink(oldId, path);
      this.toast(result.message || "已重新指定图片");
      // 换图后页 id 会变（按路径哈希），旧标签要换成新 id，否则再点就是 404
      const newId = result.id || oldId;
      this.lastRev = 0;
      if (newId !== oldId) {
        this.tabs.close(oldId);
        this.currentId = null;
      }
      await this.refresh();
      if (newId !== oldId) await this.openDoc(newId);
    } catch (error) {
      this.toast(error.message, true);
    }
  }
}
