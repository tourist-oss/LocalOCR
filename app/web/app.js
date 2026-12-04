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
} from "./api.js";
import { Tabs } from "./tabs.js";
import { TextEditor } from "./editor.js";
import { Sidebar } from "./sidebar.js";
import { CommandPalette } from "./command.js";
import { ContextMenu } from "./menu.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "./config.js";

const $ = (id) => document.getElementById(id);

/** 拼接工作区是一个伪标签页：id 固定，不占文档位 */
const MERGE_TAB_ID = "__merge__";
const OUTLINE_TAB_ID = "__outline__";
const LEAF_COLORS = ["#4f7cff", "#e08a2e", "#3aa675", "#b256e6", "#d2555a", "#4aa3c7"];

const STATUS_LABEL = {
  pending: "待识别",
  running: "识别中",
  done: "已识别",
  error: "识别失败",
};

class App {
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
    this.bind();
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

  // ------------------------------------------------------------ 首启引导（D9）
  maybeOnboard() {
    if ((this.settings || {}).onboarded === true) return;
    const hasPages = (this.snapshot?.pages || []).length > 0;
    if (hasPages) {
      this.persistSettings({ onboarded: true });
      return;
    }
    window.setTimeout(() => {
      this.toast("按 Ctrl+Shift+P 可以打开命令面板，所有功能都在里面", false, {
        label: "知道了",
        run: () => this.persistSettings({ onboarded: true }),
      });
    }, ONBOARD_DELAY);
  }

  /** 原图分屏只在「当前页是图片页 + 设置里开着」时才占位置 */
  wantsImagePane() {
    if (!this.settings || this.settings.show_image === false) return false;
    return !!this.currentPage && this.currentPage.kind === "image";
  }

  // ------------------------------------------------------------ 设置
  applySettings(settings) {
    this.settings = Object.assign({}, this.settings || {}, settings);
    const s = this.settings;
    document.documentElement.dataset.theme = s.theme === "dark" ? "dark" : "light";
    this.editor.setFontSize(Number(s.font_size) || 15);
    this.editor.setFontFamily(s.font_family === "sans" ? "sans" : "mono");
    this.el.imagePane.hidden = !this.wantsImagePane();

    if (typeof s.sidebar_width === "number") {
      document.documentElement.style.setProperty("--sidebar-w", `${s.sidebar_width}px`);
    }
    if (typeof s.image_width === "number") {
      document.documentElement.style.setProperty("--image-w", `${s.image_width}%`);
    }
    $("tier-select").value = s.tier || "small";
    $("set-tier").value = s.tier || "small";
    $("set-font").value = String(s.font_size || 15);
    $("set-font-val").textContent = String(s.font_size || 15);
    $("set-family").value = s.font_family || "mono";
    $("set-theme").value = s.theme || "light";
    $("set-export").value = s.export_dir || "";
    $("set-image").checked = s.show_image !== false;
    $("set-link-boxes").checked = s.link_boxes !== false;
    $("set-refine").checked = s.refine !== false;
    $("set-original").checked = s.show_original === true;
    $("set-lex").checked = !!(s.lexicon && s.lexicon.enabled);
    $("set-complete").checked = !(s.complete && s.complete.enabled === false);
    $("set-targets").checked = !(s.targets && s.targets.enabled === false);
    const prep = s.preprocess || {};
    $("set-prep-rotate").checked = prep.rotate !== false;
    $("set-prep-trim").checked = !!prep.trim;
    $("set-prep-contrast").checked = !!prep.contrast;
    $("set-prep-deskew").checked = !!prep.deskew;
    this.renderRules(s.rules || []);
    this.renderRecent(s.recent_projects || []);
    $("status-tier").textContent = s.tier || "small";
    this.setCompare(s.show_original === true, false);
    this.scheduleOverlay();
    // 设置页里的「专名基准」统计（打开设置时刷新一次，不阻塞渲染）
    api.canon()
      .then((data) => this.updateCanonStats(data && data.stats))
      .catch(() => {});
  }

