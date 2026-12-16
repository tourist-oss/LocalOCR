// 自动拆分自 app.js 的「动作」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ManuscriptActionsFeature {
  // ------------------------------------------------------------ 动作
  async addFiles() {
    if (hasBridge()) {
      const paths = await pickFiles();
      if (!paths || !paths.length) return;
      const result = await api.add(paths);
      this.toast(`已添加 ${result.added} 张${result.skipped ? `，跳过重复 ${result.skipped}` : ""}`);
    } else {
      const results = await uploadDialog(true);
      const ok = results.filter((item) => item.ok).length;
      if (ok) this.toast(`已上传 ${ok} 张`);
      const failed = results.filter((item) => !item.ok);
      if (failed.length) this.toast(failed[0].error || "部分文件上传失败", true);
    }
    this.lastRev = 0;
    await this.refresh();
  }

  async addFolder() {
    if (hasBridge()) {
      const paths = await pickFolder();
      if (!paths || !paths.length) return;
      const result = await api.add(paths);
      this.toast(`已添加 ${result.added} 张${result.skipped ? `，跳过重复 ${result.skipped}` : ""}`);
    } else {
      this.toast("浏览器模式下请逐个选择图片（或拖拽图片进窗口）", true);
    }
    this.lastRev = 0;
    await this.refresh();
  }

  async start() {
    const tier = $("tier-select").value;
    try {
      await api.start(tier);
      this.settings.tier = tier;
      this.persistSettings({ tier });
      this.toast(`开始识别（${tier}）`);
    } catch (error) {
      this.toast(error.message, true);
    }
    this.lastRev = 0;
    await this.refresh();
  }

  async stop() {
    try {
      await api.stop();
      this.toast("正在停止…");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async clearAll() {
    if (!(this.snapshot?.pages || []).length) return;
    if (!window.confirm("清空手稿列表？\n\n只会清掉手稿页和识别结果；卷章结构、正文稿、资料都会保留，磁盘上的文件也不会删。")) return;
    // 清手机稿之前，先把编辑器里没落盘的正文存掉（可能正在改某页/某稿）
    if (this.currentId && this.editor.dirty) await this.saveCurrent(true);
    await api.clear();
    const drafts = new Set((this.snapshot?.drafts || []).map((d) => d.id));
    this.tabs.items.slice().forEach((item) => {
      if (!drafts.has(item.id)) this.tabs.close(item.id);
    });
    if (!drafts.has(this.currentId)) {
      this.currentId = null;
      this.editor.clear();
    }
    this.lastRev = 0;
    await this.refresh();
  }

  async exportNow(preset = "all") {
    const proj = this.snapshot?.project;
    $("export-dir").value = proj && proj.dir ? `${proj.dir}\\exports` : "";
    $("export-merge").checked = false;
    document.querySelector('input[name="export-mode"][value="files"]').checked = true;
    this.renderExportTree(preset);
    this.renderExportChapters();
    this.syncExportMode();
    $("export-dialog").hidden = false;
  }

  /** 两种导出模式切换：文件 / 写入章节 */
  syncExportMode() {
    const mode = (document.querySelector('input[name="export-mode"]:checked') || {}).value || "files";
    $("export-files-pane").hidden = mode !== "files";
    $("export-chapter-pane").hidden = mode !== "chapter";
    $("btn-export-run").textContent = mode === "chapter" ? "写入章节" : "开始导出";
    $("btn-export-run").disabled = mode === "chapter"
      ? !this.exportPages().length || !$("export-chapter-select").value
      : ![...document.querySelectorAll("#export-tree input[type=checkbox]")].some((b) => b.checked);
  }

  /** 章节模式：目标章下拉 */
  renderExportChapters() {
    const sel = $("export-chapter-select");
    if (!sel) return;
    const chapters = this.snapshot?.structure?.chapters || [];
    const volumes = this.snapshot?.structure?.volumes || [];
    const drafts = this.snapshot?.drafts || [];
    const volTitle = (id) => (volumes.find((v) => v.id === id) || {}).title || "正文";
    sel.textContent = "";
    for (const chap of chapters) {
      const own = drafts.filter((d) => d.chapterId === chap.id);
      const opt = document.createElement("option");
      opt.value = chap.id;
      opt.textContent = `${volTitle(chap.vol)} › ${chap.title}${own.length ? "" : "（空章，将自动建一稿）"}`;
      sel.appendChild(opt);
    }
    if (!chapters.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "还没有章节：先在项目树里新建卷和章";
      sel.appendChild(opt);
    }
  }

  /** 章节模式：要写入的手稿页 */
  exportPages() {
    const pages = this.snapshot?.pages || [];
    const scope = (document.querySelector('input[name="export-pages"]:checked') || {}).value || "proofed";
    if (scope === "current") return this.currentId ? pages.filter((p) => p.id === this.currentId) : [];
    if (scope === "selected") return pages.filter((p) => this.selectedIds.has(p.id));
    return pages.filter((p) => (p.hand_status === "proofed" || p.hand_status === "recognized" || p.status === "done"));
  }


  /** 导出弹窗里的「卷 → 章」勾选树 */
  renderExportTree(preset = "all") {
    const list = $("export-tree");
    if (!list) return;
    const chapters = this.snapshot?.structure?.chapters || [];
    const volumes = this.snapshot?.structure?.volumes || [];
    const drafts = this.snapshot?.drafts || [];
    const curChap = this.currentPage?.chapterId || "";
    list.textContent = "";
    const volOf = (chap) => (chap.vol && volumes.some((v) => v.id === chap.vol) ? chap.vol : (volumes[0]?.id || ""));
    let picked = 0;
    for (const vol of volumes) {
      const chaps = chapters.filter((c) => volOf(c) === vol.id);
      if (!chaps.length) continue;
      const head = document.createElement("li");
      head.className = "exp-vol";
      head.textContent = vol.title || "未命名卷";
      list.appendChild(head);
      for (const chap of chaps) {
        const own = drafts.filter((d) => d.chapterId === chap.id);
        const chosen = own.find((d) => d.id === chap.finalDraftId) || own.find((d) => d.id === chap.currentDraftId) || own[own.length - 1];
        const li = document.createElement("li");
        li.className = `exp-chap${own.length ? "" : " empty"}`;
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = chap.id;
        cb.checked = preset === "current" ? chap.id === curChap : Boolean(own.length && chosen && chosen.chars > 0);
        cb.disabled = !own.length;
        cb.addEventListener("change", () => this.updateExportSum());
        const name = document.createElement("span");
        name.className = "ec-name";
        name.textContent = chap.title || "未命名章";
        const meta = document.createElement("span");
        meta.className = "ec-meta";
        meta.textContent = own.length ? `${chosen ? chosen.title : ""} · ${chosen ? chosen.chars : 0} 字` : "无稿";
        li.appendChild(cb);
        li.appendChild(name);
        li.appendChild(meta);
        li.addEventListener("click", (event) => {
          if (event.target !== cb && !cb.disabled) cb.checked = !cb.checked;
          this.updateExportSum();
        });
        list.appendChild(li);
      }
    }
    if (!list.children.length) {
      const li = document.createElement("li");
      li.className = "exp-vol";
      li.textContent = "还没有卷和章：先建章写点内容";
      list.appendChild(li);
    }
    this.updateExportSum();
  }

  updateExportSum() {
    const boxes = [...document.querySelectorAll("#export-tree input[type=checkbox]")].filter((b) => b.checked);
    const chapters = this.snapshot?.structure?.chapters || [];
    const drafts = this.snapshot?.drafts || [];
    let chars = 0;
    for (const box of boxes) {
      const chap = chapters.find((c) => c.id === box.value) || {};
      const own = drafts.filter((d) => d.chapterId === box.value);
      const chosen = own.find((d) => d.id === chap.finalDraftId) || own.find((d) => d.id === chap.currentDraftId) || own[own.length - 1];
      chars += chosen ? chosen.chars : 0;
    }
    const sum = $("export-sum");
    if (sum) sum.textContent = boxes.length ? `已选 ${boxes.length} 章 · 约 ${chars} 字` : "未选任何章";
    const btn = $("btn-export-run");
    if (btn) btn.disabled = !boxes.length;
  }

  draftsCount() {
    return (this.snapshot?.drafts || []).length;
  }

  async runExport() {
    const mode = (document.querySelector('input[name="export-mode"]:checked') || {}).value || "files";
    if (mode === "chapter") {
      return this.writeToChapter();
    }
    const ids = [...document.querySelectorAll("#export-tree input[type=checkbox]")]
      .filter((b) => b.checked)
      .map((b) => b.value);
    if (!ids.length) return this.toast("至少勾选一章", true);
    if (!this.snapshot?.project) return this.toast("先打开一个项目", true);
    const dir = $("export-dir").value.trim();
    const result = await api.exportBuild({ dir, scope: "chapter", ids, merge: $("export-merge").checked, sep: "blank", marks: false });
    $("export-dialog").hidden = true;
    const tail = result.merged ? "（含合并文本）" : "";
    this.toast(`已导出 ${result.count} 篇到 ${result.dir}${tail}`, false, {
      label: "打开文件夹",
      run: () => openPath(result.dir),
    });
    this.refresh(true);
  }

  /** 章节模式：把手稿页正文写进某一章（无稿则自动建一稿） */
  async writeToChapter() {
    const chap = $("export-chapter-select").value;
    if (!chap) return this.toast("先建一章", true);
    const pages = this.exportPages();
    if (!pages.length) return this.toast("没有可写入的手稿页", true);
    const mode = (document.querySelector('input[name="export-write-mode"]:checked') || {}).value || "each";
    const chapObj = (this.snapshot?.structure?.chapters || []).find((c) => c.id === chap) || {};
    const before = (this.snapshot?.drafts || []).filter((d) => d.chapterId === chap).length;
    const own = (this.snapshot?.drafts || []).filter((d) => d.chapterId === chap);
    const appendDraft = chapObj.currentDraftId || (chapObj.finalDraftId || "") || (own[0] ? own[0].id : "");
    if (mode === "append" && !appendDraft) return this.toast("这一章还没有稿可追加", true);
    $("export-dialog").hidden = true;
    try {
      const result = await api.importDrafts({ ids: pages.map((p) => p.id), chap, mode, draft: mode === "append" ? appendDraft : "", keep_image: true, title: "" });
      const made = result.drafts || [];
      const created = Array.isArray(result.created)
        ? result.created
        : made.filter((d) => !d.appended).map((d) => d.id);
      await this.refresh(true);
      if (made.length) await this.openDoc(made[0].id);
      const auto = before === 0 && mode !== "append" ? "（该章原本没有稿，已自动建「一稿」）" : "";
      if (!created.length) {
        // 追加到已有稿：没有可撤销的「新建」，不给撤销（否则会把用户原有整篇稿删掉）
        this.toast(made.length ? `已追加到「${made[0].title || "当前稿"}」` : "已写入");
        return;
      }
      this.toast(`已写入 ${made.length} 篇稿${auto}`, false, {
        label: "撤销",
        run: async () => {
          await api.draftUndo(pages.map((p) => p.id), created);
          await this.refresh(true);
          this.toast("已撤销这次写入");
        },
      });
    } catch (error) {
      this.toast(error.message, true);
    }
  }


}
