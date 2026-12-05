// 自动拆分自 app.js 的「事件绑定」分区；行为与拆分前一致。
import { $ } from "../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../config.js";

export class BindingsFeature {
  // ------------------------------------------------------------ 绑定
  bind() {
    // 活动栏
    for (const button of document.querySelectorAll(".act[data-view]")) {
      button.addEventListener("click", () => {
        const view = button.dataset.view;
        if (view === "outline") {
          this.openOutlineTab();
          return;
        }
        if (view === "manuscript") {
          this.openHandDialog();
          return;
        }
        if (view === "settings") {
          this.sidebar.setView("settings");
          document.documentElement.style.setProperty(
            "--sidebar-w",
            `${this.settings.sidebar_width || 300}px`
          );
          void this.scanLegacy();
          return;
        }
        this.sidebar.setView(view);
      });
    }
    $("btn-toggle-image").addEventListener("click", () => this.toggleImage());
    $("btn-import-draft").addEventListener("click", () => this.importToDrafts());
    $("btn-ack-page")?.addEventListener("click", () => this.ackWholePage());
    $("btn-bind-close")?.addEventListener("click", () => this.closeBindDialog());
    $("btn-bind-cancel")?.addEventListener("click", () => this.closeBindDialog());
    $("bind-vol")?.addEventListener("change", () => this.renderBindChapters());
    $("bind-chap")?.addEventListener("change", () => this.renderBindResults());
    $("bind-search")?.addEventListener("input", () => this.renderBindResults());
    $("btn-draft-cancel").addEventListener("click", () => { $("draft-dialog").hidden = true; });
    $("btn-draft-run").addEventListener("click", () => this.runImportDrafts());

    // 文档工具栏
    $("btn-add-files").addEventListener("click", () => this.addFiles());
    $("btn-add-folder").addEventListener("click", () => this.addFolder());
    $("btn-export").addEventListener("click", () => this.exportNow());
    $("btn-start").addEventListener("click", () => this.start());
    $("btn-stop").addEventListener("click", () => this.stop());
    $("btn-retry-failed").addEventListener("click", () => this.retry());
    $("btn-retry-one").addEventListener("click", () => this.retry(this.currentId ? [this.currentId] : null));
    $("status-panel")?.addEventListener("click", () => this.toggleOcrPanel());
    $("btn-ocr-close")?.addEventListener("click", () => this.toggleOcrPanel(false));
    $("btn-ocr-more")?.addEventListener("click", () => {
      this.openHandDialog();
      this.el.docList?.parentElement?.scrollIntoView({ block: "start" });
    });
    $("btn-error-close").addEventListener("click", () => ($("error-bar").hidden = true));
    $("btn-relink").addEventListener("click", () => this.relinkCurrent());
    $("btn-new-text").addEventListener("click", () => this.newTextPage());
    $("btn-import-txt").addEventListener("click", () => this.importTxt());
    $("btn-outline").addEventListener("click", () => this.outlineFromFile());

    $("btn-outline-add")?.addEventListener("click", () => this.addOutlineNode("", -1, ""));
    $("btn-outline-expand")?.addEventListener("click", () => this.setOutlineCollapsedAll(false));
    $("btn-outline-collapse")?.addEventListener("click", () => this.setOutlineCollapsedAll(true));
    $("outline-filter")?.addEventListener("input", () => this.renderOutline());
    if ($("btn-empty-new")) $("btn-empty-new").addEventListener("click", () => this.newTextPage());
    // 欢迎页
    if ($("btn-welcome-new")) $("btn-welcome-new").addEventListener("click", () => this.createProjectFromWelcome());
    if ($("btn-welcome-open-folder")) $("btn-welcome-open-folder").addEventListener("click", () => this.createProjectWithImages());
    if ($("btn-welcome-skip")) $("btn-welcome-skip").addEventListener("click", () => this.hideWelcome());
    if ($("welcome-filter")) $("welcome-filter").addEventListener("input", (event) => this.filterWelcome(event.target.value));
    for (const nav of document.querySelectorAll(".welcome-nav")) {
      nav.addEventListener("click", () => {
        for (const other of document.querySelectorAll(".welcome-nav")) other.classList.toggle("active", other === nav);
        const help = nav.dataset.go === "help";
        $("welcome-help").hidden = !help;
        $("welcome-list").hidden = help;
        $("welcome-empty").hidden = help || this.welcomeProjects?.length > 0;
        $("welcome-filter").parentElement.hidden = help;
      });
    }
    $("btn-export-pick")?.addEventListener("click", async () => {
      const picked = await pickSaveDir();
      if (picked && picked.length) {
        $("export-dir").value = picked[0];
        this.settings.export_dir = picked[0];
        $("set-export").value = picked[0];
        this.persistSettings({ export_dir: picked[0] });
      }
    });
    document.querySelectorAll('input[name="export-mode"], input[name="export-pages"]').forEach((radio) => {
      radio.addEventListener("change", () => this.syncExportMode());
    });
    $("export-chapter-select")?.addEventListener("change", () => this.syncExportMode());
    $("btn-export-default")?.addEventListener("click", () => {
      const proj = this.snapshot?.project;
      if (!proj?.dir) return this.toast("先打开一个项目", true);
      $("export-dir").value = `${proj.dir}\\exports`;
    });
    $("btn-export-cancel").addEventListener("click", () => ($("export-dialog").hidden = true));
    $("btn-export-run").addEventListener("click", () => this.runExport());
    $("btn-clear").addEventListener("click", () => this.clearAll());
    $("btn-move-up").addEventListener("click", () => this.moveDoc(-1));
    $("btn-move-down").addEventListener("click", () => this.moveDoc(1));

    // 批量条与空状态
    $("btn-batch-up").addEventListener("click", () => this.batchMove(-1));
    $("btn-batch-down").addEventListener("click", () => this.batchMove(1));
    $("btn-batch-reocr").addEventListener("click", () => this.batchReocr());
    $("btn-batch-export").addEventListener("click", () => this.batchExport());
    $("btn-batch-remove").addEventListener("click", () => this.batchRemove());
    $("btn-batch-clear").addEventListener("click", () => this.clearDocSelection());
    $("btn-empty-add").addEventListener("click", () => this.addFiles());
    $("btn-empty-folder").addEventListener("click", () => this.addFolder());
    const unsavedSave = $("btn-unsaved-save");
    if (unsavedSave) unsavedSave.addEventListener("click", () => this.saveAsProjectFromBanner());
    $("tier-select").addEventListener("change", () => this.setTier($("tier-select").value));

    // 项目面板
    $("btn-proj-new").addEventListener("click", () => this.createProject());
    $("btn-proj-close").addEventListener("click", () => this.closeProject());
    const projBar = document.querySelector("#view-project .proj-bar");
    if (projBar) projBar.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      this.openTreeMenu({ kind: "root", id: "", title: "项目" }, event.clientX, event.clientY);
    });
    const tree = $("project-tree");
    if (tree) tree.addEventListener("contextmenu", (event) => {
      // 节点的右键已经 stopPropagation，这里只剩空白处
      event.preventDefault();
      this.openTreeMenu({ kind: "root", id: "", title: "项目" }, event.clientX, event.clientY);
    });
    $("project-chip").addEventListener("click", () => {
      this.sidebar.setView("project");
      this.refreshProjects();
    });

    // 拼接面板
    $("merge-sep").addEventListener("change", async () => {
      await this.refreshMerge(true);
      if (this.snapshot?.project) await api.projectMerge(this.mergeSep(), this.mergeMarks());
    });
    $("merge-marks").addEventListener("change", async () => {
      await this.refreshMerge(true);
      if (this.snapshot?.project) await api.projectMerge(this.mergeSep(), this.mergeMarks());
    });
    $("btn-merge-refresh").addEventListener("click", () => this.refreshMerge());
    $("btn-merge-copy").addEventListener("click", () => this.copyMerge());
    $("btn-merge-export").addEventListener("click", () => this.exportMerge());

    // 设置
    $("set-tier").addEventListener("change", () => this.setTier($("set-tier").value));
    $("set-font").addEventListener("input", () => {
      const size = Number($("set-font").value);
      $("set-font-val").textContent = String(size);
      this.editor.setFontSize(size);
      this.persistSettings({ font_size: size });
    });
    $("set-family").addEventListener("change", () => {
      const family = $("set-family").value;
      this.editor.setFontFamily(family);
      this.persistSettings({ font_family: family });
    });
    $("set-theme").addEventListener("change", () => {
      const theme = $("set-theme").value;
      document.documentElement.dataset.theme = theme;
      this.persistSettings({ theme });
      this.editor.scheduleMinimap(0);
    });
    $("set-image").addEventListener("change", () => this.toggleImage());
    $("set-link-boxes").addEventListener("change", () => {
      this.persistSettings({ link_boxes: $("set-link-boxes").checked });
      this.scheduleOverlay();
    });
    $("set-refine").addEventListener("change", () => {
      this.persistSettings({ refine: $("set-refine").checked }, false);
      this.toast($("set-refine").checked ? "已开启二次识别，下次识别生效" : "已关闭二次识别，下次识别生效");
    });
    $("set-original").addEventListener("change", () => {
      this.setCompare($("set-original").checked, false);
      this.persistSettings({ show_original: $("set-original").checked }, false);
    });
    $("set-lex").addEventListener("change", async () => {
      const on = $("set-lex").checked;
      try {
        const data = await api.lexiconToggle(on);
        this.persistSettings({ lexicon: { enabled: on } }, false);
        // 本地立刻更新 snapshot：refreshLexicon 读的是它，不能等状态轮询
        if (this.snapshot) {
          this.snapshot.lexicon = Object.assign({}, this.snapshot.lexicon || {}, { enabled: on });
        }
        this.updateLexStats(data);
        this.toast(on ? "已开启词库检查：词库外的词会画波浪线" : "已关闭词库检查");
      } catch (error) {
        $("set-lex").checked = !on;
        this.toast(error.message, true);
      }
      await this.refreshLexicon(this.currentId);
    });

    $("set-complete").addEventListener("change", async () => {
      const on = $("set-complete").checked;
      try {
        await api.completeToggle(on);
        this.persistSettings({ complete: { enabled: on } }, false);
        if (this.snapshot) {
          this.snapshot.lexicon = Object.assign({}, this.snapshot.lexicon || {}, { complete: on });
        }
        if (!on) this.editor.closeComplete();
        this.toast(
          on
            ? "已开启输入提示：打出几个字会列候选词，↑↓ 选、Tab/Enter 补上"
            : "已关闭输入提示；仍可按 Ctrl+空格 手动唤出候选"
        );
      } catch (error) {
        $("set-complete").checked = !on;
        this.toast(error.message, true);
      }
    });
    $("set-targets").addEventListener("change", async () => {
      const on = $("set-targets").checked;
      try {
        await api.targetsToggle(on);
        this.persistSettings({ targets: { enabled: on } }, false);
        if (this.snapshot) {
          this.snapshot.lexicon = Object.assign({}, this.snapshot.lexicon || {}, { targets: on });
        }
        await this.refreshLexicon(this.currentId);
        this.toast(on ? "已开启待核靶点：数字日期、生僻字、风格化写法会标虚线" : "已关闭待核靶点");
      } catch (error) {
        $("set-targets").checked = !on;
        this.toast(error.message, true);
      }
    });
    $("status-targets").addEventListener("click", () => this.jumpNextTarget());
    $("status-quality").addEventListener("click", () => {
      const el = $("status-quality");
      const rect = el.getBoundingClientRect();
      this.openQualityMenu(rect.left, rect.top - 6);
    });
    $("btn-lex-manage").addEventListener("click", () => this.openLexManage());
    $("btn-lexm-x").addEventListener("click", () => ($("lex-manage-dialog").hidden = true));
    $("btn-lexm-close").addEventListener("click", () => ($("lex-manage-dialog").hidden = true));
    $("lexm-filter").addEventListener("input", () => this.renderLexManage());
    $("btn-lexm-to-project").addEventListener("click", () => this.mergeLexicon("user", "project"));
    $("btn-lexm-to-user").addEventListener("click", () => this.mergeLexicon("project", "user"));
    $("btn-lexm-export").addEventListener("click", () => this.exportLexiconLists());
    $("btn-canon-person").addEventListener("click", () => this.openCanonDialog("person"));
    $("btn-canon-setting").addEventListener("click", () => this.openCanonDialog("setting"));
    $("btn-canon-x").addEventListener("click", () => this.closeCanonDialog());
    $("btn-canon-cancel").addEventListener("click", () => this.closeCanonDialog());
    $("btn-canon-save").addEventListener("click", () => this.saveCanon());
    $("btn-format").addEventListener("click", () => this.openFormatDialog());
    $("btn-format-x").addEventListener("click", () => ($("format-dialog").hidden = true));
    $("btn-format-cancel").addEventListener("click", () => ($("format-dialog").hidden = true));
    $("btn-format-apply").addEventListener("click", () => this.applyFormat());
    $("lr-history").addEventListener("click", () => this.openUndoDialog());
    $("btn-undo-x").addEventListener("click", () => ($("undo-dialog").hidden = true));
    $("btn-undo-close").addEventListener("click", () => ($("undo-dialog").hidden = true));
    $("btn-undo-all").addEventListener("click", () => this.undoAllSteps());
    $("canon-dialog").addEventListener("click", (event) => {
      if (event.target.id === "canon-dialog") this.closeCanonDialog();
    });
    $("btn-lex-import").addEventListener("click", () => void this.importLexicon());
    $("btn-lex-close").addEventListener("click", () => ($("lex-dialog").hidden = true));
    $("btn-lex-add-all").addEventListener("click", () => void this.lexAll("add"));
    $("btn-lex-ignore-all").addEventListener("click", () => void this.lexAll("ignore"));
    $("lex-dialog").addEventListener("click", (event) => {
      if (event.target === $("lex-dialog")) $("lex-dialog").hidden = true;
    });
    $("btn-hide-compare").addEventListener("click", () => {
      this.setCompare(false);
      $("set-original").checked = false;
    });
    this.el.textarea.addEventListener("scroll", () => this.syncCompareScroll());
    for (const id of ["set-prep-rotate", "set-prep-trim", "set-prep-contrast", "set-prep-deskew"]) {
      $(id).addEventListener("change", () => this.persistSettings({ preprocess: this.readPrep() }, false));
    }
    $("btn-rule-add").addEventListener("click", () => this.addRule());
    $("btn-rule-presets")?.addEventListener("click", () => this.addPresetRules());
    $("btn-rule-apply").addEventListener("click", () => this.applyRulesNow());
    $("btn-settings-export").addEventListener("click", () => this.exportSettingsFile());
    $("btn-mig-scan")?.addEventListener("click", () => void this.scanLegacy());
    $("btn-mig-run")?.addEventListener("click", () => void this.runMigrate());
    $("btn-settings-import").addEventListener("click", () => this.importSettingsFile());
    $("btn-prep-apply").addEventListener("click", () => this.applyPreprocessNow());
    $("btn-pick-export").addEventListener("click", async () => {
      const picked = await pickSaveDir();
      if (!picked || !picked.length) return;
      $("set-export").value = picked[0];
      this.persistSettings({ export_dir: picked[0] });
      this.toast("导出目录已设置");
    });

    // 原图
    $("btn-hide-image").addEventListener("click", () => this.toggleImage());
    $("btn-popout").addEventListener("click", () => this.popoutImage());

    // 右键菜单：编辑区 / 文档列表（列表在 sidebar.js 里回调）
    this.el.textarea.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      this.openEditorMenu(event.clientX, event.clientY);
    });

    // 行号槽右键：直接把这一行标为已核对（取消标红）
    this.el.gutter.addEventListener("contextmenu", (event) => {
      const node = event.target.closest(".ln");
      if (!node) return;
      event.preventDefault();
      this.openGutterMenu(Number(node.dataset.line), event.clientX, event.clientY);
    });
    this.el.imageEl.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      this.openImageMenu(event.clientX, event.clientY);
    });
    document.addEventListener("contextmenu", (event) => {
      // 其它地方右键不再弹系统菜单里一堆无关项，保持安静
      if (event.target.closest("#sidebar, #tabs, #statusbar")) event.preventDefault();
    });
    // 单击：跳到对应的文本行；双击：切换「适宽 / 放大」
    this.el.imageEl.addEventListener("click", (event) => {
      if (this.overlayClickable()) {
        this.onImageClick(event);
        return;
      }
      this.toggleImageFit();
    });
    this.el.imageEl.addEventListener("dblclick", (event) => {
      event.preventDefault();
      this.toggleImageFit();
    });
    this.el.imageEl.addEventListener("load", () => this.scheduleOverlay());
    if (window.ResizeObserver) {
      this.imageObserver = new ResizeObserver(() => this.scheduleOverlay());
      this.imageObserver.observe(this.el.imageStage);
      this.imageObserver.observe(this.el.imageEl);
    }
    $("image-stage").addEventListener("wheel", (event) => {
      if (event.ctrlKey) this.zoomImage(event);
    }, { passive: false });

    // 输出面板
    $("status-panel").addEventListener("click", () => this.togglePanel());
    $("btn-panel-close").addEventListener("click", () => this.togglePanel());

    // 状态栏问题
    $("status-problems").addEventListener("click", () => this.sidebar.setView("problems"));
    $("status-lex").addEventListener("click", () => void this.startLexReview(false));
    $("lr-pause").addEventListener("click", () => this.pauseLexReview());
    $("lr-undo").addEventListener("click", () => void this.undoLexStep());
    $("lr-apply").addEventListener("click", () => void this.applyContextEdit());
    // 上下文框：改动状态 + 自适应高度
    $("lr-context").addEventListener("input", () => {
      const ctx = $("lr-context");
      const dirty = Boolean(this.lexLine) && ctx.value !== this.lexLine.base;
      ctx.classList.toggle("dirty", dirty);
      $("lr-ctx-state").textContent = dirty ? "已修改，回车写回" : "原文，可直接改";
      $("lr-ctx-state").classList.toggle("dirty", dirty);
      this.autoGrowContext();
    });
    $("btn-lex-review").addEventListener("click", () => {
      $("lex-dialog").hidden = true;
      void this.startLexReview(false);
    });
    // 逐条校对的键盘：捕获阶段先吃，避免 Enter 落进 textarea 变成换行
    document.addEventListener("keydown", (event) => {
      if (this.onLexReviewKey(event)) event.stopPropagation();
    }, true);

    // 查找栏
    $("find-input").addEventListener("input", () => this.updateFindCount());
    $("replace-input").addEventListener("input", () => this.updateFindCount());
    $("find-input").addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        this.findStep(event.shiftKey);
      } else if (event.key === "Escape") {
        this.closeFind();
      }
    });
    $("btn-find-next").addEventListener("click", () => this.findStep(false));
    $("btn-find-prev").addEventListener("click", () => this.findStep(true));
    $("btn-find-close").addEventListener("click", () => this.closeFind());
    $("btn-replace-one").addEventListener("click", () => this.replaceOne());
    $("btn-replace-all").addEventListener("click", () => this.replaceAll());

    // 拖拽侧栏宽度
    this.bindSplitter($("splitter"), (event) => {
      const width = Math.max(220, Math.min(520, event.clientX));
      document.documentElement.style.setProperty("--sidebar-w", `${width}px`);
      this.settings.sidebar_width = width;
    }, () => this.persistSettings({ sidebar_width: this.settings.sidebar_width }));

    // 拖拽原图宽度（原图在右侧，向左拖变宽）
    this.bindSplitter($("split-image"), (event) => {
      const rect = $("editor-wrap").getBoundingClientRect();
      const percent = ((rect.right - event.clientX) / rect.width) * 100;
      const clamped = Math.max(18, Math.min(60, percent));
      document.documentElement.style.setProperty("--image-w", `${clamped}%`);
      this.settings.image_width = Math.round(clamped);
    }, () => this.persistSettings({ image_width: this.settings.image_width }));

    // 拖放图片
    document.addEventListener("dragover", (event) => event.preventDefault());
    document.addEventListener("drop", async (event) => {
      event.preventDefault();
      const files = [...(event.dataTransfer?.files || [])];
      const images = files.filter((file) => file.type.startsWith("image/"));
      if (!images.length) return;
      for (const file of images) {
        try {
          await api.upload(file);
        } catch (error) {
          this.toast(error.message, true);
        }
      }
      this.toast(`已添加 ${images.length} 张`);
      this.lastRev = 0;
      await this.refresh();
    });

    // 全局快捷键
    document.addEventListener("keydown", (event) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key;

      if (this.palette.isOpen) return;

      if (key === "Escape" && !$("bind-dialog").hidden) {
        event.preventDefault();
        this.closeBindDialog();
        return;
      }

      if (key === "F10" && event.shiftKey) {
        event.preventDefault();
        if (document.activeElement === this.el.textarea) {
          const rect = this.el.textarea.getBoundingClientRect();
          this.openEditorMenu(rect.left + 90, rect.top + 40);
        } else if (this.currentId) {
          const row = document.querySelector("#doc-list .row.active");
          const rect = row ? row.getBoundingClientRect() : null;
          this.openDocMenu(this.currentId, (rect?.left ?? 60) + 20, (rect?.top ?? 120) + 16);
        }
        return;
      }

      if (key === "F5" || (mod && key === "Enter")) {
        event.preventDefault();
        this.start();
      } else if (key === "Escape") {
        if (!$("hand-dialog").hidden) {
          this.closeHandDialog();
        } else if (!$("export-dialog").hidden) {
          $("export-dialog").hidden = true;
        } else if (!$("findbar").hidden) {
          this.closeFind();
        } else if (this.selectedIds.size) {
          this.clearDocSelection();
        } else if (!this.el.panel.hidden) {
          this.togglePanel();
        } else if (document.body.classList.contains("focus")) {
          this.toggleFocus();
        } else {
          this.stop();
        }
      } else if (key === "Delete" && this.selectedIds.size && document.activeElement !== this.el.textarea) {
        event.preventDefault();
        this.batchRemove();
      } else if (mod && !event.shiftKey && key.toLowerCase() === "n") {
        event.preventDefault();
        this.newTextPage();
      } else if (mod && !event.shiftKey && ["1", "2", "3"].includes(key)) {
        event.preventDefault();
        this.sidebar.setView({ 1: "project", 3: "problems" }[key] || "project");
      } else if (mod && event.shiftKey && key.toLowerCase() === "m") {
        event.preventDefault();
        this.toggleOcrPanel();
      } else if (mod && event.shiftKey && key.toLowerCase() === "v") {
        // Ctrl+Shift+V 在很多编辑器里是「粘贴为纯文本」，这里照办：
        // 焦点在正文里就插到光标处（不新建稿），焦点不在正文时才走「从剪贴板新建一稿」
        event.preventDefault();
        if (document.activeElement === this.el.textarea) {
          this.pasteIntoEditor();
        } else {
          this.clipboardTextPage();
        }
      } else if (mod && !event.shiftKey && key.toLowerCase() === "o") {
        event.preventDefault();
        this.addFiles();
      } else if (mod && event.shiftKey && key.toLowerCase() === "o") {
        event.preventDefault();
        this.addFolder();
      } else if (mod && key.toLowerCase() === "s") {
        event.preventDefault();
        this.saveCurrent();
      } else if (mod && key.toLowerCase() === "e") {
        event.preventDefault();
        this.exportNow();
      } else if (mod && key.toLowerCase() === "w") {
        event.preventDefault();
        this.tabs.closeActive();
      } else if (mod && key.toLowerCase() === "b") {
        event.preventDefault();
        this.toggleSidebar();
      } else if (mod && event.shiftKey && key.toLowerCase() === "f") {
        event.preventDefault();
        this.sidebar.focusSearch();
      } else if (mod && event.shiftKey && key.toLowerCase() === "p") {
        event.preventDefault();
        this.palette.toggle();
      } else if (mod && event.shiftKey && key.toLowerCase() === "r") {
        event.preventDefault();
        this.reocrCurrent();
      } else if (mod && !event.shiftKey && key.toLowerCase() === "p") {
        event.preventDefault();
        this.openHandDialog();
        $("doc-filter").focus();
        $("doc-filter").select();
      } else if (mod && key.toLowerCase() === "f") {
        event.preventDefault();
        this.openFind(false);
      } else if (mod && key.toLowerCase() === "h") {
        event.preventDefault();
        this.openFind(true);
      } else if (mod && key.toLowerCase() === "j") {
        event.preventDefault();
        this.nextReview();
      } else if (key === "F8") {
        event.preventDefault();
        this.nextReview();
      } else if (mod && event.altKey && key === "Enter") {
        event.preventDefault();
        this.ackWholePage();
      } else if (mod && event.altKey && key.toLowerCase() === "i") {
        event.preventDefault();
        this.toggleImage();
      } else if (mod && event.altKey && key.toLowerCase() === "m") {
        event.preventDefault();
        this.exportNow();
      } else if (mod && event.altKey && key.toLowerCase() === "p") {
        event.preventDefault();
        this.popoutImage();
      } else if (mod && event.altKey && key.toLowerCase() === "d") {
        event.preventDefault();
        this.toggleCompare();
        $("set-original").checked = this.compareOn;
      } else if (mod && event.altKey && key.toLowerCase() === "k") {
        event.preventDefault();
        if (this.lexReview && this.lexReview.pageId === this.currentId) {
          void this.startLexReview(true);
        } else {
          void this.startLexReview(false);
        }
      } else if (event.altKey && key === "ArrowUp") {
        event.preventDefault();
        this.moveDoc(-1);
      } else if (event.altKey && key === "ArrowDown") {
        event.preventDefault();
        this.moveDoc(1);
      } else if (key === "F11") {
        event.preventDefault();
        this.toggleFocus();
      } else if (mod && key === "Tab") {
        event.preventDefault();
        this.tabs.cycle(event.shiftKey ? -1 : 1);
      } else if (mod && (key === "=" || key === "+")) {
        event.preventDefault();
        const size = Math.min(28, Number(this.settings.font_size || 15) + 1);
        $("set-font").value = String(size);
        $("set-font-val").textContent = String(size);
        this.editor.setFontSize(size);
        this.persistSettings({ font_size: size });
      } else if (mod && key === "-") {
        event.preventDefault();
        const size = Math.max(10, Number(this.settings.font_size || 15) - 1);
        $("set-font").value = String(size);
        $("set-font-val").textContent = String(size);
        this.editor.setFontSize(size);
        this.persistSettings({ font_size: size });
      } else if (mod && key === "0") {
        event.preventDefault();
        $("set-font").value = "15";
        $("set-font-val").textContent = "15";
        this.editor.setFontSize(15);
        this.persistSettings({ font_size: 15 });
      }
    });

    // 窗口尺寸变化 → 重绘 minimap
    window.addEventListener("resize", () => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.editor.scheduleMinimap(0), 150);
    });
  }

}