  // ------------------------------------------------------------ 最近项目（D5）
  renderRecent(slugs) {
    const box = $("set-recent");
    box.textContent = "";
    const known = new Map((this.projects || []).map((item) => [item.slug, item]));
    const list = slugs.map((slug) => known.get(slug)).filter(Boolean);
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "hint";
      empty.textContent = "还没有打开过项目。识别前先「新建项目」，内容会自动存盘。";
      box.appendChild(empty);
      return;
    }
    list.forEach((item) => {
      const row = document.createElement("button");
      row.className = "recent-row";
      row.type = "button";
      const name = document.createElement("span");
      name.className = "r-name";
      name.textContent = item.name;
      const meta = document.createElement("span");
      meta.className = "r-meta";
      meta.textContent = `${item.pages} 页 · ${item.chars} 字`;
      row.append(name, meta);
      row.addEventListener("click", () => this.openProject(item.slug));
      box.appendChild(row);
    });
  }

  // ------------------------------------------------------------ 纠错规则表
  readPrep() {
    return {
      rotate: $("set-prep-rotate").checked,
      trim: $("set-prep-trim").checked,
      contrast: $("set-prep-contrast").checked,
      deskew: $("set-prep-deskew").checked,
    };
  }

  collectRules() {
    const rows = [...document.querySelectorAll("#rule-list .rule-row")];
    return rows
      .map((row) => {
        const meta = row.__ruleMeta || {};
        const pair = !!row.querySelector(".rule-pair")?.checked;
        const second = row.querySelector(".rule-replacement2");
        return {
          pattern: row.querySelector(".rule-pattern").value,
          replacement: row.querySelector(".rule-replacement").value,
          replacement2: pair && second ? second.value : "",
          pair,
          regex: row.querySelector(".rule-regex").checked,
          enabled: row.querySelector(".rule-enabled").checked,
          name: meta.name || "",
        };
      })
      .filter((rule) => rule.pattern.trim() !== "");
  }

  renderRules(rules) {
    const list = $("rule-list");
    list.textContent = "";
    if (!rules.length) {
      const empty = document.createElement("div");
      empty.className = "rule-empty";
      empty.textContent = "还没有规则。点下面「+ 添加规则」。";
      list.append(empty);
      return;
    }
    for (const rule of rules) list.append(this.buildRuleRow(rule));
  }

  buildRuleRow(rule) {
    const row = document.createElement("div");
    row.className = "rule-row";
    row.__ruleMeta = { note: rule.note || "", name: rule.name || "" };
    if (rule.note) row.title = rule.note;

    const pattern = document.createElement("input");
    pattern.type = "text";
    pattern.className = "rule-pattern";
    pattern.placeholder = "查找";
    pattern.value = rule.pattern || "";

    const replacement = document.createElement("input");
    replacement.type = "text";
    replacement.className = "rule-replacement";
    replacement.placeholder = rule.pair ? "左（第一处）" : "替换为";
    replacement.value = rule.replacement || "";

    // 成对替换的第二个值：中文引号“”这种左右不同的符号
    const replacement2 = document.createElement("input");
    replacement2.type = "text";
    replacement2.className = "rule-replacement2";
    replacement2.placeholder = "右（第二处）";
    replacement2.value = rule.replacement2 || "";
    replacement2.hidden = !rule.pair;

    const remove = document.createElement("button");
    remove.className = "mini rule-del";
    remove.type = "button";
    remove.textContent = "×";
    remove.title = "删除这条规则";

    const flags = document.createElement("div");
    flags.className = "rule-flags";
    const regexLabel = document.createElement("label");
    const regex = document.createElement("input");
    regex.type = "checkbox";
    regex.className = "rule-regex";
    regex.checked = !!rule.regex;
    regexLabel.append(regex, document.createTextNode("正则"));

    const pairLabel = document.createElement("label");
    const pair = document.createElement("input");
    pair.type = "checkbox";
    pair.className = "rule-pair";
    pair.checked = !!rule.pair;
    pair.title = "第 1、3、5… 处用左值，第 2、4、6… 处用右值（中文引号用这个）";
    pairLabel.append(pair, document.createTextNode("成对"));

    const enabledLabel = document.createElement("label");
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.className = "rule-enabled";
    enabled.checked = rule.enabled !== false;
    enabledLabel.append(enabled, document.createTextNode("启用"));
    if (rule.name) {
      const nameTag = document.createElement("span");
      nameTag.className = "rule-name";
      nameTag.textContent = rule.name;
      flags.append(nameTag);
    }
    flags.append(regexLabel, pairLabel, enabledLabel);

    const validate = () => {
      let bad = false;
      if (regex.checked && pattern.value) {
        try {
          new RegExp(pattern.value);
        } catch {
          bad = true;
        }
      }
      pattern.classList.toggle("invalid", bad);
      pattern.title = bad ? "正则表达式不合法，这条不会生效" : "";
    };
    const commit = () => {
      validate();
      this.persistSettings({ rules: this.collectRules() });
    };
    const syncPair = () => {
      replacement2.hidden = !pair.checked;
      replacement.placeholder = pair.checked ? "左（第一处）" : "替换为";
      row.classList.toggle("pair", pair.checked);
    };
    syncPair();

    pattern.addEventListener("input", commit);
    replacement.addEventListener("input", commit);
    replacement2.addEventListener("input", commit);
    regex.addEventListener("change", commit);
    pair.addEventListener("change", () => {
      syncPair();
      commit();
    });
    enabled.addEventListener("change", commit);
    remove.addEventListener("click", () => {
      row.remove();
      if (!document.querySelectorAll("#rule-list .rule-row").length) {
        this.renderRules([]);
      }
      this.persistSettings({ rules: this.collectRules() });
    });

    row.append(pattern, replacement, replacement2, remove, flags);
    validate();
    return row;
  }

  addRule() {
    const list = $("rule-list");
    const empty = list.querySelector(".rule-empty");
    if (empty) empty.remove();
    const row = this.buildRuleRow({ pattern: "", replacement: "", regex: false, enabled: true });
    list.append(row);
    row.querySelector(".rule-pattern").focus();
  }

  /** 把服务端预置的标点/错字规则一次加进表里（已存在的同 pattern 跳过） */
  async addPresetRules() {
    let presets = [];
    try {
      const result = await api.rulePresets();
      presets = result.presets || [];
    } catch (error) {
      this.toast(error.message, true);
      return;
    }
    if (!presets.length) {
      this.toast("没有可用的推荐规则");
      return;
    }
    const own = this.collectRules();
    const key = (rule) => `${rule.pattern}\u0000${rule.regex ? 1 : 0}`;
    const have = new Set(own.map(key));
    const added = presets.filter((preset) => !have.has(key(preset)));
    if (!added.length) {
      this.toast("推荐规则都已经在列表里了");
      return;
    }
    this.renderRules([...own, ...added]);
    this.persistSettings({ rules: this.collectRules() });
    const off = added.filter((preset) => preset.enabled === false).length;
    this.toast(
      off
        ? `已添加 ${added.length} 条推荐规则（其中 ${off} 条默认没勾「启用」，按需打开）`
        : `已添加 ${added.length} 条推荐规则`
    );
  }

  async applyRulesNow() {
    if (!this.snapshot || !this.snapshot.pages.length) {
      this.toast("还没有识别的页", true);
      return;
    }
    if (!window.confirm("把当前规则表应用到所有已识别、且没手工改过的页？")) return;
    try {
      const result = await api.applyRules();
      this.toast(result.hits ? `规则命中 ${result.hits} 处，改动 ${result.pages} 页` : "规则没有匹配到内容");
      this.lastRev = 0;
      await this.refresh();
      if (this.currentId) this.openDoc(this.currentId);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async applyPreprocessNow() {
    if (!this.snapshot || !this.snapshot.pages.length) {
      this.toast("还没有图片", true);
      return;
    }
    if (!window.confirm("按当前预处理开关重新识别所有页？已手工编辑的文本会保留（只重建框）。")) return;
    try {
      await api.saveSettings(Object.assign({}, this.settings, { preprocess: this.readPrep() }));
      this.settings.preprocess = this.readPrep();
      await api.applyPreprocess(null, true);
      this.lastRev = 0;
      await this.refresh();
      this.toast("已重新排队识别");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  // ------------------------------------------------------------ 配置导入导出（D5）
  async scanLegacy() {
    try {
      const r = await api.migrateScan();
      this.migItems = r.items || [];
      this.renderMigList();
    } catch (e) {
      this.toast(e.message, true);
    }
  }

  renderMigList() {
    const list = $("mig-list");
    const sum = $("mig-sum");
    const run = $("btn-mig-run");
    if (!list) return;
    const items = this.migItems || [];
    list.textContent = "";
    list.hidden = items.length === 0;
    if (run) run.hidden = items.length === 0;
    if (sum) sum.textContent = items.length ? `找到 ${items.length} 个旧项目` : "没有需要迁移的项目";
    for (const it of items) {
      const li = document.createElement("li");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = true;
      cb.dataset.slug = it.slug;
      const name = document.createElement("span");
      name.className = "mig-name";
      name.textContent = it.name;
      name.title = it.slug;
      const meta = document.createElement("span");
      meta.className = "mig-meta";
      meta.textContent = `schema ${it.schema} · ${it.pages} 页${it.drafts ? ` · ${it.drafts} 稿` : ""}`;
      li.append(cb, name, meta);
      list.append(li);
    }
  }

  async runMigrate() {
    const slugs = [...document.querySelectorAll("#mig-list input:checked")].map((x) => x.dataset.slug);
    if (!slugs.length) {
      this.toast("先勾选要迁移的项目", true);
      return;
    }
    if (!window.confirm(`迁移 ${slugs.length} 个项目？迁移前会自动备份 project.json。`)) return;
    try {
      const r = await api.migrateRun(slugs);
      this.migItems = r.items || [];
      this.renderMigList();
      this.lastRev = 0;
      await this.refresh(true);
      const results = r.results || [];
      const bad = results.filter((x) => !x.ok);
      if (bad.length) this.toast(`${results.length - bad.length} 个已迁移，${bad.length} 个失败：${bad[0].log.join("；")}`, true);
      else this.toast(`已迁移 ${results.length} 个项目`);
    } catch (e) {
      this.toast(e.message, true);
    }
  }

  async exportSettingsFile() {
    const snapshot = Object.assign({}, this.settings, {
      rules: this.collectRules(),
      preprocess: this.readPrep(),
    });
    delete snapshot.recent_projects;
    delete snapshot.onboarded;
    const path = await saveTextFile("localocr-settings.json", JSON.stringify(snapshot, null, 2));
    if (path) this.toast(`设置已导出：${path}`);
  }

  async importSettingsFile() {
    const text = await readTextFile(".json,application/json");
    if (!text) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      this.toast("这个文件不是有效的 JSON", true);
      return;
    }
    if (!data || typeof data !== "object") {
      this.toast("文件内容不像设置", true);
      return;
    }
    try {
      const saved = await api.saveSettings(data);
      this.applySettings(saved.settings || data);
      this.lastRev = 0;
      await this.refresh();
      this.toast("设置已导入");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  persistSettings(patch, quiet = true) {    Object.assign(this.settings, patch);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      try {
        await api.saveSettings(this.settings);
      } catch (error) {
        if (!quiet) this.toast(error.message, true);
      }
    }, 300);
  }

  // ------------------------------------------------------------ 状态轮询
  async poll() {
    await this.refresh();
    const delay = this.snapshot && this.snapshot.running ? 400 : 1500;
    this.pollTimer = setTimeout(() => this.poll(), delay);
  }

  async refresh() {
    let data;
    try {
      data = await api.state(this.lastRev);
    } catch (error) {
      $("status-engine").textContent = "服务未响应";
      return;
    }
    if (data.unchanged) return;
    this.lastRev = data.rev;
    this.snapshot = data;
    this.applyState(data);
  }

  /** D4：粗估剩余时间。第一张还没出来时用档位的名义值，别让用户盯着一个空数字。 */
  estimateEta(data) {
    if (!data.running || data.total <= 0) {
      this.etaStart = 0;
      this.etaDone = 0;
      return 0;
    }
    const now = performance.now();
    if (!this.etaStart || data.done < this.etaDone) {
      this.etaStart = now;
      this.etaDone = 0;
      this.etaBase = data.done;
    }
    this.etaDone = data.done;
    const finished = data.done - (this.etaBase || 0);
    const elapsed = (now - this.etaStart) / 1000;
    const nominal = data.tier === "medium" ? 3 : data.tier === "tiny" ? 0.5 : 1;
    const per =
      finished >= 1 && elapsed > 0.4 ? Math.max(0.15, elapsed / finished) : nominal;
    const remain = Math.max(0, data.total - data.done);
    return Math.round(remain * per);
  }

  applyState(data) {
    // v5：data.drafts 是正文稿，data.pages 只剩手稿页
    const allPages = data.pages || [];
    const drafts = data.drafts || [];
    const ocrPages = allPages.filter((p) => p.kind !== "text");
    this.chapters = (data.structure || {}).chapters || [];
    this.sidebar.renderDocs(ocrPages, {
      activeId: this.currentId,
      editedCount: data.edited_count,
      structure: null,   // 手稿视图就是一条待处理队列，不按卷章分组
    });
    this.sidebar.renderProblems(data.problem_items || []);
    // 校对视图顶部：一句话说清「识别到哪了、还有多少要复核」
    const proofStat = $("proof-stat");
    if (proofStat) {
      const total = data.total || allPages.filter((p) => p.kind !== "text").length;
      const pending = ocrPages.filter((p) => p.status === "pending" || p.status === "running").length;
      const failed = ocrPages.filter((p) => p.status === "error").length;
      const reviewSum = ocrPages.reduce((sum, p) => sum + (p.review || 0), 0);
      const parts = [`已识别 ${total - pending} / ${total} 页`];
      if (reviewSum) parts.push(`${reviewSum} 行待复核`);
      if (failed) parts.push(`${failed} 页失败`);
      if (!reviewSum && !failed && !pending) parts.push("全部通过");
      proofStat.textContent = parts.join(" · ");
    }
    this.updateAckButton();
    const structure = data.structure || {};
    const binds = (data.outline && data.outline.bindings) || [];
    const bindCounts = {};
    for (const b of binds) bindCounts[b.chap] = (bindCounts[b.chap] || 0) + 1;
    this.sidebar.renderProject({
      project: data.project || null,
      volumes: structure.volumes || [],
      chapters: structure.chapters || [],
      drafts,
      assets: data.assets || [],
      batches: data.batches || [],
      bindCounts,
    });
    this.renderManuscript(data.batches || [], ocrPages);
    if (!$("hand-dialog")?.hidden) this.updateHandDialogMeta();
    if (this.el.ocrPanel && !this.el.ocrPanel.hidden) {
      this.renderOcrPanel(data.pages || [], data.batches || []);
    }

    // 更新状态栏
    const engine = $("status-engine");
    if (data.running) {
      engine.classList.add("busy");
      const eta = this.estimateEta(data);
      engine.textContent = `识别中 ${data.done}/${data.total}${eta ? ` · 剩约 ${eta} 秒` : ""}`;
      engine.title = `第 ${Math.min(data.done + 1, data.total)}/${data.total} 张${data.current ? `：${data.current}` : ""}`;
      $("status-progress").textContent = data.current ? `· ${data.current}` : "";
      $("btn-start").disabled = true;
      $("btn-stop").disabled = false;
      document.title = `${data.done}/${data.total} · LocalOCR 文本工作台`;
    } else {
      engine.classList.remove("busy");
      engine.textContent = data.pages.length ? "就绪" : "空列表";
      engine.title = "就绪";
      $("status-progress").textContent = "";
      $("btn-start").disabled = false;
      $("btn-stop").disabled = true;
      this.etaStart = 0;
      document.title = "LocalOCR 文本工作台";
    }

    const progress = $("progress");
    progress.hidden = !data.running || data.total <= 0;
    if (!progress.hidden) {
      const percent = Math.round((data.done / Math.max(1, data.total)) * 100);
      $("progress-fill").style.width = `${percent}%`;
      progress.title = `${data.done}/${data.total}`;
    }

    $("status-problems").textContent = `${data.problems} 复核`;
    $("status-problems").classList.toggle("has", data.problems > 0);
    // 状态栏页码（评审 P2-9：UTF-8 是噪音，页码才有用）
    const pageNo = data.pages.findIndex((page) => page.id === this.currentId);
    const draft = (data.drafts || []).find((item) => item.id === this.currentId);
    $("status-page").textContent = draft
      ? (draft.title || "一稿")
      : pageNo >= 0
        ? `第 ${pageNo + 1}/${data.pages.length} 页`
        : data.pages.length
          ? `—/${data.pages.length} 页`
          : "—";
    this.updateQuality(data);
    // 未建项目时提醒：结果只在内存里（评审 P0-1）
    const banner = $("unsaved-banner");
    if (banner) {
      banner.hidden = Boolean(data.project) || data.pages.length === 0;
    }
    $("badge-problems").textContent = data.problems ? String(data.problems) : "";
    $("badge-problems").hidden = !data.problems;
    $("tier-select").value = data.running
      ? (data.tier || "small")
      : ((data.batches && data.batches[0] && data.batches[0].tier) || data.tier || "small");
    $("status-tier").textContent = data.tier || "small";

    // 失败页可见性：工具条上的重试入口只在真有失败时出现
    const failed = data.pages.filter((page) => page.status === "error").length;
    const retryButton = $("btn-retry-failed");
    retryButton.hidden = failed === 0 || data.running;
    retryButton.textContent = failed ? `重试失败页（${failed}）` : "重试失败页";
    if (this.currentId) {
      const current = data.pages.find((page) => page.id === this.currentId);
      if (current && current.status !== "error" && !current.missing) $("error-bar").hidden = true;
    }

    // 当前文档识别完成 → 自动载入文本
    for (const page of data.pages) {
      const prev = this.prevStatus.get(page.id);
      if (prev !== "done" && page.status === "done") {
        if (
          this.currentId === page.id &&
          this.editor.pageId !== page.id &&
          !this.editor.dirty
        ) {
          // 只刷新当前标签，不切走别的 tab（评审 P2-13）
          this.openDoc(page.id);
        }
      }
      this.prevStatus.set(page.id, page.status);
    }

    if (!this.el.panel.hidden) this.renderLogs(data.logs || []);
    this.sidebar.setProject(data.project);
    this.updateProjectChip(data.project);
    this.updateBatchBar();
    if (this.mergeActive()) {
      this.renderMergeList(data.pages);
      this.scheduleMergeRefresh();
    }
    document.title = data.pages.length
      ? `LocalOCR · ${data.pages.length} 个文件`
      : "LocalOCR 文本工作台";
  }

  /** 手稿视图顶部：批次标题 + 进度（页网格本身复用 renderDocs 的列表） */
  renderManuscript(batches, pages) {
    const nameEl = $("hand-batch-name");
    if (!nameEl) return;
    const batch = (batches || [])[0];
    if (!batch) {
      nameEl.textContent = "还没有手稿";
      $("hand-batch-meta").textContent = "把拍照/扫描的页面拖进来，或点「添加图片」";
      return;
    }
    nameEl.textContent = batch.title || "手稿";
    const bits = [`${batch.total} 页`];
    if (batch.recognized) bits.push(`已识别 ${batch.recognized}`);
    if (batch.proofed) bits.push(`校对 ${batch.proofed}`);
    if (batch.transferred) bits.push(`已归稿 ${batch.transferred}`);
    const left = (pages || []).filter((p) => p.status === "pending").length;
    if (left) bits.push(`待识别 ${left}`);
    $("hand-batch-meta").textContent = bits.join(" · ");
  }

  /** 大纲（P0 阶段是占位页：文件仍在项目树里管） */
  async openOutlineTab() {
    const opened = this.tabs.open({ id: OUTLINE_TAB_ID, name: "大纲" });
    if (!opened) {
      this.toast(`最多同时打开 ${TAB_LIMIT} 个标签，先关掉一个吧`, true);
      return;
    }
    this.setOutlineMode(true);
  }

  setOutlineMode(on) {
    const wrap = $("outline-workspace");
    if (wrap) wrap.hidden = !on;
    if (this.el.editorWrap) this.el.editorWrap.hidden = on;
    if (on) {
      this.olView = null;
      void this.refreshOutline();
    }
  }

  // ------------------------------------------------------------ 大纲（P3）
  async refreshOutline() {
    try {
      const data = await api.outline();
      this.outline = data.outline || { nodes: [] };
      this.renderOutline();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async setOutlineCollapsedAll(collapsed) {
    const walk = async (nodes) => {
      for (const node of nodes || []) {
        if ((node.children || []).length) {
          const data = await api.outlineCollapse(node.id, collapsed);
          this.outline = data.outline;
        }
        await walk(this.findOutlineNode(node.id)?.children || []);
      }
    };
    await walk((this.outline && this.outline.nodes) || []);
    this.renderOutline();
  }

  renderOutline() {
    const list = $("outline-tree");
    const empty = $("outline-empty");
    if (!list) return;
    const nodes = (this.outline && this.outline.nodes) || [];
    const filter = ($("outline-filter")?.value || "").trim().toLowerCase();
    this.outlineRows = new Map();
    list.textContent = "";

    const build = (items, parentUl, depth) => {
      for (const node of items) {
        const children = node.children || [];
        if (filter && !this.outlineMatch(node, filter)) continue;
        const li = document.createElement("li");
        li.dataset.id = node.id;
        const row = document.createElement("div");
        row.className = "ol-row" + (node.collapsed ? " collapsed" : "");
        row.dataset.id = node.id;
        row.style.paddingLeft = `${depth * 18 + 4}px`;
        row.draggable = true;
        row.tabIndex = -1;

        const tw = document.createElement("button");
        tw.className = "ol-tw";
        tw.type = "button";
        tw.innerHTML = children.length
          ? '<svg viewBox="0 0 16 16" aria-hidden="true"><use href="#i-chevron"/></svg>'
          : "";
        tw.addEventListener("click", (event) => {
          event.stopPropagation();
          void this.toggleOutlineCollapse(node);
        });

        const title = document.createElement("span");
        title.className = "ol-title";
        title.textContent = node.title || "未命名";
        title.title = node.title || "";
        title.addEventListener("dblclick", (event) => {
          event.stopPropagation();
          this.startOutlineRename(node, title);
        });

        const meta = document.createElement("span");
        meta.className = "ol-meta";
        meta.textContent = children.length ? String(children.length) : "";

        row.append(tw, title, meta);
        row.addEventListener("click", () => this.focusOutlineNode(node));
        row.addEventListener("dragstart", (event) => {
          this.outlineDragId = node.id;
          event.dataTransfer.setData("text/plain", node.id);
          event.dataTransfer.effectAllowed = "move";
        });
        row.addEventListener("dragover", (event) => {
          if (event.dataTransfer.types.includes("application/x-localocr-chap")) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "link";
            row.classList.add("dragover", "inside");
            const hint = $("drag-hint");
            if (hint) {
              hint.textContent = `绑到大纲节点「${node.title || "未命名"}」`;
              hint.hidden = false;
              hint.style.left = `${event.clientX + 14}px`;
              hint.style.top = `${event.clientY + 16}px`;
            }
            return;
          }
          if (!this.outlineDragId || this.outlineDragId === node.id) return;
          event.preventDefault();
          const rect = row.getBoundingClientRect();
          const ratio = (event.clientY - rect.top) / rect.height;
          const where = ratio < 0.28 ? "before" : ratio > 0.72 ? "after" : "inside";
          row.classList.remove("before", "after", "inside");
          row.classList.add("dragover", where);
        });
        row.addEventListener("dragleave", () => {
          row.classList.remove("dragover", "before", "after", "inside");
          const hint = $("drag-hint");
          if (hint) hint.hidden = true;
        });
        row.addEventListener("drop", (event) => {
          event.preventDefault();
          const chapId = event.dataTransfer.getData("application/x-localocr-chap");
          if (chapId) {
            row.classList.remove("dragover", "before", "after", "inside");
            const hint = $("drag-hint");
            if (hint) hint.hidden = true;
            void this.bindNode(node.id, chapId);
            return;
          }
          const where = row.classList.contains("before")
            ? "before"
            : row.classList.contains("after")
              ? "after"
              : "inside";
          row.classList.remove("dragover", "before", "after", "inside");
          const dragId = this.outlineDragId;
          this.outlineDragId = "";
          if (dragId && dragId !== node.id) void this.dropOutlineNode(dragId, node, where);
        });
        row.addEventListener("keydown", (event) => this.outlineKey(event, node));
        row.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.openOutlineMenu(node, event.clientX, event.clientY);
        });
        li.append(row);
        const binds = this.nodeBindings(node.id);
        if (binds.length) {
          const wrap = document.createElement("div");
          wrap.className = "ol-leaves";
          wrap.style.paddingLeft = `${depth * 18 + 26}px`;
          for (const bind of binds) wrap.appendChild(this.leafChip(node, bind));
          li.append(wrap);
        }
        this.outlineRows.set(node.id, row);

        if (children.length && !node.collapsed) {
          const sub = document.createElement("ul");
          build(children, sub, depth + 1);
          li.append(sub);
        }
        parentUl.append(li);
      }
    };

    build(nodes, list, 0);
    const total = this.countOutline(nodes);
    const stats = $("outline-stats");
    if (stats) stats.textContent = total ? `${total} 个节点` : "";
    if (empty) empty.hidden = total > 0;
    this.renderOutlineCanvas(nodes);
  }

  /* ---------------------------------------------------------- 大纲画布（SVG） */
  outlineBoxWidth(node) {
    const len = [...(node.title || "未命名")].reduce((acc, ch) => acc + (ch.charCodeAt(0) > 255 ? 12.5 : 7), 0);
    const pad = (node.children || []).length ? 24 : 12;
    const fileLen = node.file ? [...node.file].reduce((acc, ch) => acc + (ch.charCodeAt(0) > 255 ? 12.5 : 7), 0) + 14 : 0;
    return Math.max(96, Math.min(340, Math.max(12 + len + pad, fileLen + 16)));
  }

  layoutOutline(nodes, filter = "") {
    const boxes = new Map();
    const edges = [];
    const gapX = 62;
    const gapY = 16;
    let cursorY = 24;

    const visible = (node) => !filter || this.outlineMatch(node, filter);

    const place = (node, depth) => {
      const kids = (node.children || []).filter(visible);
      const w = this.outlineBoxWidth(node);
      const x = 24 + depth * (w + gapX);
      let y;
      if (kids.length && !node.collapsed) {
        const childYs = [];
        for (const kid of kids) childYs.push(place(kid, depth + 1).y);
        y = (Math.min(...childYs) + Math.max(...childYs)) / 2;
      } else {
        y = cursorY;
        cursorY += 34 + gapY;
      }
      const h = node.file ? 48 : 34;
      let bx = x;
      let by = y;
      if (Array.isArray(node.pos) && node.pos.length === 2) {
        bx = Number(node.pos[0]) || 0;
        by = Number(node.pos[1]) || 0;
      }
      const box = { id: node.id, node, x: bx, y: by, w, h, depth };
      boxes.set(node.id, box);
      for (const kid of kids) {
        const cb = boxes.get(kid.id);
        if (cb) edges.push({ from: box, to: cb });
      }
      return box;
    };

    for (const node of (nodes || []).filter(visible)) place(node, 0);
    let maxX = 0;
    let maxY = 0;
    for (const box of boxes.values()) {
      maxX = Math.max(maxX, box.x + box.w);
      maxY = Math.max(maxY, box.y + box.h);
    }
    return { boxes, edges, width: maxX + 40, height: maxY + 40 };
  }

  renderOutlineCanvas(nodes) {
    const svg = $("outline-svg");
    const stage = $("outline-canvas");
    if (!svg || !stage) return;
    const NS = "http://www.w3.org/2000/svg";
    const filter = ($("outline-filter")?.value || "").trim().toLowerCase();
    const layout = this.layoutOutline(nodes, filter);
    this.olLayout = layout;
    this.outlineNodes = nodes || (this.outline && this.outline.nodes) || [];
    const view = this.olView || { tx: 0, ty: 0, scale: 1 };
    const sc = view.scale;
    svg.textContent = "";
    const vp = document.createElementNS(NS, "g");
    vp.setAttribute("id", "ol-viewport");
    svg.append(vp);

    const pathFor = (a, b) => {
      const x1 = (a.x + a.w) * sc;
      const y1 = (a.y + a.h / 2) * sc;
      const x2 = b.x * sc;
      const y2 = (b.y + b.h / 2) * sc;
      const mx = (x1 + x2) / 2;
      return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${mx.toFixed(1)} ${y1.toFixed(1)}, ${mx.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    };
    for (const edge of layout.edges) {
      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", pathFor(edge.from, edge.to));
      path.setAttribute("class", "ol-edge");
      path.setAttribute("vector-effect", "non-scaling-stroke");
      vp.append(path);
    }

    const showText = sc >= 0.5;
    const fs = Math.max(8, Math.min(12, 34 * sc * 0.38));
    const padX = Math.max(6, 10 * sc);
    const rx = Math.max(4, 8 * sc);

    for (const box of layout.boxes.values()) {
      const node = box.node;
      const w = box.w * sc;
      const h = box.h * sc;
      const g = document.createElementNS(NS, "g");
      g.setAttribute("class", "ol-node" + (node.id === this.outlineActive ? " sel" : ""));
      g.setAttribute("transform", `translate(${(box.x * sc).toFixed(1)},${(box.y * sc).toFixed(1)})`);
      g.dataset.id = node.id;

      const kids = (node.children || []).length;
      const rect = document.createElementNS(NS, "rect");
      rect.setAttribute("width", w.toFixed(1));
      rect.setAttribute("height", h.toFixed(1));
      rect.setAttribute("rx", rx.toFixed(1));
      rect.setAttribute("vector-effect", "non-scaling-stroke");
      g.append(rect);

      if (showText) {
        const baseY = node.file ? h * 0.42 : h / 2 + fs * 0.36;
        const label = document.createElementNS(NS, "text");
        label.setAttribute("x", padX.toFixed(1));
        label.setAttribute("y", baseY.toFixed(1));
        label.setAttribute("font-size", fs.toFixed(1));
        label.setAttribute("font-weight", "400");
        const text = node.title || "未命名";
        const chars = [...text];
        let shown = text;
        const avail = w - padX - (kids ? fs * 1.2 : 0) - 2;
        const widthOf = (ch) => (ch.charCodeAt(0) > 255 ? fs : fs * 0.56);
        const total = chars.reduce((acc2, ch) => acc2 + widthOf(ch), 0);
        if (total > avail) {
          let acc2 = 0;
          let cut = 0;
          for (let i = 0; i < chars.length; i++) {
            const next = acc2 + widthOf(chars[i]);
            if (next > avail - fs) break;
            acc2 = next;
            cut = i + 1;
          }
          shown = chars.slice(0, Math.max(1, cut)).join("") + "…";
        }
        label.textContent = shown;
        g.append(label);

        if (node.file) {
          const fy = h * 0.7;
          const icon = document.createElementNS(NS, "rect");
          icon.setAttribute("class", "ol-file-ico");
          icon.setAttribute("x", padX.toFixed(1));
          icon.setAttribute("y", fy.toFixed(1));
          icon.setAttribute("width", "7");
          icon.setAttribute("height", "9");
          icon.setAttribute("rx", "1.5");
          icon.setAttribute("vector-effect", "non-scaling-stroke");
          icon.addEventListener("click", (event) => {
            event.stopPropagation();
            void this.openAssetByName(node.file);
          });
          g.append(icon);

          const file = document.createElementNS(NS, "text");
          file.setAttribute("class", "ol-file");
          file.setAttribute("x", (padX + 11).toFixed(1));
          file.setAttribute("y", (fy + 8).toFixed(1));
          file.setAttribute("font-size", Math.max(8, fs - 1.5).toFixed(1));
          const avail = Math.max(24, w - padX - 16);
          const chars = [...node.file];
          file.textContent = node.file;
          if (file.getComputedTextLength() > avail) {
            let lo = 1;
            let hi = chars.length;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2);
              file.textContent = chars.slice(0, mid).join("") + "…";
              if (file.getComputedTextLength() <= avail) lo = mid;
              else hi = mid - 1;
            }
            file.textContent = chars.slice(0, Math.max(1, lo)).join("") + "…";
          }
          file.title = node.file;
          file.addEventListener("click", (event) => {
            event.stopPropagation();
            void this.openAssetByName(node.file);
          });
          g.append(file);
        }

        if (kids) {
          const badge = document.createElementNS(NS, "text");
          badge.setAttribute("class", "ol-badge");
          badge.setAttribute("x", (w - padX).toFixed(1));
          badge.setAttribute("y", (node.file ? h * 0.42 : h / 2 + fs * 0.36).toFixed(1));
          badge.setAttribute("text-anchor", "end");
          badge.setAttribute("font-size", Math.max(8, fs - 1).toFixed(1));
          badge.textContent = node.collapsed ? `+${kids}` : String(kids);
          badge.addEventListener("click", (event) => {
            event.stopPropagation();
            void this.toggleOutlineCollapse(node);
          });
          g.append(badge);
        }
      }

      const binds = this.nodeBindings(node.id);
      if (binds.length) {
        const strip = document.createElementNS(NS, "rect");
        strip.setAttribute("class", "ol-link");
        strip.setAttribute("x", "0");
        strip.setAttribute("y", (h * 0.18).toFixed(1));
        strip.setAttribute("width", "3");
        strip.setAttribute("height", (h * 0.64).toFixed(1));
        strip.setAttribute("rx", "1.5");
        strip.setAttribute("pointer-events", "none");
        g.append(strip);
      }

      g.addEventListener("click", (event) => {
        event.stopPropagation();
        this.selectOutlineNode(node.id);
      });
      g.addEventListener("dblclick", (event) => {
        event.stopPropagation();
        this.startCanvasEdit(node, box);
      });
      g.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.selectOutlineNode(node.id);
        this.openOutlineMenu(node, event.clientX, event.clientY);
      });
      vp.append(g);
    }

    if (!this.olView) this.fitOutlineCanvas();
    else this.applyOutlineView();
  }

  applyOutlineView() {
    const vp = $("ol-viewport");
    const view = this.olView || { tx: 0, ty: 0, scale: 1 };
    if (vp) vp.setAttribute("transform", `translate(${view.tx.toFixed(1)},${view.ty.toFixed(1)})`);
    const zoom = $("outline-zoom");
    if (zoom) zoom.textContent = `${Math.round(view.scale * 100)}%`;
    const svg = $("outline-svg");
    if (svg) svg.classList.toggle("zoomed-out", view.scale < 0.6);
  }

  fitOutlineCanvas() {
    const stage = $("outline-canvas");
    const layout = this.olLayout;
    if (!stage || !layout) return;
    const pad = 24;
    const sw = Math.max(200, stage.clientWidth);
    const sh = Math.max(160, stage.clientHeight);
    const raw = Math.min((sw - pad * 2) / layout.width, (sh - pad * 2) / layout.height);
    const scale = Math.min(1, Math.max(0.25, raw));
    this.olView = {
      scale,
      tx: (sw - layout.width * scale) / 2,
      ty: Math.max(pad * 0.5, (sh - layout.height * scale) / 2),
    };
    this.renderOutlineCanvas(this.outlineNodes);
  }

  centerOutlineNode(nodeId) {
    const stage = $("outline-canvas");
    const box = this.olLayout?.boxes.get(nodeId);
    if (!stage || !box) return;
    const view = this.olView || { tx: 0, ty: 0, scale: 1 };
    view.tx = stage.clientWidth / 2 - (box.x + box.w / 2) * view.scale;
    view.ty = stage.clientHeight / 2 - (box.y + box.h / 2) * view.scale;
    this.olView = view;
    this.applyOutlineView();
  }

  selectOutlineNode(nodeId) {
    this.outlineActive = nodeId;
    for (const g of document.querySelectorAll("#outline-svg .ol-node")) {
      g.classList.toggle("sel", g.dataset.id === nodeId);
    }
    const row = this.outlineRows?.get(nodeId);
    if (row) {
      row.classList.add("active");
      for (const other of this.outlineRows.values()) if (other !== row) other.classList.remove("active");
    }
  }

  outlineSubtreeIds(nodeId) {
    const ids = [];
    const walk = (n) => {
      if (!n) return;
      ids.push(n.id);
      for (const kid of n.children || []) walk(kid);
    };
    const find = (nodes) => {
      for (const n of nodes || []) {
        if (n.id === nodeId) return n;
        const hit = find(n.children || []);
        if (hit) return hit;
      }
      return null;
    };
    walk(find((this.outline && this.outline.nodes) || []));
    return ids;
  }

  startCanvasEdit(node, box) {
    const stage = $("outline-canvas");
    if (!stage || !box) return;
    document.querySelector(".ol-edit")?.remove();
    const view = this.olView || { tx: 0, ty: 0, scale: 1 };
    const input = document.createElement("input");
    input.className = "ol-edit";
    input.value = node.title || "";
    input.style.left = `${(box.x * view.scale + view.tx + 4).toFixed(1)}px`;
    input.style.top = `${(box.y * view.scale + view.ty + 4).toFixed(1)}px`;
    input.style.width = `${Math.max(80, box.w * view.scale - 8).toFixed(1)}px`;
    input.style.height = `${Math.max(20, Math.min(28, box.h * view.scale - 8)).toFixed(1)}px`;
    stage.append(input);
    input.focus();
    input.select();
    let done = false;
    const commit = async (ok) => {
      if (done) return;
      done = true;
      const title = input.value.trim();
      input.remove();
      if (!ok || !title || title === node.title) return;
      await api.outlineRename(node.id, title);
      await this.refreshOutline();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void commit(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        void commit(false);
      }
      event.stopPropagation();
    });
    input.addEventListener("blur", () => void commit(true));
    input.addEventListener("mousedown", (event) => event.stopPropagation());
    input.addEventListener("click", (event) => event.stopPropagation());
  }

  async openAssetByName(name) {
    if (!name) return;
    try {
      await api.openAsset(name);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async attachOutlineFile(node) {
    try {
      const paths = await pickFiles();
      if (!paths || !paths.length) return;
      const result = await api.addAssets(paths);
      const name = (result.names || [])[0];
      if (!name) {
        this.toast("没有添加成功（可能不是文件，或已在资料里）", true);
        return;
      }
      await api.outlineAttach(node.id, name);
      await this.refreshOutline();
      this.toast(`已关联「${name}」`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async detachOutlineFile(node) {
    await api.outlineDetach(node.id);
    await this.refreshOutline();
    this.toast("已解除关联");
  }

  async resetOutlineLayout() {
    await api.outlineResetLayout();
    this.olView = null;
    await this.refreshOutline();
    this.toast("已恢复自动布局");
  }

  bindOutlineCanvas() {
    const stage = $("outline-canvas");
    const svg = $("outline-svg");
    if (!stage || !svg) return;
    this.olView = this.olView || { tx: 0, ty: 0, scale: 1 };

    svg.addEventListener("wheel", (event) => {
      event.preventDefault();
      const view = this.olView || { tx: 0, ty: 0, scale: 1 };
      const rect = svg.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      const scale = Math.min(2.5, Math.max(0.35, view.scale * factor));
      const ratio = scale / view.scale;
      view.tx = px - (px - view.tx) * ratio;
      view.ty = py - (py - view.ty) * ratio;
      view.scale = scale;
      this.olView = view;
      this.renderOutlineCanvas(this.outlineNodes);
    }, { passive: false });

    let pan = null;
    svg.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      if (event.target.closest(".ol-node")) return;
      pan = { x: event.clientX, y: event.clientY, tx: this.olView.tx, ty: this.olView.ty };
      svg.classList.add("panning");
    });
    window.addEventListener("mousemove", (event) => {
      if (!pan) return;
      this.olView.tx = pan.tx + (event.clientX - pan.x);
      this.olView.ty = pan.ty + (event.clientY - pan.y);
      this.applyOutlineView();
    });
    window.addEventListener("mouseup", () => {
      pan = null;
      svg.classList.remove("panning");
    });
    svg.addEventListener("click", (event) => {
      if (event.target === svg) this.selectOutlineNode("");
    });

    $("btn-outline-fit")?.addEventListener("click", () => this.fitOutlineCanvas());
    $("btn-outline-tidy")?.addEventListener("click", () => void this.resetOutlineLayout());

    let ndrag = null;
    svg.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      const g = event.target.closest(".ol-node");
      if (!g) return;
      const id = g.dataset.id;
      const ids = this.outlineSubtreeIds(id);
      const base = new Map();
      for (const nid of ids) {
        const b = this.olLayout?.boxes.get(nid);
        if (b) base.set(nid, { x: b.x, y: b.y });
      }
      if (!base.size) return;
      ndrag = { ids, base, x0: event.clientX, y0: event.clientY, moved: false };
      event.preventDefault();
    });
    window.addEventListener("mousemove", (event) => {
      if (!ndrag) return;
      const dx = event.clientX - ndrag.x0;
      const dy = event.clientY - ndrag.y0;
      if (!ndrag.moved && Math.hypot(dx, dy) < 4) return;
      ndrag.moved = true;
      this.olDragging = true;
      const sc = this.olView.scale;
      for (const nid of ndrag.ids) {
        const b = ndrag.base.get(nid);
        const g = svg.querySelector(`.ol-node[data-id="${nid}"]`);
        if (b && g) g.setAttribute("transform", `translate(${(b.x * sc + dx).toFixed(1)},${(b.y * sc + dy).toFixed(1)})`);
      }
    });
    window.addEventListener("mouseup", (event) => {
      if (!ndrag) return;
      const drag = ndrag;
      ndrag = null;
      this.olDragging = false;
      if (!drag.moved) return;
      const sc = this.olView.scale;
      const dx = (event.clientX - drag.x0) / sc;
      const dy = (event.clientY - drag.y0) / sc;
      const items = [];
      for (const [nid, b] of drag.base) items.push({ id: nid, x: b.x + dx, y: b.y + dy });
      void api.outlinePositions(items).then(() => this.refreshOutline());
    });
    new ResizeObserver(() => {
      if (this.currentView === "outline") this.fitOutlineCanvas();
    }).observe(stage);
  }

  countOutline(nodes) {
    let n = 0;
    for (const node of nodes || []) n += 1 + this.countOutline(node.children || []);
    return n;
  }

  outlineMatch(node, needle) {
    if ((node.title || "").toLowerCase().includes(needle)) return true;
    return (node.children || []).some((child) => this.outlineMatch(child, needle));
  }

  async dropOutlineNode(dragId, target, where) {
    const parent = where === "inside" ? target.id : (this.findOutlineParent(target.id)?.id || "");
    let index = -1;
    if (where !== "inside") {
      const siblings = parent ? this.findOutlineNode(parent)?.children || [] : this.outline.nodes || [];
      index = siblings.indexOf(target) + (where === "after" ? 1 : 0);
    }
    try {
      const data = await api.outlineMove(dragId, parent, index);
      this.outline = data.outline;
      this.renderOutline();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  focusOutlineNode(node) {
    this.selectOutlineNode(node.id);
    const row = this.outlineRows?.get(node.id);
    if (row) row.focus();
    this.centerOutlineNode(node.id);
  }

  async toggleOutlineCollapse(node) {
    const next = !node.collapsed;
    try {
      const data = await api.outlineCollapse(node.id, next);
      this.outline = data.outline;
      this.renderOutline();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  startOutlineRename(node, el) {
    el.contentEditable = "true";
    el.focus();
    document.execCommand?.("selectAll", false, null);
    const finish = async () => {
      el.contentEditable = "false";
      const title = (el.textContent || "").trim() || "未命名";
      el.textContent = title;
      if (title === node.title) return;
      try {
        const data = await api.outlineRename(node.id, title);
        this.outline = data.outline;
        this.renderOutline();
      } catch (error) {
        this.toast(error.message, true);
      }
    };
    el.addEventListener("blur", finish, { once: true });
    el.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          el.blur();
        }
        if (event.key === "Escape") {
          event.preventDefault();
          el.textContent = node.title;
          el.blur();
        }
      },
      { once: false },
    );
  }

  outlineIds(nodes = null, out = new Set()) {
    for (const node of nodes || (this.outline && this.outline.nodes) || []) {
      out.add(node.id);
      this.outlineIds(node.children || [], out);
    }
    return out;
  }

  async addOutlineNode(parent = "", index = -1, title = "") {
    const before = this.outlineIds();
    try {
      const data = await api.outlineAdd(parent, index, title || "新节点");
      this.outline = data.outline;
      this.renderOutline();
      const freshId = [...this.outlineIds()].find((id) => !before.has(id));
      const fresh = freshId ? this.findOutlineNode(freshId) : null;
      if (fresh && this.outlineRows?.has(fresh.id)) {
        const row = this.outlineRows.get(fresh.id);
        this.focusOutlineNode(fresh);
        const titleEl = row.querySelector(".ol-title");
        if (titleEl && !title) this.startOutlineRename(fresh, titleEl);
      }
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  nodeBindings(nodeId) {
    const binds = (this.outline && this.outline.bindings) || [];
    return binds.filter((b) => b.node === nodeId && this.chapById(b.chap));
  }

  chapById(id) {
    return (this.chapters || []).find((c) => c.id === id) || null;
  }

  volTitleOf(chap) {
    const vols = (this.snapshot && this.snapshot.structure && this.snapshot.structure.volumes) || [];
    const vol = vols.find((v) => v.id === chap.vol);
    return vol ? vol.title : "";
  }

  chapterDrafts(chap) {
    const drafts = (this.snapshot && this.snapshot.drafts) || [];
    return drafts.filter((d) => d.chapterId === chap.id);
  }

  leafChip(node, bind) {
    const chap = this.chapById(bind.chap);
    const drafts = this.chapterDrafts(chap);
    const hasFinal = Boolean(chap.finalDraftId);
    const cls = hasFinal ? "leaf-final" : drafts.length ? "leaf-draft" : "leaf-empty";
    const volTitle = this.volTitleOf(chap);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `leaf ${cls}`;
    chip.dataset.chap = chap.id;
    chip.dataset.node = node.id;
    chip.textContent = chap.title || "未命名章";
    chip.dataset.vol = volTitle;
    chip.title = `${volTitle} ${chap.title} · ${drafts.length ? (hasFinal ? "有稿 · 定稿" : "有稿") : "还没有稿"} · 单击跳过去，右键可解绑`;
    const vols = (this.snapshot && this.snapshot.structure && this.snapshot.structure.volumes) || [];
    const index = Math.max(0, vols.findIndex((v) => v.id === chap.vol));
    chip.style.setProperty("--leaf-color", LEAF_COLORS[index % LEAF_COLORS.length]);
    chip.addEventListener("click", (event) => {
      event.stopPropagation();
      this.openChapter(chap.id);
    });
    chip.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.menu.open(event.clientX, event.clientY, [
        { label: "跳到这一章", run: () => this.openChapter(chap.id) },
        { label: "打开大纲节点", run: () => this.focusOutlineNode(node) },
        { separator: true },
        { label: "解除绑定", run: () => this.unbindNode(node.id, chap.id) },
      ]);
    });
    return chip;
  }

  async bindNode(nodeId, chapId) {
    try {
      const data = await api.outlineBind(nodeId, chapId);
      this.outline = data.outline;
      this.renderOutline();
      const chap = this.chapById(chapId);
      this.toast(`已绑定到「${chap ? chap.title : "章节"}」`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async unbindNode(nodeId, chapId) {
    try {
      const data = await api.outlineUnbind(nodeId, chapId);
      this.outline = data.outline;
      this.renderOutline();
      this.toast("已解除绑定");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  openChapter(chapId) {
    const chap = this.chapById(chapId);
    if (!chap) return;
    const drafts = this.chapterDrafts(chap);
    const target =
      drafts.find((d) => d.id === chap.currentDraftId) ||
      drafts.find((d) => d.id === chap.finalDraftId) ||
      drafts[0];
    if (!target) {
      this.toast("这一章还没有稿：先在项目树里右键新建一稿", true);
      return;
    }
    void this.openDoc(target.id);
  }

  findOutlineNode(id) {
    const walk = (nodes) => {
      for (const node of nodes || []) {
        if (node.id === id) return node;
        const hit = walk(node.children || []);
        if (hit) return hit;
      }
      return null;
    };
    return walk((this.outline && this.outline.nodes) || []);
  }

  outlineKey(event, node) {
    if (event.key === "Enter") {
      event.preventDefault();
      const parent = this.findOutlineParent(node.id);
      const siblings = parent ? parent.children || [] : (this.outline.nodes || []);
      const index = siblings.indexOf(node) + 1;
      void this.addOutlineNode(parent ? parent.id : "", index, "");
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      if (event.shiftKey) void this.outlineOutdent(node);
      else void this.outlineIndent(node);
    }
  }

  async outlineIndent(node) {
    const parent = this.findOutlineParent(node.id);
    const siblings = parent ? parent.children || [] : (this.outline.nodes || []);
    const prev = siblings[siblings.indexOf(node) - 1];
    if (!prev) return;
    try {
      const data = await api.outlineMove(node.id, prev.id, -1);
      this.outline = data.outline;
      this.renderOutline();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async outlineOutdent(node) {
    const parent = this.findOutlineParent(node.id);
    if (!parent) return;
    const grand = this.findOutlineParent(parent.id);
    const list = grand ? grand.children || [] : this.outline.nodes || [];
    const index = list.indexOf(parent) + 1;
    try {
      const data = await api.outlineMove(node.id, grand ? grand.id : "", index);
      this.outline = data.outline;
      this.renderOutline();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  findOutlineParent(id, nodes = null, parent = null) {
    for (const node of nodes || (this.outline && this.outline.nodes) || []) {
      if (node.id === id) return parent;
      const hit = this.findOutlineParent(id, node.children || [], node);
      if (hit !== undefined && hit !== null) return hit;
    }
    return null;
  }

  openBindDialog(node) {
    const dlg = $("bind-dialog");
    const nameEl = $("bind-node-name");
    if (!dlg) return;
    const bound = new Set(this.nodeBindings(node.id).map((b) => b.chap));
    this.bindNodeTarget = node.id;
    this.bindBound = bound;
    this.bindCandidates = (this.chapters || [])
      .filter((chap) => !bound.has(chap.id))
      .map((chap) => ({
        id: chap.id,
        vol: chap.vol || "",
        volTitle: this.volTitleOf(chap),
        title: chap.title || "未命名章",
        hasDraft: this.chapterDrafts(chap).length > 0,
      }));
    if (nameEl) nameEl.textContent = `节点：${node.title || "未命名"}`;

    const volSel = $("bind-vol");
    const volTitles = [];
    for (const item of this.bindCandidates) {
      if (!volTitles.some((v) => v.id === item.vol)) volTitles.push({ id: item.vol, title: item.volTitle || "未分卷" });
    }
    if (volSel) {
      volSel.innerHTML = "";
      const all = document.createElement("option");
      all.value = "";
      all.textContent = "全部卷";
      volSel.append(all);
      for (const v of volTitles) {
        const opt = document.createElement("option");
        opt.value = v.id;
        opt.textContent = v.title;
        volSel.append(opt);
      }
    }
    const search = $("bind-search");
    if (search) search.value = "";
    this.renderBindChapters();
    dlg.hidden = false;
    if (search) setTimeout(() => search.focus(), 30);
  }

  renderBindChapters() {
    const volId = $("bind-vol")?.value || "";
    const chapSel = $("bind-chap");
    const pool = (this.bindCandidates || []).filter((c) => !volId || c.vol === volId);
    if (chapSel) {
      chapSel.innerHTML = "";
      const all = document.createElement("option");
      all.value = "";
      all.textContent = volId ? "这一卷的全部章" : "全部章";
      chapSel.append(all);
      for (const c of pool) {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = c.title;
        chapSel.append(opt);
      }
      chapSel.disabled = pool.length === 0;
    }
    this.renderBindResults();
  }

  renderBindResults() {
    const list = $("bind-results");
    if (!list) return;
    const volId = $("bind-vol")?.value || "";
    const chapId = $("bind-chap")?.value || "";
    const q = ($("bind-search")?.value || "").trim().toLowerCase();
    const items = (this.bindCandidates || []).filter((c) => {
      if (volId && c.vol !== volId) return false;
      if (chapId && c.id !== chapId) return false;
      if (q && !`${c.volTitle} ${c.title}`.toLowerCase().includes(q)) return false;
      return true;
    });
    list.innerHTML = "";
    if (!items.length) {
      const li = document.createElement("li");
      li.className = "bind-empty";
      li.textContent = (this.bindCandidates || []).length
        ? "没有匹配的章节"
        : "没有可绑定的章了（先把章建好，或已全部绑定）";
      list.append(li);
      return;
    }
    for (const c of items) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bind-item";
      btn.innerHTML = `<span class="bi-title"></span><span class="bi-meta"></span>`;
      btn.querySelector(".bi-title").textContent = c.title;
      btn.querySelector(".bi-meta").textContent = `${c.volTitle || "未分卷"}${c.hasDraft ? "" : " · 空章"}`;
      btn.addEventListener("click", () => this.runBindDialog(c.id));
      li.append(btn);
      list.append(li);
    }
  }

  closeBindDialog() {
    const dlg = $("bind-dialog");
    if (dlg) dlg.hidden = true;
    this.bindNodeTarget = "";
  }

  async runBindDialog(chapId) {
    const nodeId = this.bindNodeTarget;
    const target = chapId || $("bind-chap")?.value || "";
    if (!nodeId || !target) return;
    this.closeBindDialog();
    await this.bindNode(nodeId, target);
  }

  openOutlineMenu(node, x, y) {
    this.menu.open(x, y, [
      { label: "新建同级节点", run: () => this.addOutlineNode(this.findOutlineParent(node.id)?.id || "", -1, "") },
      { label: "新建子节点", run: () => this.addOutlineNode(node.id, -1, "") },
      { separator: true },
      { label: "重命名…", run: () => this.promptOutlineRename(node) },
      { label: "展开 / 收起", run: () => this.toggleOutlineCollapse(node) },
      { separator: true },
      { label: "绑定到章节…", run: () => this.openBindDialog(node) },
      { separator: true },
      node.file
        ? { label: "打开关联文件", run: () => this.openAssetByName(node.file) }
        : { label: "关联文件…", run: () => this.attachOutlineFile(node) },
      ...(node.file
        ? [
            { label: "更换关联文件…", run: () => this.attachOutlineFile(node) },
            { label: "解除关联", run: () => this.detachOutlineFile(node) },
          ]
        : []),
      { separator: true },
      { label: "删除这个节点", run: () => this.deleteOutlineNode(node) },
    ]);
  }

  promptOutlineRename(node) {
    const row = this.outlineRows?.get(node.id);
    const title = row && row.querySelector(".ol-title");
    if (title) this.startOutlineRename(node, title);
  }

  async deleteOutlineNode(node) {
    const kids = (node.children || []).length;
    const tip = kids
      ? `「${node.title}」下还有 ${kids} 个子节点，一起删掉吗？`
      : `删除「${node.title}」？`;
    if (!window.confirm(tip)) return;
    try {
      const data = await api.outlineDelete(node.id);
      this.outline = data.outline;
      this.renderOutline();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  updateProjectChip(project) {
    const chip = $("project-chip");
    if (!chip) return;
    chip.hidden = !project;
    if (!project) return;
    $("project-chip-name").textContent = project.name;
    $("project-chip-state").textContent = project.pending ? "●" : "";
    chip.title = `${project.name} · ${project.pages} 页 · ${project.chars} 字 · 已自动保存（点击打开项目面板）`;
  }

  renderLogs(logs) {
    const list = this.el.logList;
    list.textContent = "";
    for (const log of logs) {
      const li = document.createElement("li");
      if (log.kind === "error") li.className = "err";
      const time = document.createElement("span");
      time.className = "t";
      time.textContent = log.time;
      li.appendChild(time);
      li.appendChild(document.createTextNode(log.text));
      list.appendChild(li);
    }
    list.scrollTop = list.scrollHeight;
  }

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

  /** 清掉当前页的框叠加与原图（切文档/关标签/清空列表时） */
  resetImage() {
    this.currentPage = null;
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

  /** 拉取当前页的未收录词（词库检查）；失败不影响正文 */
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

  // ------------------------------------------------------------ 词库
  updateLexBadge(count) {
    const badge = $("status-lex");
    if (!badge) return;
    const enabled = !!(this.snapshot && this.snapshot.lexicon && this.snapshot.lexicon.enabled);
    badge.hidden = !enabled;
    badge.textContent = `${count} 生词`;
    badge.dataset.count = String(count);
  }

  updateTargetBadge(count) {
    const badge = $("status-targets");
    if (!badge) return;
    const on = !!(this.snapshot && this.snapshot.lexicon && this.snapshot.lexicon.targets);
    badge.hidden = !on || !count;
    badge.textContent = `${count} 处待核`;
  }

  /** 状态栏显示本页识别均分；偏低时提示可以换档重识（B 方案）。 */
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

  /** 换档重识当前页（B）；后端会把这次用的档记到本批（C）。 */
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

  /** 依次跳到下一个待核位置（状态栏点一次走一处） */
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

  /** 专名基准：人物 / 设定（一行一个，别名写在括号里） */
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

  // ---------------------------------------------------------- 格式规范化
  formatKeys() {
    return Array.from(document.querySelectorAll("#fmt-rules input:checked")).map((el) => el.value);
  }

  async openFormatDialog() {
    if (!this.currentId) {
      this.toast("先打开一页");
      return;
    }
    $("format-dialog").hidden = false;
    $("fmt-preview").textContent = "正在检查…";
    $("fmt-sum").textContent = "";
    try {
      const data = await api.formatPlan(this.currentId, null);
      this.renderFormatRules(data.rules || []);
      this.formatRules = data.rules || [];
      await this.loadFormatPreview();
    } catch (err) {
      $("fmt-preview").textContent = err.message;
    }
  }

  renderFormatRules(rules) {
    const box = $("fmt-rules");
    if (box.childElementCount || !rules.length) return;
    for (const rule of rules) {
      const label = document.createElement("label");
      label.className = "fmt-rule";
      label.title = rule.desc;
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = rule.key;
      input.checked = true;
      input.addEventListener("change", () => this.loadFormatPreview());
      const span = document.createElement("span");
      span.textContent = rule.label;
      label.append(input, span);
      box.append(label);
    }
  }

  async loadFormatPreview() {
    if (!this.currentId) return;
    const keys = this.formatKeys();
    if (!keys.length) {
      $("fmt-preview").innerHTML = '<div class="fmt-empty">没有选中任何规则。</div>';
      $("fmt-sum").textContent = "";
      return;
    }
    try {
      const data = await api.formatPlan(this.currentId, keys);
      const stats = data.stats || {};
      const changed = stats.changed || 0;
      $("fmt-sum").textContent = changed
        ? `本页 ${stats.lines || 0} 行里有 ${changed} 行会被改动`
        : "本页没有需要改的地方";
      const box = $("fmt-preview");
      box.textContent = "";
      if (!changed) {
        box.innerHTML = '<div class="fmt-empty">没有需要改的地方。</div>';
        return;
      }
      for (const hit of data.hits || []) {
        const row = document.createElement("div");
        row.className = "fmt-line";
        const no = document.createElement("span");
        no.className = "fmt-no";
        no.textContent = `L${hit.line}`;
        const before = document.createElement("span");
        before.className = "fmt-before";
        before.textContent = hit.before;
        const arrow = document.createElement("span");
        arrow.textContent = "  →  ";
        const after = document.createElement("span");
        after.className = "fmt-after";
        after.textContent = hit.after;
        row.append(no, before, arrow, after);
        box.append(row);
      }
    } catch (err) {
      $("fmt-preview").textContent = err.message;
    }
  }

  async applyFormat() {
    if (!this.currentId) return;
    const keys = this.formatKeys();
    if (!keys.length) {
      this.toast("没有选中任何规则", true);
      return;
    }
    try {
      const data = await api.formatApply(this.currentId, keys);
      $("format-dialog").hidden = true;
      if (!data.changed) {
        this.toast("没有需要改的地方");
        return;
      }
      // 同一页调 openDoc 会早退（不重载），所以直接用返回的文本刷新编辑器
      if (typeof data.text === "string") {
        const imagePages = this.snapshot?.pages || [];
        const page = imagePages.find((item) => item.id === this.currentId);
        if (page) {
          page.text = data.text;
          this.editor.load(page);
          this.tabs.markClean?.(this.currentId);
        }
      }
      this.toast(`已规范化 ${data.changed} 行`);
      await this.refreshLexicon(this.currentId);
    } catch (err) {
      this.toast(err.message, true);
    }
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

  /** 输入补全：候选来自词表 + 本书里反复出现的词，手动模式（Ctrl+空格）忽略开关 */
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

  /** 把某个未收录词替换成建议词：就地改 textarea，可 Ctrl+Z 撤销，然后落盘重算 */
  // 命中点对应的「要替换的区间」：整串匹配时区间比命中词宽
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

  /** 词库管理面板：我的 / 本项目 / 忽略 三层一次看全 */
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

  // ------------------------------------------------------------ 逐条校对
  /** 一次只处理一处：候选 → 回车确认 → 自动下一处；中途可暂停去改别的 */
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

  /** 找下一处：词一旦加入词库/被替换就从 hits 里消失，所以只需跳过「保留」的 */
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

  /** 上下文框按内容自适应高度（最多 140px，超出内部滚） */
  autoGrowContext() {
    const ctx = $("lr-context");
    if (!ctx) return;
    ctx.style.height = "auto";
    ctx.style.height = `${Math.min(ctx.scrollHeight, 140)}px`;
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

  /** 每一步之后重算命中，回到浮条继续下一处 */
  async afterLexReviewStep() {
    await this.refreshLexicon(this.currentId);
    if (this.lexReview && this.lexReview.active) this.showLexReviewItem();
  }

  /** 整段替换：把编辑框里的那一整段写回正文（= 手动改） */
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

  /** 某页的替换历史（懒建） */
  lexHistoryOf(pageId) {
    const key = pageId || this.currentId;
    if (!this.lexHistory.has(key)) this.lexHistory.set(key, []);
    return this.lexHistory.get(key);
  }

  /** 撤回一条：成功返回 true；正文被手动改过、定位不到则 false */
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

  /** 撤销本页上一次替换 */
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

  /** 回退到「第 index 步之后」（index = -1 表示全部撤销） */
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

  /** 旧实现保留位置占位（已被上面的新实现替代） */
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

  /** 校对里确认替换：直接按 hit 定位，不依赖面板汇总项 */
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

  /** 把 /api/draft 的响应包装成 editor 认识的「文档」形状 */
  async draftAsDoc(id) {
    const draft = await api.draft(id);
    const text = draft.text || "";
    const chapter = (this.chapters || []).find((c) => c.id === draft.chapterId);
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
      draft: true,
    };
  }

  /** 单页识别失败时把原因摆在编辑区顶上，而不是只写在日志里 */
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
    const reason = (page.error || "").trim().split("\n").filter(Boolean).slice(-1)[0] || "未知错误";
    $("error-text").textContent = `这一页识别失败：${reason.slice(0, 200)}`;
    $("btn-relink").hidden = true;
    $("btn-retry-one").hidden = false;
  }

  /** D2：图片被挪走/删掉后，让用户重新指一张，文本保留、框清空 */

  /** 页是否被手工改过（用快照里的 edited 标记，不用编辑器内容比对） */
  isEdited(id) {
    const row = (this.snapshot?.pages || []).find((page) => page.id === id);
    return Boolean(row && row.edited);
  }

  /** 问「重新识别」的方式：keep（保留文本）/ overwrite（覆盖）/ null（取消） */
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

  /** 按当前设置重跑当前页（改过预处理/二次识别/档位后想立刻看效果） */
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

  /** 项目树右键菜单：工具条上的按钮都收在这里 */
  openTreeMenu(node, x, y) {
    const structure = this.snapshot?.structure || { volumes: [], chapters: [] };
    const volumes = structure.volumes || [];
    const chapters = structure.chapters || [];
    const kind = node.kind || "root";
    const vol = volumes.find((v) => v.id === node.id);
    const chap = chapters.find((c) => c.id === node.id);
    const hasChapter = chapters.length > 0;
    const items = [];

    if (kind === "root" || kind === "body") {
      items.push(
        { label: "新建卷…", run: () => this.newVolume() },
        { label: "新建章…", run: () => this.newChapter(), disabled: !volumes.length },
        {
          label: "新建一稿…",
          run: () => this.newTextPage(node.kind === "body" ? "" : ""),
          disabled: !hasChapter,
        },
        { separator: true },
        { label: "导入 txt 成一稿…", run: () => this.importTxt() },
        { label: "按大纲批量建章…", run: () => this.outlineFromFile() }
      );
      if (kind === "root") {
        items.push(
          { separator: true },
          { label: "新建随手记…", run: () => this.newAsset("note") },
          { label: "新建脑图…", run: () => this.newAsset("map") },
          { label: "从磁盘添加资料…", run: () => this.addAssets() },
          { label: "刷新", run: () => { this.lastRev = 0; this.refresh(); } },
          { label: "切换 / 新建项目…", run: () => this.toggleProjectSwitch() },
          { label: "关闭项目", run: () => this.closeProject(), disabled: !this.snapshot?.project }
        );
      }
    } else if (kind === "vol" && vol) {
      items.push(
        { label: `在「${vol.title}」下新建章…`, run: () => this.newChapter(vol.id) },
        { label: "重命名这一卷…", run: () => this.renameVolume(vol) },
        { separator: true },
        { label: "删除这一卷", run: () => this.deleteVolume(vol) }
      );
    } else if (kind === "chap" && chap) {
      items.push(
        { label: "新建一稿…", run: () => this.newTextPage(chap.id) },
        { label: "导入 txt 到这一章…", run: () => this.importTxt(chap.id) },
        { separator: true },
        { label: "重命名这一章…", run: () => this.renameChapter(chap) },
        { label: "删除这一章…", run: () => this.deleteChapter(chap) }
      );
    } else if (kind === "outline" || kind === "maps" || kind === "notes") {
      items.push(
        { label: "新建脑图…", run: () => this.newAsset("map") },
        { label: "新建随手记…", run: () => this.newAsset("note") },
        { separator: true },
        { label: "从磁盘添加已有文件…", run: () => this.addAssets() },
        { label: "打开资料文件夹", run: () => this.revealAssets() }
      );
    } else {
      return;
    }
    this.menu.open(x, y, items);
  }

  async renameVolume(vol) {
    const title = window.prompt("卷名", vol.title || "");
    if (title == null || !title.trim()) return;
    try {
      await api.volumeRename(vol.id, title.trim());
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async deleteVolume(vol) {
    if (!window.confirm(`删除「${vol.title}」？卷里还有章的话会被拒绝。`)) return;
    try {
      await api.volumeDelete(vol.id);
      this.lastRev = 0;
      await this.refresh();
      this.toast("已删除这一卷");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async renameChapter(chap) {
    const title = window.prompt("章名", chap.title || "");
    if (title == null || !title.trim()) return;
    try {
      await api.chapterRename(chap.id, title.trim());
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async deleteChapter(chap) {
    try {
      await api.chapterDelete(chap.id, false);
      this.lastRev = 0;
      await this.refresh();
      this.toast("已删除这一章");
    } catch (error) {
      const message = error.message || "删除失败";
      if (!window.confirm(`${message}\n\n要连同里面的草稿一起删掉吗？`)) return;
      try {
        await api.chapterDelete(chap.id, true);
        this.lastRev = 0;
        await this.refresh();
        this.toast("已连同草稿一起删除");
      } catch (inner) {
        this.toast(inner.message, true);
      }
    }
  }

  async newAsset(kind) {
    const isMap = kind === "map";
    const title = window.prompt(isMap ? "新建脑图（文件名）" : "新建随手记（文件名）", isMap ? "人物关系" : "灵感记录");
    if (title == null || !title.trim()) return;
    try {
      const result = await api.assetNew(title.trim(), kind);
      this.lastRev = 0;
      await this.refresh();
      this.toast(`已新建${isMap ? "脑图" : "随手记"}：${result.name || title.trim()}`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async addAssetsAs(role) {
    const picked = await pickFilesAny();
    if (!picked || !picked.length) return;
    try {
      const result = await api.addAssets(picked);
      const names = result.names || [];
      for (const name of names) {
        try {
          await api.assetMeta(name, { role });
        } catch {
          /* 单个失败不影响其它文件 */
        }
      }
      this.lastRev = 0;
      await this.refresh();
      this.toast(`已加入${role === "map" ? "脑图" : "随手记"}：${result.added || picked.length} 个`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async revealAssets() {
    const project = this.snapshot?.project;
    if (!project) {
      this.toast("先打开一个项目", true);
      return;
    }
    try {
      await api.openPath(`D:/LocalOCR/projects/${project.slug}/assets`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  toggleProjectSwitch() {
    const panel = $("proj-switch");
    if (!panel) return;
    panel.hidden = !panel.hidden;
    if (!panel.hidden) this.refreshProjects();
  }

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
    const drafts = (this.snapshot?.pages || []).filter((p) => p.kind === "text" && p.chap === chap);
    if (!drafts.length) {
      this.toast("这一章还没有草稿，用 Ctrl+N 新建一个", true);
      return;
    }
    this.openDoc(drafts[0].id);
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
      await this.afterImport(ids, result.drafts || []);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  /** 归稿成功后的统一收尾：刷新、打开第一篇、给一个可撤销的提示 */
  async afterImport(pageIds, made) {
    const first = made[0];
    this.lastRev = 0;
    await this.refresh(true);
    if (first && first.id) await this.openDoc(first.id);
    const draftIds = made.map((d) => d.id);
    const label = made.length ? `已归入 ${made.length} 篇稿` : "已归入";
    this.toast(label, false, {
      label: "撤销",
      run: async () => {
        try {
          const undone = await api.draftUndo([...pageIds], draftIds);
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
      await this.afterImport(ids, result.drafts || []);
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
      const preview = await api.outline(picked);
      const titles = preview.titles || [];
      if (!titles.length) {
        this.toast("这个文件里没有可用的标题行", true);
        return;
      }
      const head = titles.slice(0, 8).join("\n");
      const more = titles.length > 8 ? "\n…" : "";
      const ok = window.confirm(`按大纲新建 ${titles.length} 个章节？\n\n${head}${more}`);
      if (!ok) return;
      const result = await api.createPages(titles);
      this.lastRev = 0;
      await this.refresh();
      this.toast(`已新建 ${result.created || titles.length} 个章节`);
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

  // ------------------------------------------------------------ 欢迎页（项目选择）
  async showWelcome() {
    const box = $("welcome");
    if (!box) return;
    box.hidden = false;
    let items = [];
    try {
      const data = await api.projects();
      items = data.items || [];
    } catch {
      items = [];
    }
    this.welcomeProjects = items;
    this.renderWelcome(items);
    $("welcome-filter").value = "";
    setTimeout(() => $("welcome-filter").focus(), 40);
    void this.refreshAssets();
  }

  hideWelcome() {
    const box = $("welcome");
    if (box) box.hidden = true;
  }

  renderWelcome(items) {
    const list = $("welcome-list");
    list.textContent = "";
    for (const item of items) {
      const li = document.createElement("li");
      li.className = "welcome-item";
      const ico = document.createElement("div");
      ico.className = "w-ico";
      ico.textContent = "项";
      const col = document.createElement("div");
      const name = document.createElement("div");
      name.className = "w-name";
      name.textContent = item.name;
      const path = document.createElement("div");
      path.className = "w-path";
      path.textContent = `${item.pages} 页 · ${item.chars} 字 · ${item.updated || ""}`;
      col.appendChild(name);
      col.appendChild(path);
      li.appendChild(ico);
      li.appendChild(col);
      li.addEventListener("click", () => this.openProjectFromWelcome(item.slug));
      list.appendChild(li);
    }
    $("welcome-empty").hidden = items.length > 0;
  }

  filterWelcome(text) {
    const needle = (text || "").trim().toLowerCase();
    const items = (this.welcomeProjects || []).filter(
      (item) => !needle || item.name.toLowerCase().includes(needle) || item.slug.toLowerCase().includes(needle)
    );
    this.renderWelcome(items);
  }

  async openProjectFromWelcome(slug) {
    try {
      await this.openProject(slug);
      this.hideWelcome();
      this.lastRev = 0;
      await this.refresh(true);
      if (this.snapshot && this.snapshot.pages && this.snapshot.pages.length) {
        await this.openDoc(this.snapshot.pages[0].id);
      }
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async createProjectFromWelcome() {
    const name = window.prompt("项目名（一本书 / 一部作品）", `小说项目-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`);
    if (!name) return;
    try {
      await api.projectNew(name.trim(), []);
      this.hideWelcome();
      this.lastRev = 0;
      await this.refresh(true);
      this.toast(`已新建项目「${name.trim()}」`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async createProjectWithImages() {
    const files = await pickFiles();
    if (!files || !files.length) return;
    const name = window.prompt("项目名", `小说项目-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`);
    if (!name) return;
    try {
      await api.projectNew(name.trim(), files);
      this.hideWelcome();
      this.lastRev = 0;
      await this.refresh(true);
      this.toast(`已新建项目「${name.trim()}」，共 ${files.length} 张图`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async retry(ids = null) {
    try {
      const result = await api.retry(ids);
      this.toast(ids ? "已重新排队识别这一页" : `已重新排队 ${result.total} 页失败项`);
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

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
    if (stale) badge.title = "原图尺寸与识别时不一致，框可能对不上，建议重新识别这一页";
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

  // ------------------------------------------------------------ 批量（多选）
  updateBatchBar(ids) {
    const list = ids || [...this.selectedIds];
    this.selectedIds = new Set(list);
    const bar = $("batch-bar");
    bar.hidden = list.length === 0;
    $("batch-count").textContent = `已选 ${list.length} 页`;
    const filtered = Boolean(this.sidebar?.filterText || this.sidebar?.filterStatus);
    $("batch-note").hidden = !filtered;
    // 筛选状态下上下移容易让人误解，直接禁用
    $("btn-batch-up").disabled = filtered;
    $("btn-batch-down").disabled = filtered;
    if (!list.length) return;
    const pages = this.snapshot?.pages || [];
    const running = Boolean(this.snapshot?.running);
    $("btn-batch-reocr").disabled = running;
    $("btn-batch-remove").disabled = running;
    $("btn-batch-export").disabled = running || !pages.length;
  }

  clearDocSelection() {
    this.sidebar.clearSelection();
    this.updateBatchBar([]);
  }

  selectAllDocs() {
    const ids = (this.snapshot?.pages || []).map((p) => p.id);
    if (!ids.length) return;
    this.sidebar.setSelection(ids);
    this.updateBatchBar(ids);
  }

  async batchRemove() {
    const ids = [...this.selectedIds];
    if (!ids.length) return;
    if (!window.confirm(`从列表移除选中的 ${ids.length} 页？（不会删除磁盘文件）`)) return;
    const result = await api.remove(ids);
    for (const id of ids) this.tabs.close(id);
    if (ids.includes(this.currentId)) {
      this.currentId = null;
      this.editor.clear();
    }
    this.clearDocSelection();
    this.lastRev = 0;
    await this.refresh();
    const removed = (result && result.removed) || ids.length;
    this.toast(`已移除 ${removed} 页`, false, { label: "撤销", run: () => this.undoRemove() });
  }

  async batchReocr() {
    const ids = [...this.selectedIds];
    if (!ids.length) return;
    await this.saveCurrent(true);
    const editedCount = ids.filter((id) => this.isEdited(id)).length;
    const mode = await this.askReocrMode(editedCount);
    if (!mode) return;
    try {
      await api.start(this.settings.tier || "small", ids, mode === "keep", mode === "overwrite");
      this.toast(
        mode === "keep"
          ? `已开始重新识别 ${ids.length} 页（保留你的文本，只重建框）`
          : `已开始重新识别 ${ids.length} 页`
      );
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async batchMove(delta) {
    const ids = [...this.selectedIds];
    if (!ids.length) return;
    const order = (this.snapshot?.pages || []).map((p) => p.id);
    const picked = new Set(ids);
    const next = [...order];
    if (delta < 0) {
      for (let i = 1; i < next.length; i++) {
        if (picked.has(next[i]) && !picked.has(next[i - 1])) {
          [next[i - 1], next[i]] = [next[i], next[i - 1]];
        }
      }
    } else {
      for (let i = next.length - 2; i >= 0; i--) {
        if (picked.has(next[i]) && !picked.has(next[i + 1])) {
          [next[i + 1], next[i]] = [next[i], next[i + 1]];
        }
      }
    }
    if (next.join() === order.join()) return;
    try {
      await api.reorder(next);
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  batchExport() {
    if (!this.selectedIds.size) return;
    this.exportNow("selected");
  }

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
    if (!window.confirm("清空整个列表？（不会删除磁盘文件，编辑内容会丢失）")) return;
    await api.clear();
    this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
    this.currentId = null;
    this.editor.clear();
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
      await this.refresh(true);
      if (made.length) await this.openDoc(made[0].id);
      const auto = before === 0 ? "（该章原本没有稿，已自动建「一稿」）" : "";
      this.toast(`已写入 ${made.length} 篇稿${auto}`, false, {
        label: "撤销",
        run: async () => {
          await api.draftUndo(pages.map((p) => p.id), made.map((d) => d.id));
          await this.refresh(true);
          this.toast("已撤销这次写入");
        },
      });
    } catch (error) {
      this.toast(error.message, true);
    }
  }


  // ------------------------------------------------------------ 项目
  suggestProjectName() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    return `小说项目-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  }

  async refreshProjects() {
    try {
      const data = await api.projects();
      const items = data.items || [];
      this.projects = items;
      this.sidebar.renderProjects(items, (data.current && data.current.slug) || null);
      this.sidebar.setProject(data.current || null);
      if (this.lastMerge) this.renderMergePreview(this.lastMerge);
      this.renderRecent(this.settings.recent_projects || []);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async createProject() {
    const name = window.prompt("项目名称（按书名或章节命名）", this.suggestProjectName());
    if (name === null) return;
    try {
      const result = await api.projectNew((name || "").trim(), []);
      this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
      this.currentId = null;
      this.editor.clear();
      this.el.imageEl.removeAttribute("src");
      this.sidebar.setProject(result.project);
      this.toast(`已新建项目「${result.project.name}」，添加图片即可自动保存`);
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  /** 提醒条上的「存为项目」：把当前列表直接存成项目，不清空页（评审 P0-1） */
  async saveAsProjectFromBanner() {
    const name = window.prompt("存为项目，名称（按书名或章节命名）", this.suggestProjectName());
    if (name === null) return;
    try {
      const result = await api.projectAdopt((name || "").trim());
      this.sidebar.setProject(result.project);
      this.toast(`已保存为项目「${result.project.name}」，之后会自动保存`);
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async openProject(slug) {
    try {
      const result = await api.projectOpen(slug);
      this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
      this.currentId = null;
      this.editor.clear();
      this.el.imageEl.removeAttribute("src");
      this.sidebar.setProject(result.project);
      this.toast(`已打开「${result.project.name}」，编辑内容会自动保存`);
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async closeProject() {
    if (!this.snapshot?.project) return;
    if (!window.confirm("关闭当前项目？（内容已自动保存）")) return;
    try {
      await api.projectClose();
      this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
      this.currentId = null;
      this.editor.clear();
      this.sidebar.setProject(null);
      this.toast("项目已关闭");
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async renameProject() {
    const current = this.snapshot?.project;
    if (!current) return;
    const name = window.prompt("新的项目名称", current.name);
    if (name === null || !name.trim()) return;
    try {
      const result = await api.projectRename(name.trim());
      this.sidebar.setProject(result.project);
      this.toast("已改名");
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async deleteProject(slug, name) {
    if (!window.confirm(`删除项目「${name}」？\n已保存的文本会一并删除，无法恢复。`)) return;
    try {
      await api.projectDelete(slug);
      if (this.snapshot?.project?.slug === slug) {
        this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
        this.currentId = null;
        this.editor.clear();
      }
      this.toast("项目已删除");
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  // ------------------------------------------------------------ 拼接（独立标签页）
  mergeActive() {
    return this.tabs.activeId === MERGE_TAB_ID;
  }

  /** 点活动栏 / Ctrl+Alt+M / 命令面板都走这里：开一个「拼接导出」标签页 */
  async openMergeTab() {
    const opened = this.tabs.open({ id: MERGE_TAB_ID, name: "拼接导出" });
    if (!opened) {
      this.toast(`标签页已满（${TAB_LIMIT} 个），先关掉一个`, true);
      return;
    }
    this.setMergeMode(true);
    // 先拉一次最新页列表，避免刚上传/删除后列表还是旧的
    this.lastRev = 0;
    await this.refresh();
    this.renderMergeList();
    await this.refreshMerge(true);
  }

  /** 拼接工作区和编辑区互斥显示 */
  setMergeMode(on) {
    const merge = !!on;
    document.body.classList.toggle("merge-mode", merge);
    if (this.el.mergeWorkspace) this.el.mergeWorkspace.hidden = !merge;
    if (this.el.editorWrap) this.el.editorWrap.hidden = merge;
    $("error-bar").hidden = true;
    if (!merge) return;
    if (this.el.mergeList && !this.el.mergeList.childElementCount) this.renderMergeList();
  }

  mergeSep() {
    return $("merge-sep").value || "blank";
  }

  mergeMarks() {
    return $("merge-marks").checked;
  }

  /** 按当前页序渲染拼接列表（可拖拽排序） */
  renderMergeList(pages = null) {
    const list = this.el.mergeList;
    if (!list) return;
    const rows = pages || this.snapshot?.pages || [];
    list.textContent = "";
    this.el.mergeEmpty.hidden = rows.length > 0;

    rows.forEach((page, index) => {
      const li = document.createElement("li");
      li.className = "mw-item";
      li.dataset.id = page.id;
      li.draggable = true;
      li.title = `${page.name}\n拖动可调整顺序`;

      const idx = document.createElement("span");
      idx.className = "mw-idx";
      idx.textContent = String(index + 1);

      const thumb = document.createElement("img");
      thumb.className = "mw-thumb";
      thumb.alt = "";
      thumb.loading = "lazy";
      if (page.missing) {
        thumb.style.visibility = "hidden";
      } else {
        thumb.src = api.thumbUrl(page.id, 96);
      }

      const main = document.createElement("div");
      main.className = "mw-main";
      const name = document.createElement("div");
      name.className = "mw-name";
      name.textContent = page.name;
      const meta = document.createElement("div");
      meta.className = "mw-meta";
      if (page.status === "error") {
        meta.innerHTML = '<span class="warn">识别失败，导出会跳过这一页</span>';
      } else if (page.missing) {
        meta.innerHTML = '<span class="warn">原图缺失</span>';
      } else {
        const chars = page.chars || 0;
        const stateText = STATUS_LABEL[page.status] || page.status;
        meta.textContent = `${stateText} · ${page.lines} 行 · ${chars} 字`;
      }

      const move = document.createElement("div");
      move.className = "mw-move";
      const up = document.createElement("button");
      up.type = "button";
      up.textContent = "▲";
      up.title = "上移";
      up.disabled = index === 0;
      up.addEventListener("click", (event) => {
        event.stopPropagation();
        this.moveMerge(index, -1);
      });
      const down = document.createElement("button");
      down.type = "button";
      down.textContent = "▼";
      down.title = "下移";
      down.disabled = index === rows.length - 1;
      down.addEventListener("click", (event) => {
        event.stopPropagation();
        this.moveMerge(index, 1);
      });
      move.append(up, down);

      main.append(name, meta);
      li.append(idx, thumb, main, move);
      list.append(li);
    });

    this.bindMergeDrag();
  }

  bindMergeDrag() {
    const list = this.el.mergeList;
    if (!list) return;
    let dragId = null;

    const clearMarks = () => {
      list.querySelectorAll(".drop-before,.drop-after").forEach((node) => {
        node.classList.remove("drop-before", "drop-after");
      });
    };

    list.querySelectorAll(".mw-item").forEach((item) => {
      item.addEventListener("dragstart", (event) => {
        dragId = item.dataset.id;
        item.classList.add("dragging");
        event.dataTransfer.effectAllowed = "move";
        // Firefox 需要设点数据，拖拽才会真正开始
        event.dataTransfer.setData("text/plain", dragId);
      });
      item.addEventListener("dragend", () => {
        item.classList.remove("dragging");
        clearMarks();
        dragId = null;
      });
      item.addEventListener("dragover", (event) => {
        if (!dragId || item.dataset.id === dragId) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        const rect = item.getBoundingClientRect();
        const after = event.clientY > rect.top + rect.height / 2;
        clearMarks();
        item.classList.add(after ? "drop-after" : "drop-before");
      });
      item.addEventListener("dragleave", () => {
        item.classList.remove("drop-before", "drop-after");
      });
      item.addEventListener("drop", (event) => {
        event.preventDefault();
        clearMarks();
        const targetId = item.dataset.id;
        if (!dragId || targetId === dragId) return;
        const rect = item.getBoundingClientRect();
        const after = event.clientY > rect.top + rect.height / 2;
        const ids = (this.snapshot?.pages || []).map((page) => page.id);
        const from = ids.indexOf(dragId);
        if (from < 0) return;
        ids.splice(from, 1);
        let to = ids.indexOf(targetId);
        if (to < 0) return;
        if (after) to += 1;
        ids.splice(to, 0, dragId);
        this.applyMergeOrder(ids);
      });
    });
  }

  /** 上下移按钮：index 是列表位置 */
  moveMerge(index, delta) {
    const ids = (this.snapshot?.pages || []).map((page) => page.id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    this.applyMergeOrder(ids);
  }

  async applyMergeOrder(ids) {
    try {
      await api.reorder(ids);
      this.lastRev = 0;
      await this.refresh();
      if (this.mergeActive()) await this.refreshMerge(true);
      else this.renderMergeList();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async refreshMerge(quiet = false) {
    try {
      const data = await api.merge(this.mergeSep(), this.mergeMarks());
      this.lastMerge = data;
      this.renderMergePreview(data);
      if (!quiet && !data.chars) this.toast("还没有可拼接的文本：先识别几页", true);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  renderMergePreview(data) {
    const preview = $("merge-preview");
    if (preview) preview.value = (data && data.text) || "";
    const stats = $("merge-stats");
    if (stats) {
      const pages = (data && data.pages) || [];
      stats.textContent = `${pages.length} 页 · ${(data && data.chars) || 0} 字`;
      stats.title = pages
        .map((page, i) => `${i + 1}. ${page.name}（${page.chars} 字）`)
        .join("\n");
    }
  }

  scheduleMergeRefresh() {
    clearTimeout(this.mergeTimer);
    this.mergeTimer = setTimeout(() => {
      if (this.mergeActive()) this.refreshMerge(true);
    }, 900);
  }

  async copyMerge() {
    const text = (this.lastMerge && this.lastMerge.text) || "";
    if (!text) {
      this.toast("没有内容可复制", true);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      this.toast(`已复制 ${text.length} 字`);
    } catch (error) {
      const node = $("merge-preview");
      node.focus();
      node.select();
      document.execCommand("copy");
      this.toast("已复制到剪贴板");
    }
  }

  async exportMerge() {
    let dir = this.settings.export_dir || "";
    const name = (this.snapshot?.project?.name || "合并文本").replace(/[\\/:*?"<>|]/g, "_");
    if (hasBridge()) {
      const picked = await pickSaveDir();
      if (picked && picked.length) {
        dir = picked[0];
        this.settings.export_dir = dir;
        $("set-export").value = dir;
        this.persistSettings({ export_dir: dir });
      }
    }
    if (!dir) {
      this.toast("还没设置导出目录：去设置里选一个", true);
      return;
    }
    try {
      const result = await api.mergeExport({ dir, name, sep: this.mergeSep(), marks: this.mergeMarks() });
      this.toast(`已导出：${result.path}`, false, {
        label: "打开文件夹",
        run: () => openPath(result.dir || result.path),
      });
      if (this.snapshot?.project) await api.projectMerge(this.mergeSep(), this.mergeMarks());
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async moveDoc(delta) {
    const pages = this.snapshot?.pages || [];
    if (!this.currentId) {
      this.toast("先在左侧选中一个文件", true);
      return;
    }
    if (pages.length < 2) return;
    const ids = pages.map((page) => page.id);
    const index = ids.indexOf(this.currentId);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    try {
      await api.reorder(ids);
      this.lastRev = 0;
      await this.refresh();
      if (this.mergeActive()) this.scheduleMergeRefresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  // ------------------------------------------------------------ 查找
  openFind(withReplace = false) {
    if (!this.editor.pageId) return;
    const bar = $("findbar");
    bar.hidden = false;
    const input = $("find-input");
    const selected = this.el.textarea.value.slice(
      this.el.textarea.selectionStart,
      this.el.textarea.selectionEnd
    );
    if (selected && selected.length < 80 && !selected.includes("\n")) input.value = selected;
    $("replace-input").style.display = withReplace ? "" : "none";
    $("btn-replace-one").style.display = withReplace ? "" : "none";
    $("btn-replace-all").style.display = withReplace ? "" : "none";
    input.focus();
    input.select();
    this.updateFindCount();
  }

  closeFind() {
    $("findbar").hidden = true;
    this.el.textarea.focus();
  }

  updateFindCount() {
    const query = $("find-input").value;
    const total = query ? this.editor.countMatches(query) : 0;
    $("find-count").textContent = `${total}`;
    // 替换预览：告诉用户点"全部替换"会改几处，避免盲操作
    const hint = $("replace-hint");
    if (hint) {
      const replacement = $("replace-input").value;
      hint.hidden = !query;
      hint.textContent = !query
        ? ""
        : total === 0
          ? "没有匹配"
          : `全部替换会改 ${total} 处${replacement === query ? "（和原文相同）" : ""}`;
    }
  }

  findStep(backward = false) {
    const query = $("find-input").value;
    if (!query) return;
    const from = backward
      ? this.el.textarea.selectionStart
      : this.el.textarea.selectionEnd;
    const hit = this.editor.find(query, from, backward);
    if (!hit) {
      this.toast("没有找到匹配项", true);
      return;
    }
    this.editor.gotoOffset(hit.start, hit.end);
  }

  replaceOne() {
    const query = $("find-input").value;
    const replacement = $("replace-input").value;
    if (!query) return;
    const ta = this.el.textarea;
    const selected = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    if (selected === query) {
      ta.setRangeText(replacement, ta.selectionStart, ta.selectionEnd, "end");
      ta.dispatchEvent(new Event("input"));
    }
    this.findStep(false);
    this.updateFindCount();
  }

  replaceAll() {
    const query = $("find-input").value;
    const replacement = $("replace-input").value;
    if (!query) return;
    const count = this.editor.replaceAll(query, replacement);
    this.updateFindCount();
    this.toast(`替换了 ${count} 处`);
  }

  // ------------------------------------------------------------ 复核导航
  nextReview() {
    const lines = [...this.editor.reviewLines].sort((a, b) => a - b);
    if (lines.length) {
      const cur = this.editor.position().line;
      const next = lines.find((line) => line > cur) ?? lines[0];
      this.editor.gotoLine(next);
      return;
    }
    // 当前页没有待复核行了 → 跨文件继续（评审 P1-7：一本书要能一路按 F8 走完）
    const problems = (this.snapshot?.problem_items || []).filter((item) => item.id !== this.currentId);
    if (problems.length) {
      const target = problems[0];
      this.openDoc(target.id, target.line).then(() => {
        this.toast(`已跳到《${target.file || "下一处"}》第 ${target.line} 行`);
      });
      return;
    }
    this.toast("没有待复核的行了 🎉");
  }

  // ------------------------------------------------------------ 视图
  toggleSidebar() {
    this.sidebarHidden = !this.sidebarHidden;
    $("sidebar").hidden = this.sidebarHidden;
    $("splitter").hidden = this.sidebarHidden;
    document.documentElement.style.setProperty(
      "--sidebar-w",
      this.sidebarHidden ? "0px" : `${this.settings.sidebar_width || 300}px`
    );
  }

  toggleImage() {
    const pane = this.el.imagePane;
    pane.hidden = !pane.hidden;
    this.settings.show_image = !pane.hidden;
    $("set-image").checked = !pane.hidden;
    this.persistSettings({ show_image: !pane.hidden });
    if (!pane.hidden && this.currentId) this.showImage(this.currentId, this.el.imageName.textContent);
  }

  togglePanel() {
    this.el.panel.hidden = !this.el.panel.hidden;
    if (!this.el.panel.hidden && this.snapshot) this.renderLogs(this.snapshot.logs || []);
  }

  toggleTheme() {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    $("set-theme").value = next;
    this.persistSettings({ theme: next });
    this.editor.scheduleMinimap(0);
  }

  toggleFocus() {
    document.body.classList.toggle("focus");
    setTimeout(() => this.editor.scheduleMinimap(0), 120);
  }

  zoomImage(event) {
    if (!this.currentId) return;
    event.preventDefault();
    const img = this.el.imageEl;
    const current = img.getBoundingClientRect().width || img.naturalWidth;
    const next = Math.max(80, Math.min(4000, current * (event.deltaY < 0 ? 1.15 : 0.87)));
    img.style.maxWidth = "none";
    img.style.width = `${next}px`;
    this.scheduleOverlay();
  }

  // ------------------------------------------------------------ 命令面板
  commands() {
    return [
      { label: "开始识别", hint: "F5", keywords: "start ocr run", run: () => this.start() },
      { label: "停止识别", hint: "Esc", keywords: "stop cancel", run: () => this.stop() },
      { label: "添加图片…", hint: "Ctrl+O", keywords: "add image", run: () => this.addFiles() },
      { label: "添加文件夹…", hint: "Ctrl+Shift+O", keywords: "add folder", run: () => this.addFolder() },
      { label: "新建章节（文本页）", hint: "Ctrl+N", keywords: "new text page chapter 新建 章节 文本 草稿", run: () => this.newTextPage() },
      { label: "新建卷", hint: "", keywords: "new volume 卷", run: () => this.newVolume() },
      { label: "新建章", hint: "", keywords: "new chapter 章", run: () => this.newChapter() },
      { label: "导入到项目草稿…", hint: "", keywords: "import draft 草稿 导入 正文", run: () => this.importToDrafts() },
      { label: "从剪贴板新建一稿…", hint: "Ctrl+Shift+V", keywords: "clipboard paste new 剪贴板 粘贴 新建", run: () => this.clipboardTextPage() },
      { label: "新建占位页（待补图片）", hint: "", keywords: "blank placeholder 占位", run: () => this.newBlankPage() },
      { label: "导入 txt / md 成为一篇稿…", hint: "", keywords: "import txt md 导入", run: () => this.importTxt() },
      {
        label: "把这稿移到其它章…",
        keywords: "move draft chapter 移章",
        run: () => this.moveDraft(),
        disabled: !(this.currentPage && this.currentPage.draft),
      },
      {
        label: "关闭项目",
        keywords: "close project 关闭项目",
        run: () => this.closeProject(),
        disabled: !(this.snapshot && this.snapshot.project),
      },
      { label: "按大纲批量建章…", hint: "", keywords: "outline bulk chapters 大纲", run: () => this.outlineFromFile() },
      { label: "资料 / 大纲…", hint: "", keywords: "assets outline mindmap 资料 大纲 脑图", run: () => { this.sidebar.setView("project"); this.settingsPanelOpen = false; this.addAssets(); } },
      { label: "添加资料…", hint: "", keywords: "assets add 资料", run: () => this.addAssets() },
      { label: "导出结果…", hint: "Ctrl+E", keywords: "export save", run: () => this.exportNow() },
      { label: "保存当前文件", hint: "Ctrl+S", keywords: "save", run: () => this.saveCurrent() },
      { label: "关闭当前标签", hint: "Ctrl+W", keywords: "close tab", run: () => this.tabs.closeActive() },
      { label: "下一个待复核行", hint: "Ctrl+J / F8", keywords: "next problem review", run: () => this.nextReview() },
      {
        label: "标记整页为已核对（批量取消标红）",
        hint: "Ctrl+Alt+Enter",
        keywords: "ack confirm page review 已核对 批量 整页",
        run: () => this.ackWholePage(),
        disabled: !(this.currentPage && this.currentPage.kind === "image" && this.editor.reviewLines.size),
      },
      {
        label: "恢复整页的复核标记",
        keywords: "unack restore review 恢复 复核",
        run: () => this.ackLines([...this.editor.ackedLines], false),
        disabled: !(this.currentPage && this.currentPage.kind === "image" && this.editor.ackedLines.size),
      },
      { label: "跨文件搜索", hint: "Ctrl+Shift+F", keywords: "search find", run: () => this.sidebar.focusSearch() },
      { label: "导出构建器…", hint: "Ctrl+E", keywords: "export 导出 合并", run: () => this.exportNow() },
      { label: "项目管理 / 新建项目", hint: "", keywords: "project new 项目", run: () => { this.sidebar.setView("project"); this.refreshProjects(); } },
      { label: "重新识别当前页", hint: "Ctrl+Shift+R", keywords: "reocr retry again 重识别 重跑", run: () => this.reocrCurrent() },
      { label: "重新指定当前页的图片…", hint: "", keywords: "relink missing image 图片 丢失 找不到", run: () => this.relinkCurrent() },
      { label: "导出设置…", hint: "", keywords: "settings export 配置 备份", run: () => this.exportSettingsFile() },
      { label: "导入设置…", hint: "", keywords: "settings import 配置 恢复", run: () => this.importSettingsFile() },
      { label: "把当前文件上移", hint: "Alt+↑", keywords: "move up order 顺序", run: () => this.moveDoc(-1) },
      { label: "把当前文件下移", hint: "Alt+↓", keywords: "move down order 顺序", run: () => this.moveDoc(1) },
      { label: "在文件中查找", hint: "Ctrl+F", keywords: "find", run: () => this.openFind(false) },
      { label: "查找替换", hint: "Ctrl+H", keywords: "replace", run: () => this.openFind(true) },
      { label: "切换原图分屏", hint: "Ctrl+Alt+I", keywords: "image preview", run: () => this.toggleImage() },
      { label: "原图在新窗口打开（置顶）", hint: "Ctrl+Alt+P", keywords: "popout float window on top 置顶 小窗 浮动", run: () => this.popoutImage() },
      { label: "切换侧栏", hint: "Ctrl+B", keywords: "sidebar", run: () => this.toggleSidebar() },
      { label: "显示/隐藏识别原文对照", hint: "Ctrl+Alt+D", keywords: "compare original diff 原文 对照 对比", run: () => { this.toggleCompare(); $("set-original").checked = this.compareOn; } },
      { label: "切换主题", hint: "", keywords: "theme dark light", run: () => this.toggleTheme() },
      { label: "输出面板", hint: "", keywords: "log output panel", run: () => this.togglePanel() },
      { label: "专注模式", hint: "F11", keywords: "focus zen", run: () => this.toggleFocus() },
      { label: "清空列表", hint: "", keywords: "clear reset", run: () => this.clearAll() },
      { label: "从列表移除当前文件", hint: "", keywords: "remove delete", run: () => this.removeActive() },
      { label: "全选文档", hint: "", keywords: "select all 多选", run: () => this.selectAllDocs() },
      { label: "取消选择", hint: "", keywords: "deselect clear selection", run: () => this.clearDocSelection() },
      { label: "删除选中的页", hint: "Delete", keywords: "remove selected batch 批量", run: () => this.batchRemove() },
      { label: "重新识别选中的页", hint: "", keywords: "rerun selected batch 批量", run: () => this.batchReocr() },
      { label: "档位：small", hint: "", keywords: "tier small", run: () => this.setTier("small") },
      { label: "档位：medium", hint: "", keywords: "tier medium", run: () => this.setTier("medium") },
      { label: "档位：tiny", hint: "", keywords: "tier tiny", run: () => this.setTier("tiny") },
    ];
  }

  setTier(tier) {
    $("tier-select").value = tier;
    $("set-tier").value = tier;
    this.persistSettings({ tier });
    $("status-tier").textContent = tier;
    this.toast(`档位已切换为 ${tier}`);
  }

  // ------------------------------------------------------------ 提示
  toast(message, isError = false, action = null) {
    const node = $("toast");
    node.textContent = "";
    node.appendChild(document.createTextNode(message));  // R7：一律 textContent，绝不拼 innerHTML
    if (action && typeof action.run === "function") {
      const button = document.createElement("button");
      button.className = "toast-action";
      button.textContent = action.label;
      button.addEventListener("click", () => {
        node.classList.remove("show");
        setTimeout(() => (node.hidden = true), 200);
        action.run();
      });
      node.appendChild(button);
    }
    node.className = isError ? "err show" : "show";
    node.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      node.classList.remove("show");
      setTimeout(() => (node.hidden = true), 220);
    }, isError ? 4200 : action ? 6000 : 2400);
  }

  updateStatusBar() {
    // 光标与字数由 editor.onCursor 更新，这里只处理保存态提示
    const engine = $("status-engine");
    if (this.editor.dirty) {
      engine.textContent = "● 未保存";
      engine.classList.add("busy");
    } else if (this.snapshot && !this.snapshot.running) {
      engine.classList.remove("busy");
      engine.textContent = this.snapshot.pages.length ? "就绪" : "空列表";
    }
  }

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

  bindSplitter(node, onMove, onEnd) {
    node.addEventListener("mousedown", (event) => {
      event.preventDefault();
      node.classList.add("dragging");
      const move = (moveEvent) => onMove(moveEvent);
      const up = () => {
        node.classList.remove("dragging");
        document.removeEventListener("mousemove", move);
        document.removeEventListener("mouseup", up);
        onEnd();
        this.editor.scheduleMinimap(0);
      };
      document.addEventListener("mousemove", move);
      document.addEventListener("mouseup", up);
    });
  }
}

const app = new App();
window.__app = app;
app.init().catch((error) => {
  console.error(error);
  document.body.innerHTML = `<pre style="padding:24px;font:13px monospace">启动失败：${error.message}</pre>`;
});
