// LocalOCR 文本工作台 — 应用主控制器
import {
  api,
  hasBridge,
  openImageViewer,
  openPath,
  pickFiles,
  pickFilesAny,
  pickFolder,
  pickImage,
  pickSaveDir,
  pickTextFile,
  readTextFile,
  saveTextFile,
  uploadDialog,
  whenBridgeReady,
} from "../services/index.js";
import { Tabs } from "../tabs.js";
import { TextEditor } from "../editor.js";
import { Sidebar } from "../sidebar.js";
import { CommandPalette } from "../command.js";
import { ContextMenu } from "../menu.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../config.js";
import { $ } from "../core/dom.js";
import { createLifecycle } from "../core/lifecycle.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../core/constants.js";

export class App {
  constructor() {
    this.snapshot = null;
    this.settings = null;
    this.currentId = null;
    this.lastRev = 0;
    this.pollTimer = 0;
    this.saveTimer = 0;
    this.prevStatus = new Map();
    this.sidebarHidden = false;
    this.currentPage = null;
    this.boxes = new Map();
    this.activeBox = null;
    this.activeLine = 0;
    this.overlayRaf = 0;
    this.projects = [];
    this.etaStart = 0;
    this.etaDone = 0;
    this.compareOn = false;
    this.originalText = "";
    this._compareTimer = 0;
    this.lexReview = null;
    this.lexHistory = new Map();  // pageId -> 该页的替换历史（切页不丢，可回退到任意一步）

    this.el = {
      tabs: $("tab-list"),
      textarea: $("editor"),
      gutter: $("gutter"),
      highlight: $("highlight"),
      lexLayer: $("lex-layer"),
      complete: $("complete"),
      minimap: $("minimap"),
      host: $("editor-host"),
      empty: $("empty-state"),
      imagePane: $("image-pane"),
      imageEl: $("image-el"),
      imageName: $("image-name"),
      imageStage: $("image-stage"),
      imageFrame: $("image-frame"),
      imageOverlay: $("img-overlay"),
      imageStale: $("image-stale"),
      panel: $("panel"),
      logList: $("log-list"),
      comparePane: $("compare-pane"),
      compareBody: $("compare-body"),
      compareName: $("compare-name"),
      compareNote: $("compare-note"),
      editorWrap: $("editor-wrap"),
      mergeWorkspace: $("merge-workspace"),
      mergeList: $("merge-list"),
      mergeEmpty: $("merge-empty"),
      ocrPanel: $("ocr-panel"),
      ocrStrip: $("ocr-strip"),
      ocrMeta: $("ocr-panel-meta"),
      docList: $("doc-list"),
      handBatchName: $("hand-batch-name"),
      handBatchMeta: $("hand-batch-meta"),
    };

    // 标签页多了以后横向滚动：滚轮上下 = 左右，避免把整页顶动
    this.el.tabs.addEventListener(
      "wheel",
      (event) => {
        if (this.el.tabs.scrollWidth <= this.el.tabs.clientWidth) return;
        const delta = Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
        if (!delta) return;
        event.preventDefault();
        // 一格滚轮 deltaY 约 100：×2.5 让长标签栏一次滑动明显可见
        this.el.tabs.scrollLeft += delta * 2.5;
      },
      { passive: false }
    );

    this.tabs = new Tabs(this.el.tabs, {
      onActivate: (id) => this.onTabActivate(id),
      onClose: (id) => this.onTabClose(id),
      onMenu: (id, x, y) => this.openTabMenu(id, x, y),
    });

    this.editor = new TextEditor(this.el, {
      onDirty: (dirty) => {
        if (this.tabs.active) this.tabs.setDirty(this.tabs.active.id, dirty);
        this.updateStatusBar();
      },
      onCursor: (seg, col, chars, line) => {
        $("status-lncol").textContent = seg ? `第 ${seg} 段 · 第 ${col} 字` : `第 ${col} 字`;
        $("status-chars").textContent = `${chars} 字`;
        this.highlightBox(line);
      },
      onContentChange: () => {
        this.scheduleAutosave();
        // 用户开始自己改字 → 逐条校对先让位，进度留着（校对自己替换时不暂停）
        if (this.lexReview && this.lexReview.active && !this._lexApplying) this.pauseLexReview(true);
        if (this.compareOn) {
          clearTimeout(this._compareTimer);
          this._compareTimer = setTimeout(() => this.renderCompare(), 250);
        }
        // 正文改过 → 词库标记按新文本重算（防抖，避免每敲一个字打一次服务）
        if ((this.snapshot?.lexicon || {}).enabled && this.currentId) {
          clearTimeout(this._lexTimer);
          this._lexTimer = setTimeout(() => this.refreshLexicon(this.currentId), LEX_DEBOUNCE);
        }
      },
      completer: (tail, manual) => this.completeWords(tail, manual),
    });

    this.sidebar = new Sidebar(
      {
        views: {
          docs: $("view-docs"),
          problems: $("view-problems"),
          search: $("view-search"),
          project: $("view-project"),
          settings: $("view-settings"),
        },
        title: $("side-title"),
        acts: [...document.querySelectorAll(".act[data-view]")],
        docList: $("doc-list"),
        docEmpty: $("doc-empty"),
        docFilter: $("doc-filter"),
        docStatus: $("doc-status"),
        badge: $("badge-problems"),
        issueList: $("issue-list"),
        issueEmpty: $("issue-empty"),
        issueCount: $("issue-count"),
        issueFilter: $("issue-filter"),
        searchInput: $("search-input"),
        searchResults: $("search-results"),
        searchEmpty: $("search-empty"),
        projList: $("proj-list"),
        projEmpty: $("proj-empty"),
        projCurrentName: $("proj-current-name"),
        projCurrentMeta: $("proj-current-meta"),
        projClose: $("btn-proj-close"),
        projectTree: $("project-tree"),
        treeEmpty: $("tree-empty"),
      },
      {
        onOpenDoc: (id) => this.openDoc(id),
        onOpenLine: (id, line) => this.openDoc(id, line),
        onDocsSelected: (ids) => this.updateBatchBar(ids),
        onDocContextMenu: (id, x, y) => this.openDocMenu(id, x, y),
        onOpenProject: (slug) => this.openProject(slug),
        onDeleteProject: (slug, name) => this.deleteProject(slug, name),
        onProjectView: () => this.refreshProjects(),
        onOpenChapter: (chap) => this.openChapterFirstDraft(chap),
        onDraftMenu: (draft, x, y) => this.openDraftMenu(draft, x, y),
        onTreeMenu: (node, x, y) => this.openTreeMenu(node, x, y),
        onAssetMenu: (item, chapters, x, y) => this.openAssetMenu(item, chapters, x, y),
        onOpenAsset: (name) => this.openAsset(name),
      onDragStart: (ids) => { this.dragPageCount = ids.length; },
        onOpenBatch: () => this.openHandDialog(),
        onBatchMenu: (batch, x, y) => this.openBatchMenu(batch, x, y),
        toast: (message, isError) => this.toast(message, isError),
      }
    );

    this.menu = new ContextMenu();

    this.palette = new CommandPalette(
      { root: $("palette"), input: $("palette-input"), list: $("palette-list") },
      () => this.commands()
    );

    this.selectedIds = new Set();
    // 所有 DOM 订阅都登记在这里，方便卸载时一次摘干净（见 unmountFeatures）
    this.lifecycle = createLifecycle();
    this.registry = null;
  }

