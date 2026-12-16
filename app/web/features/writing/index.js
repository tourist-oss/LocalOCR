// 自动拆分自 app.js 的「写作」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class WritingFeature {
  // ------------------------------------------------------------ 写作：新建 / 导入 / 大纲 / 资料
  async newVolume() {
    const title = window.prompt("新建卷", `第 ${(this.snapshot?.structure?.volumes?.length || 0) + 1} 卷`);
    if (title == null) return;
    try {
      await api.volumeNew(title.trim());
      this.lastRev = 0;
      await this.refresh();
      this.toast("已新建卷");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async newChapter(volId = "") {
    const structure = this.snapshot?.structure || { volumes: [], chapters: [] };
    const volumes = structure.volumes || [];
    if (!volumes.length) {
      this.toast("先新建一卷", true);
      return;
    }
    const vol = (volId && volumes.find((v) => v.id === volId))
      || (volumes.length === 1 ? volumes[0] : volumes.find((v) => v.id === this.currentPage?.vol) || volumes[0]);
    const title = window.prompt(`在「${vol.title}」下新建章`, `第 ${(structure.chapters?.length || 0) + 1} 章`);
    if (title == null) return;
    try {
      const created = await api.chapterNew(vol.id, title.trim());
      this.lastRev = 0;
      await this.refresh();
      const chap = (created && (created.chapter || created)) || {};
      const draftId = chap.currentDraftId || (chap.draftIds && chap.draftIds[0]) || "";
      if (draftId) await this.openDoc(draftId);
      this.toast("已新建章，顺手建好了「一稿」");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  openChapterFirstDraft(chap) {
    // v5：稿在 snapshot.drafts 里，不再是 kind==="text" 的页面
    const drafts = (this.snapshot?.drafts || [])
      .filter((d) => d.chapterId === chap)
      .sort((a, b) => (a.order || 0) - (b.order || 0));
    if (!drafts.length) {
      this.toast("这一章还没有草稿，用 Ctrl+N 新建一个", true);
      return;
    }
    const chapter = (this.snapshot?.structure?.chapters || []).find((c) => c.id === chap);
    const target = drafts.find((d) => d.id === (chapter && chapter.currentDraftId)) || drafts[0];
    this.openDoc(target.id);
  }

  openDraftMenu(draft, x, y) {
    const items = [
      { label: "打开", run: () => this.openDoc(draft.id) },
      { label: "重命名…", run: () => this.renameDraft(draft) },
      { separator: true },
      { label: "设为当前稿", disabled: draft.current, run: () => this.setDraftFlag(draft, "current") },
      { label: "设为定稿", disabled: draft.status === "final", run: () => this.setDraftFlag(draft, "final") },
      { label: "复制一份", run: () => this.duplicateDraft(draft) },
      { separator: true },
      {
        label: "移到其它章…",
        run: () => this.moveDraft(draft),
        disabled: (this.snapshot?.structure?.chapters || []).length < 2,
      },
      { separator: true },
      { label: "删除这稿", run: () => this.deleteDraft(draft) },
    ];
    this.menu.open(x, y, items);
  }

  async renameDraft(draft) {
    const name = window.prompt("稿名", draft.title || draft.name || "");
    if (name == null || !name.trim()) return;
    try {
      await api.draftRename(draft.id, name.trim());
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async setDraftFlag(draft, which) {
    try {
      if (which === "current") await api.draftCurrent(draft.id);
      else await api.draftFinal(draft.id);
      this.lastRev = 0;
      await this.refresh();
      this.toast(which === "current" ? "已设为当前稿" : "已设为定稿");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async duplicateDraft(draft) {
    try {
      const result = await api.draftDuplicate(draft.id);
      this.lastRev = 0;
      await this.refresh();
      const id = result.draft?.id || result.id;
      if (id) await this.openDoc(id);
      this.toast("已复制一份");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async deleteDraft(draft) {
    if (!window.confirm(`删除「${draft.title || "这稿"}」？正文会一起删掉。`)) return;
    try {
      await api.draftDelete(draft.id);
      this.tabs.close(draft.id);
      this.lastRev = 0;
      await this.refresh();
      this.toast("已删除");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async moveDraft(draft) {
    const chapters = this.snapshot?.structure?.chapters || [];
    const labels = chapters.map((c, i) => `${i + 1}. ${c.title}`).join("\n");
    const pick = window.prompt(`移到哪一章（输入序号）\n${labels}`, "1");
    if (pick == null) return;
    const index = Number(pick) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= chapters.length) return;
    try {
      await api.movePages([draft.id], chapters[index].id);
      this.lastRev = 0;
      await this.refresh();
      this.toast(`已移到「${chapters[index].title}」`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  openBatchMenu(batch, x, y) {
    this.menu.open(x, y, [
      { label: "在「手稿」里打开", run: () => this.openHandDialog() },
      { label: "重命名批次…", run: () => this.renameBatch(batch) },
    ]);
  }

  async renameBatch(batch) {
    const name = window.prompt("批次名", batch.title || "");
    if (name == null || !name.trim()) return;
    try {
      await api.batchRename(batch.id, name.trim());
      this.lastRev = 0;
      await this.refresh(true);
      this.toast("已重命名批次");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async renameAsset(item) {
    const name = window.prompt("新文件名（扩展名可省略）", item.name);
    if (name == null || !name.trim()) return;
    try {
      const result = await api.assetRename(item.name, name.trim());
      this.lastRev = 0;
      await this.refresh(true);
      this.toast(`已改名为「${result.name}」`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async revealAsset(item) {
    const path = this.snapshot?.project?.assetsDir || "";
    if (path) {
      await openPath(path);
      return;
    }
    this.toast("先在「项目」里打开一个项目", true);
  }

  async deleteAssetFile(item) {
    if (!window.confirm(`删除「${item.name}」？\n文件会移到项目里的 assets\\.trash，需要时可以手工找回。`)) return;
    try {
      await api.assetDelete(item.name);
      this.lastRev = 0;
      await this.refresh(true);
      this.toast("已删除（在 assets\\.trash 里）");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  openAssetMenu(item, chapters, x, y) {
    const bindItems = (chapters || []).slice(0, 8).map((chap) => ({
      label: `绑定到「${chap.title}」`,
      run: async () => {
        await api.assetMeta(item.name, { chap: chap.id });
        this.toast(`已绑定到「${chap.title}」`);
        this.lastRev = 0;
        await this.refresh(true);
      },
    }));
    const items = [
      { label: "用系统程序打开", run: () => this.openAsset(item.name) },
      { label: "重命名…", run: () => this.renameAsset(item) },
      { label: "在文件夹中显示", run: () => this.revealAsset(item) },
      { separator: true },
      { label: "标记为脑图", run: () => this.setAssetRole(item.name, "map") },
      { label: "标记为随手记", run: () => this.setAssetRole(item.name, "note") },
      { label: "标记为参考资料", run: () => this.setAssetRole(item.name, "other") },
      { separator: true },
      ...bindItems,
    ];
    items.push({ separator: true });
    items.push({ label: "删除这个文件…", run: () => this.deleteAssetFile(item) });
    if (item.chap) {
      items.push({
        label: "取消章节绑定",
        run: async () => {
          await api.assetMeta(item.name, { chap: "" });
          this.lastRev = 0;
          await this.refresh(true);
        },
      });
    }
    this.menu.open(x, y, items);
  }

  async setAssetRole(name, role) {
    try {
      await api.assetMeta(name, { role });
      this.lastRev = 0;
      await this.refresh(true);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  /** 校对页 → 项目草稿：没项目/没章节时说清楚缺什么 */
  importToDrafts(ids = null, chap = "", draftId = "", mode = "") {
    if (!this.snapshot?.project) {
      this.toast("先建一个项目，才能把文本导入草稿", true);
      return;
    }
    const chapters = this.snapshot?.structure?.chapters || [];
    if (!chapters.length) {
      this.toast("先新建一章，草稿要挂在章下面", true);
      return;
    }
    const targets = ids && ids.length ? ids : this.selectedIds?.size ? [...this.selectedIds] : this.currentId ? [this.currentId] : [];
    if (!targets.length) {
      this.toast("先选一页（或打开一页）再导入", true);
      return;
    }
    this.pendingDraftIds = targets;
    const select = $("draft-chap");
    select.textContent = "";
    for (const chap of chapters) {
      const option = document.createElement("option");
      option.value = chap.id;
      option.textContent = chap.title;
      select.appendChild(option);
    }
    const preferred = chap || this.currentPage?.chap || this.currentPage?.chapterId || chapters[0].id;
    select.value = chapters.some((c) => c.id === preferred) ? preferred : chapters[0].id;
    this.pendingDraftAppend = draftId || "";
    if (mode) {
      const radio = document.querySelector(`input[name="draft-mode"][value="${mode}"]`);
      if (radio) radio.checked = true;
    } else {
      const each = document.querySelector('input[name="draft-mode"][value="each"]');
      if (each) each.checked = true;
    }
    $("draft-title").value = "";
    $("draft-hint").textContent = `把 ${targets.length} 页校对后的文本放进「正文 → 卷 → 章」。`;
    $("draft-dialog").hidden = false;
  }

  async runImportDrafts() {
    const ids = this.pendingDraftIds || [];
    const chap = $("draft-chap").value;
    const mode = document.querySelector('input[name="draft-mode"]:checked')?.value || "each";
    const payload = {
      ids,
      chap,
      mode,
      title: $("draft-title").value.trim(),
      keep_image: $("draft-keep").checked,
    };
    if (mode === "append") {
      payload.draft = this.pendingDraftAppend
        || (this.currentPage?.kind === "text" ? this.currentId : "");
    }
    try {
      const result = await api.importDrafts(payload);
      $("draft-dialog").hidden = true;
      await this.afterImport(ids, result.drafts || [], result.created);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  /** 归稿成功后的统一收尾：刷新、打开第一篇、给一个可撤销的提示。
   *  createdIds 只包含「本次真正新建的稿」；追加到已有稿的不在其中——
   *  以前把追加目标也当新建，点「撤销」会把用户原有整篇稿删掉。 */
  async afterImport(pageIds, made, createdIds = null) {
    const first = made[0];
    this.lastRev = 0;
    await this.refresh(true);
    if (first && first.id) await this.openDoc(first.id);
    const freshIds = Array.isArray(createdIds)
      ? createdIds
      : made.filter((d) => !d.appended).map((d) => d.id);
    if (!freshIds.length) {
      this.toast(made.length ? `已追加到「${first.title || "当前稿"}」` : "已归入");
      return;
    }
    const label = made.length ? `已归入 ${made.length} 篇稿` : "已归入";
    this.toast(label, false, {
      label: "撤销",
      run: async () => {
        try {
          const undone = await api.draftUndo([...pageIds], freshIds);
          this.lastRev = 0;
          await this.refresh(true);
          this.toast(undone.message || "已撤销");
        } catch (error) {
          this.toast(error.message, true);
        }
      },
    });
  }

  /** 多页拖到章上时的小选择器：拆成多稿 / 合并成一稿 */
  showDropChooser(x, y, ids, chapId, chapTitle) {
    document.getElementById("drop-chooser")?.remove();
    const box = document.createElement("div");
    box.id = "drop-chooser";
    box.style.left = `${Math.min(x + 8, window.innerWidth - 200)}px`;
    box.style.top = `${Math.min(y + 8, window.innerHeight - 150)}px`;
    const title = document.createElement("div");
    title.className = "dc-title";
    title.textContent = `${ids.length} 页 → ${chapTitle}`;
    box.appendChild(title);
    const mk = (label, run) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      btn.addEventListener("click", async () => {
        box.remove();
        await run();
      });
      box.appendChild(btn);
    };
    mk(`拆成 ${ids.length} 篇稿`, () => this.importDirect(ids, chapId, "each"));
    mk("合并成 1 篇稿", () => this.importDirect(ids, chapId, "merge"));
    mk("再选章节…", () => this.importToDrafts(ids, chapId));
    document.body.appendChild(box);
    const close = (event) => {
      if (!box.contains(event.target)) {
        box.remove();
        document.removeEventListener("mousedown", close, true);
      }
    };
    setTimeout(() => document.addEventListener("mousedown", close, true), 0);
  }

  /** 跳过对话框直接归稿（多页选择器用） */
  async importDirect(ids, chap, mode) {
    try {
      const result = await api.importDrafts({ ids, chap, mode, keep_image: true, title: "" });
      await this.afterImport(ids, result.drafts || [], result.created);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  /** 手稿弹窗：独立浮动窗口，不占侧栏 */
  openHandDialog() {
    const dlg = $("hand-dialog");
    if (!dlg) return;
    dlg.hidden = false;
    this.updateHandDialogMeta();
    this.refresh(true);
    setTimeout(() => $("doc-filter")?.focus(), 60);
  }

  closeHandDialog() {
    const dlg = $("hand-dialog");
    if (dlg) dlg.hidden = true;
  }

  updateHandDialogMeta() {
    const el = $("hand-dialog-meta");
    if (!el) return;
    const pages = this.snapshot?.pages || [];
    const batch = (this.snapshot?.batches || [])[0];
    const done = pages.filter((p) => p.status === "done").length;
    const transferred = pages.filter((p) => p.hand_status === "transferred").length;
    el.textContent = pages.length
      ? `${batch ? batch.title + " · " : ""}${pages.length} 页 · 已识别 ${done} · 已归稿 ${transferred}`
      : "还没有手稿";
  }

  bindHandDialogDrag() {
    const dlg = $("hand-dialog");
    const head = $("hand-drag");
    if (!dlg || !head) return;
    let startX = 0, startY = 0, baseX = 0, baseY = 0, dragging = false;
    head.addEventListener("mousedown", (event) => {
      if (event.target.closest("button")) return;
      const rect = dlg.getBoundingClientRect();
      dlg.style.transform = "none";
      dlg.style.left = `${rect.left}px`;
      dlg.style.top = `${rect.top}px`;
      dragging = true;
      startX = event.clientX;
      startY = event.clientY;
      baseX = rect.left;
      baseY = rect.top;
      event.preventDefault();
    });
    window.addEventListener("mousemove", (event) => {
      if (!dragging) return;
      dlg.style.left = `${baseX + event.clientX - startX}px`;
      dlg.style.top = `${baseY + event.clientY - startY}px`;
    });
    window.addEventListener("mouseup", () => {
      dragging = false;
    });
  }

  /** 底部 [OCR] 工具窗口：一条可拖的页缩略带 */
  renderOcrPanel(pages, batches) {
    const strip = this.el.ocrStrip;
    if (!strip) return;
    const batch = (batches || [])[0];
    const transferred = pages.filter((p) => p.hand_status === "transferred").length;
    this.el.ocrMeta.textContent = batch
      ? `${batch.title} · ${pages.length} 页 · 已归稿 ${transferred}`
      : "还没有手稿";
    strip.textContent = "";
    for (const page of pages) {
      const li = document.createElement("li");
      const hand = page.hand_status || page.status;
      if (hand === "transferred") li.classList.add("transferred");
      if (page.id === this.currentId) li.classList.add("active");
      li.title = `${page.name}${hand === "transferred" ? "（已归稿）" : ""}`;
      const img = document.createElement("img");
      img.loading = "lazy";
      img.alt = "";
      img.src = api.thumbUrl(page.id, 96);
      const st = document.createElement("span");
      st.className = `st ${hand === "transferred" ? "transferred" : page.status === "done" ? "done" : page.status === "error" ? "error" : ""}`;
      const lbl = document.createElement("span");
      lbl.className = "lbl";
      lbl.textContent = (page.name || "").replace(/\.[^.]+$/, "").slice(0, 10);
      img.addEventListener("click", () => this.openDoc(page.id));
      li.addEventListener("dragstart", (event) => {
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData("application/x-localocr-pages", JSON.stringify([page.id]));
        this.dragPageCount = 1;
      });
      li.draggable = true;
      li.appendChild(img);
      li.appendChild(st);
      li.appendChild(lbl);
      strip.appendChild(li);
    }
  }

  toggleOcrPanel(force) {
    const panel = this.el.ocrPanel;
    if (!panel) return;
    const on = typeof force === "boolean" ? force : panel.hidden;
    panel.hidden = !on;
    if (on) this.renderOcrPanel(this.snapshot?.pages || [], this.snapshot?.batches || []);
  }

  /** 手稿页拖到章 / 稿上：读拖拽数据，决定是「新建一稿」还是「追加」 */
  bindProjectDrop() {
    const tree = $("project-tree");
    if (!tree) return;
    const hint = $("drag-hint");
    let current = null;

    const clearDrop = () => {
      tree.querySelectorAll(".drop-ok").forEach((n) => n.classList.remove("drop-ok"));
      if (hint) hint.hidden = true;
      current = null;
    };

    tree.addEventListener("dragover", (event) => {
      const raw = event.dataTransfer?.types?.includes("application/x-localocr-pages");
      if (!raw) return;
      const draftRow = event.target.closest(".draft-row");
      const chapHead = event.target.closest(".tree-chap > .tree-head");
      if (!draftRow && !chapHead) {
        clearDrop();
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      const node = draftRow || chapHead;
      if (current !== node) {
        clearDrop();
        node.classList.add("drop-ok");
        current = node;
      }
      if (hint) {
        const count = (this.dragPageCount || 1);
        hint.textContent = draftRow
          ? `${count} 页 → 追加到「${draftRow.dataset.title || "这一稿"}」`
          : `${count} 页 → 「${chapHead.dataset.title || "这一章"}」（可拆稿或合并）`;
        hint.hidden = false;
        hint.style.left = `${event.clientX + 14}px`;
        hint.style.top = `${event.clientY + 16}px`;
      }
    });

    tree.addEventListener("dragleave", (event) => {
      if (!tree.contains(event.relatedTarget)) clearDrop();
    });

    tree.addEventListener("drop", (event) => {
      const payload = event.dataTransfer?.getData("application/x-localocr-pages");
      if (!payload) return;
      event.preventDefault();
      let ids = [];
      try {
        ids = JSON.parse(payload);
      } catch {
        ids = payload.split(",").filter(Boolean);
      }
      const draftRow = event.target.closest(".draft-row");
      const chapHead = event.target.closest(".tree-chap > .tree-head");
      clearDrop();
      if (!ids.length) return;
      if (draftRow) {
        this.importToDrafts(ids, draftRow.dataset.chap || "", draftRow.dataset.id || "", "append");
      } else if (chapHead) {
        const chapId = chapHead.dataset.nodeId || "";
        const chapTitle = chapHead.dataset.title || "这一章";
        if (ids.length > 1) {
          this.showDropChooser(event.clientX, event.clientY, ids, chapId, chapTitle);
        } else {
          this.importToDrafts(ids, chapId, "", "each");
        }
      }
    });
  }

  /** 没有任何卷章时给个起步结构，省得用户先被「请先创建章节」拦住 */
  async ensureStarterStructure() {
    const st = this.snapshot?.structure || {};
    if ((st.chapters || []).length) return true;
    if (!window.confirm("这个项目还没有卷和章。要自动建「第一卷 / 第一章」吗？")) return false;
    const vol = await api.volumeNew("第一卷");
    const volId = (vol && (vol.volume ? vol.volume.id : vol.id)) || "";
    if (!volId) throw new Error("创建卷失败");
    const chap = await api.chapterNew(volId, "第一章");
    this.lastRev = 0;
    await this.refresh();
    return ((this.snapshot?.structure?.chapters || []).length > 0) || !!(chap && (chap.chapter || chap.id));
  }

  async newTextPage(chap = "") {
    if (!this.snapshot?.project) {
      this.toast("先建一个项目，稿要存在项目里", true);
      return;
    }
    if (!chap && !(await this.ensureStarterStructure())) return;
    const chapters = this.snapshot?.structure?.chapters || [];
    const target = chap
      || this.currentPage?.chapterId
      || (chapters[0] && chapters[0].id)
      || "";
    if (!target) {
      this.toast("先右键「正文」新建一章，稿要挂在章下面", true);
      return;
    }
    const title = window.prompt("新建一稿（标题，留空用「三稿」这类默认名）", "");
    if (title == null) return;
    try {
      const result = await api.draftNew(target, title.trim());
      this.lastRev = 0;
      await this.refresh();
      const id = (result && (result.draft ? result.draft.id : result.id)) || "";
      if (id) await this.openDoc(id);
      this.toast("已新建一稿");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async newBlankPage() {    const title = window.prompt("新建占位页（之后再把图片指定进来）", "待补插图");
    if (title == null) return;
    try {
      this.toast("这个版本没有占位页：直接新建一稿，插图后续再补", true);
      return;
      const result = await api.newPage({ kind: "blank", title: title.trim() || "待补图表", chap: this.currentPage?.chap || "" });
      this.lastRev = 0;
      await this.refresh();
      const pid = (result && (result.draft ? result.draft.id : (result.page ? result.page.id : result.id))) || "";
      if (pid) await this.openDoc(pid);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async importTxt(chap = "") {
    const picked = await pickTextFile();
    if (!picked) return;
    try {
      const chapters = this.snapshot?.structure?.chapters || [];
      const target = chap || this.currentPage?.chapterId || (chapters[0] && chapters[0].id) || "";
      if (!target) {
        this.toast("先右键「正文」新建一章，稿要挂在章下面", true);
        return;
      }
      const result = await api.importPage(picked, target);
      this.lastRev = 0;
      await this.refresh();
      const id = (result && (result.draft ? result.draft.id : result.id)) || "";
      if (id) await this.openDoc(id);
      this.toast("已导入成一稿");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  /** 大纲建章：把一个 .txt/.md 的每行当成一章标题 */
  async outlineFromFile() {
    const picked = await pickTextFile(".txt,.md,.markdown");
    if (!picked) return;
    try {
      // 先让后端解析标题行（预览）。注意不是 api.outline()——那个读的是大纲树
      const preview = await api.pagesOutline(picked, true);
      const titles = preview.titles || [];
      if (!titles.length) {
        this.toast("这个文件里没有可用的标题行", true);
        return;
      }
      const head = titles.slice(0, 8).join("\n");
      const more = titles.length > 8 ? "\n…" : "";
      const ok = window.confirm(`按大纲新建 ${titles.length} 个章节？\n\n${head}${more}`);
      if (!ok) return;
      const volumes = this.snapshot?.structure?.volumes || [];
      let volId = (volumes[0] && volumes[0].id) || "";
      if (!volId) {
        // 没有卷先建一个；章节必须挂在卷下面
        const vol = await api.volumeNew("第一卷");
        volId = (vol && (vol.volume?.id || vol.id)) || "";
        if (!volId) throw new Error("创建卷失败");
      }
      // 建成真正的章（每章自动带一篇「一稿」）；不能用 createPages——
      // 那个走 v4 的虚拟文本页，不进 v5 的 drafts，正文树里看不到（曾报「新建后稿子消失」）
      let created = 0;
      for (const title of titles) {
        const row = await api.chapterNew(volId, title);
        if (row && (row.chapter || row.id)) created += 1;
      }
      this.lastRev = 0;
      await this.refresh(true);
      this.toast(`已新建 ${created} 章（每章带一篇草稿）`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  // 从剪贴板新建：有文字就建文本页；没有文字时提示用户先复制
  async clipboardTextPage() {
    let text = "";
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        text = await navigator.clipboard.readText();
      }
    } catch {
      /* 无权限时下面统一提示 */
    }
    if (!text || !text.trim()) {
      this.toast("剪贴板里没有文字。图片请用「添加图片」，之后右键指定", true);
      return;
    }
    const firstLine = text.split("\n").find((line) => line.trim()) || "来自剪贴板";
    const preview = text.trim().replace(/\s+/g, " ").slice(0, 80);
    const go = window.confirm(
      `从剪贴板新建一稿？\n\n共 ${text.trim().length} 字：${preview}${text.trim().length > 80 ? "…" : ""}\n\n`
      + "（只想把这段粘到当前稿里：点进正文按 Ctrl+V，或在正文里按 Ctrl+Shift+V）"
    );
    if (!go) return;
    const title = window.prompt("新稿标题（留空用「一稿 / 二稿…」）", firstLine.trim().slice(0, 30));
    if (title == null) return;
    try {
      const chapters = this.snapshot?.structure?.chapters || [];
      const target = this.currentPage?.chapterId || (chapters[0] && chapters[0].id) || "";
      if (!target) {
        this.toast("先右键「正文」新建一章，稿要挂在章下面", true);
        return;
      }
      const result = await api.draftNew(target, title.trim() || "来自剪贴板", text);
      this.lastRev = 0;
      await this.refresh();
      const pid = (result && (result.draft ? result.draft.id : (result.page ? result.page.id : result.id))) || "";
      if (pid) await this.openDoc(pid);
      this.toast("已从剪贴板新建");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async refreshAssets() {
    try {
      const data = await api.assets();
      this.assets = data.items || [];
      this.lastRev = 0;
      await this.refresh(true);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async addAssets() {
    const picked = await pickFilesAny();
    if (!picked || !picked.length) return;
    try {
      const result = await api.addAssets(picked);
      await this.refreshAssets();
      this.lastRev = 0;
      await this.refresh();
      this.toast(`已加入资料库：${result.added || picked.length} 个文件`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async openAsset(name) {
    try {
      await api.openAsset(name);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

}