  // ------------------------------------------------------------ 启动
  async init() {
    whenBridgeReady(() => {
      this.el.imageEl.title = "点击图片可放大查看";
    });
    try {
      this.settings = await api.settings();
    } catch (error) {
      this.settings = {};
    }
    this.applySettings(this.settings);
    this.bindOutlineCanvas();
    this.bindProjectDrop();
    $("btn-hand-close")?.addEventListener("click", () => this.closeHandDialog());
    $("btn-export-open")?.addEventListener("click", async () => {
      const dir = this.snapshot?.project?.dir;
      if (!dir) return this.toast("先打开一个项目", true);
      this.toast("导出文件在项目的 exports 子目录里");
      await api.openPath(dir);
    });
    $("btn-exp-all")?.addEventListener("click", () => {
      document.querySelectorAll("#export-tree input[type=checkbox]").forEach((b) => { if (!b.disabled) b.checked = true; });
      this.updateExportSum();
    });
    $("btn-exp-none")?.addEventListener("click", () => {
      document.querySelectorAll("#export-tree input[type=checkbox]").forEach((b) => { b.checked = false; });
      this.updateExportSum();
    });
    this.bindHandDialogDrag();
    await this.refresh();
    this.poll();
    // 项目是主工作区：一进来就停在项目树
    this.sidebar.setView("project");
    // 没有打开任何项目时先进项目选择页；已经从欢迎页进来过就不再打扰
    if (!(this.snapshot && this.snapshot.project) && !this.welcomeDone) {
      this.welcomeDone = true;
      await this.showWelcome();
    } else {
      this.toast("准备好了：手写稿从「导入」进来，校对完在「校对」里导入草稿");
    }
    this.maybeOnboard();
  }

}
