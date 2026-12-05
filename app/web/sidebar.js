// 侧栏：项目 / 导入 / 校对 / 搜索 / 设置
import { api } from "./services/index.js";
import { SEARCH_DEBOUNCE, THUMB_SIZE, TREE_STEP } from "./config.js";

const VIEW_TITLES = {
  docs: "手稿",
  problems: "校对",
  search: "搜索",
  project: "项目",
  settings: "设置",
};

const STATUS_TEXT = {
  pending: "待识别",
  running: "识别中",
  done: "已识别",
  error: "失败",
};

export class Sidebar {
  constructor(elements, callbacks) {
    this.els = elements;
    this.cb = callbacks;

    this.docNodes = new Map();
    this.selected = new Set();
    this.anchorId = "";
    this.currentView = "docs";
    this.filterText = "";
    this.issueFilter = "";
    this.searchTimer = 0;
    this.searchSeq = 0;
    this.lastPagesKey = "";
    this.collapsed = new Set();  // 被折叠的卷/章 id

    this._bindDocFilter();
    this._bindIssueFilter();
    this._bindSearch();
  }

  // ------------------------------------------------------------ 视图切换
  setView(name) {
    if (!VIEW_TITLES[name]) return;
    this.currentView = name;
    for (const [key, node] of Object.entries(this.els.views)) {
      if (node) node.hidden = key !== name;
    }
    this.els.title.textContent = VIEW_TITLES[name];
    for (const button of this.els.acts) {
      button.classList.toggle("active", button.dataset.view === name);
    }
    if (name === "search") setTimeout(() => this.els.searchInput.focus(), 30);
    if (name === "problems") this.renderProblems(this.lastProblems || []);
    if (name === "project" && this.cb.onProjectView) this.cb.onProjectView();
  }

  // ------------------------------------------------------------ 项目树（正文 / 大纲）
  renderProject({ project, volumes = [], chapters = [], drafts = [], assets = [], batches = [], bindCounts = {} } = {}) {
    this.bindCounts = bindCounts || {};
    const list = this.els.projectTree;
    if (!list) return;
    list.textContent = "";

    // v2 规则：卷层永远存在（不再有「只有一卷就省一层」的特例）
    const singleVol = null;
    const HEAD_INDENT = 6;
    const STEP = TREE_STEP;

    const makeHead = (title, count, nodeId, kind, depth, hint = "") => {
      const li = document.createElement("li");
      li.className = "tree-vol expanded";
      li.dataset.nodeId = nodeId;
      li.dataset.kind = kind;
      li.dataset.title = title;
      const head = document.createElement("div");
      head.className = "tree-head";
      head.title = title;
      head.dataset.title = title;
      head.dataset.nodeId = nodeId;
      head.dataset.kind = kind;
      head.style.paddingLeft = `${HEAD_INDENT + depth * STEP}px`;
      const tw = document.createElement("span");
      tw.className = "tw";
      tw.textContent = "›";
      head.appendChild(tw);
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = title;
      head.appendChild(label);
      if (count != null) {
        const badge = document.createElement("span");
        badge.className = "count";
        badge.textContent = String(count);
        head.appendChild(badge);
      }
      if (hint) {
        const tip = document.createElement("span");
        tip.className = "head-hint";
        tip.textContent = hint;
        head.appendChild(tip);
        head.dataset.hint = hint;
      }
      head.addEventListener("click", () => {
        const collapsed = li.classList.toggle("collapsed");
        li.classList.toggle("expanded", !collapsed);
        if (collapsed) this.collapsed.add(nodeId);
        else this.collapsed.delete(nodeId);
      });
      head.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (this.cb.onTreeMenu) {
          this.cb.onTreeMenu({ kind, id: nodeId, title }, event.clientX, event.clientY);
        }
      });
      li.appendChild(head);
      return li;
    };

    const subList = (extraClass) => {
      const ul = document.createElement("ul");
      ul.className = extraClass ? `tree-body ${extraClass}` : "tree-body";
      return ul;
    };

    const indentRow = (li, depth) => {
      li.style.marginLeft = `${depth * STEP + 6}px`;
      return li;
    };

    const volIdOf = (chap) =>
      chap.vol && volumes.some((v) => v.id === chap.vol) ? chap.vol : (volumes[0] ? volumes[0].id : "");

    const addChapters = (volId, parentUl, depth) => {
      for (const chap of chapters) {
        if (volIdOf(chap) !== volId) continue;
        const items = drafts.filter((d) => d.chapterId === chap.id);
        const cur = items.find((d) => d.id === chap.currentDraftId);
        const fin = items.find((d) => d.id === chap.finalDraftId);
        const hint = fin && cur ? `定稿 ${fin.title}` : cur ? `当前 ${cur.title}` : "";
        const chapLi = makeHead(chap.title || "未命名章", items.length, chap.id, "chap", depth, hint);
        chapLi.classList.add("tree-chap");
        const head = chapLi.querySelector(".tree-head");
        if (head) {
          head.draggable = true;
          head.dataset.chap = chap.id;
          head.title = `${chap.title}（可拖到大纲节点上建立绑定）`;
          head.addEventListener("dragstart", (event) => {
            event.stopPropagation();
            event.dataTransfer.setData("application/x-localocr-chap", chap.id);
            event.dataTransfer.setData("text/plain", chap.id);
            event.dataTransfer.effectAllowed = "link";
          });
          const binds = (this.bindCounts && this.bindCounts[chap.id]) || 0;
          if (binds) {
            const tag = document.createElement("span");
            tag.className = "head-hint chap-bind";
            tag.textContent = `📎 ${binds}`;
            tag.title = `已绑定 ${binds} 个大纲节点`;
            head.appendChild(tag);
          }
        }
        const chapUl = subList("tree-pages");
        for (const draft of items) chapUl.appendChild(indentRow(this.projectNode(draft, chap), depth + 1));
        chapLi.appendChild(chapUl);
        parentUl.appendChild(chapLi);
      }
    };

    // 正文：卷 → 章 → 草稿（单卷时省掉卷这一层）
    const bodyLi = makeHead("正文", drafts.length, "__body__", "body", 0);
    const bodyUl = subList();
    if (singleVol) {
      addChapters(singleVol.id, bodyUl, 1);
      const loose = drafts.filter((d) => !d.chapterId || !chapters.some((c) => c.id === d.chapterId));
      for (const draft of loose) bodyUl.appendChild(indentRow(this.projectNode(draft), 1));
    } else {
      for (const vol of volumes) {
        const volLi = makeHead(vol.title || "未命名卷", null, vol.id, "vol", 1);
        const volUl = subList();
        addChapters(vol.id, volUl, 2);
        volLi.appendChild(volUl);
        bodyUl.appendChild(volLi);
      }
      const loose = drafts.filter((d) => !d.chapterId || !chapters.some((c) => c.id === d.chapterId));
      for (const draft of loose) bodyUl.appendChild(indentRow(this.projectNode(draft), 1));
    }
    bodyLi.appendChild(bodyUl);
    list.appendChild(bodyLi);

    // 大纲：脑图 / 随手记
    const maps = assets.filter((a) => a.role === "map");
    const notes = assets.filter((a) => a.role === "note");
    const outlineLi = makeHead("大纲", maps.length + notes.length, "__outline__", "outline", 0);
    const outlineUl = subList();
    const addGroup = (title, items, nodeId, kind) => {
      const groupLi = makeHead(title, items.length, nodeId, kind, 1);
      groupLi.classList.add("tree-chap");
      const groupUl = subList("tree-pages");
      for (const item of items) groupUl.appendChild(indentRow(this.assetNode(item, chapters), 2));
      groupLi.appendChild(groupUl);
      outlineUl.appendChild(groupLi);
    };
    addGroup("脑图", maps, "__maps__", "maps");
    addGroup("随手记", notes, "__notes__", "notes");
    outlineLi.appendChild(outlineUl);
    list.appendChild(outlineLi);

    // 手稿：批次（独立的页序，不参与正文）
    const handLi = makeHead("手稿", batches.length, "__hand__", "hand", 0);
    const handUl = subList("tree-pages");
    for (const batch of batches) {
      const li = document.createElement("li");
      li.className = "row hand-batch-row";
      li.dataset.kind = "batch";
      li.dataset.id = batch.id;
      li.title = `${batch.title}：${batch.total} 页`;
      const icon = document.createElement("span");
      icon.className = "doc-kind";
      icon.textContent = "图";
      const col = document.createElement("div");
      col.className = "main-col";
      const name = document.createElement("div");
      name.className = "name";
      const txt = document.createElement("span");
      txt.className = "txt";
      txt.textContent = batch.title;
      name.appendChild(txt);
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `${batch.total} 页 · 已识别 ${batch.recognized} · 已归稿 ${batch.transferred}`;
      col.append(name, meta);
      li.append(icon, col);
      li.addEventListener("click", () => this.cb.onOpenBatch && this.cb.onOpenBatch(batch.id));
      li.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (this.cb.onBatchMenu) this.cb.onBatchMenu(batch, event.clientX, event.clientY);
      });
      handUl.appendChild(indentRow(li, 1));
    }
    if (!batches.length) {
      const empty = document.createElement("li");
      empty.className = "tree-empty-row";
      empty.textContent = "还没有手稿：在「手稿」视图里导入图片";
      handUl.appendChild(empty);
    }
    handLi.appendChild(handUl);
    list.appendChild(handLi);

    // 资料：既不是脑图也不是随手记的参考文件
    const others = assets.filter((a) => a.role !== "map" && a.role !== "note");
    const refLi = makeHead("资料", others.length, "__refs__", "refs", 0);
    const refUl = subList("tree-pages");
    for (const item of others) refUl.appendChild(indentRow(this.assetNode(item, chapters), 1));
    if (!others.length) {
      const empty = document.createElement("li");
      empty.className = "tree-empty-row";
      empty.textContent = "拖文件进来，或右键添加资料";
      refUl.appendChild(empty);
    }
    refLi.appendChild(refUl);
    list.appendChild(refLi);

    for (const li of list.querySelectorAll("[data-node-id]")) {
      if (this.collapsed.has(li.dataset.nodeId)) {
        li.classList.add("collapsed");
        li.classList.remove("expanded");
      }
    }
    if (this.els.treeEmpty) {
      this.els.treeEmpty.hidden = drafts.length > 0 || volumes.length > 0 || assets.length > 0 || batches.length > 0;
    }
  }

  projectNode(draft, chapter = null) {
    const li = document.createElement("li");
    li.className = "row draft-row";
    if (chapter && chapter.currentDraftId === draft.id) li.classList.add("current-draft");
    if (draft.status === "final") li.classList.add("final-draft");
    li.dataset.id = draft.id;
    li.dataset.chap = draft.chapterId || "";
    li.dataset.title = draft.title || "";
    li.dataset.name = (draft.title || "").toLowerCase();
    if (this.selected.has(draft.id)) li.classList.add("picked");

    const icon = document.createElement("div");
    icon.className = "doc-kind";
    icon.textContent = draft.status === "final" ? "定" : "稿";
    const main = document.createElement("div");
    main.className = "main-col";
    const name = document.createElement("div");
    name.className = "name";
    const txt = document.createElement("span");
    txt.className = "txt";
    txt.textContent = draft.title || "未命名稿";
    name.appendChild(txt);
    if (draft.status === "final") {
      const fin = document.createElement("span");
      fin.className = "edited";
      fin.textContent = "定稿";
      fin.title = "这一章导出的默认稿";
      name.appendChild(fin);
    }
    const meta = document.createElement("div");
    meta.className = "meta";
    const bits = [`${draft.lines || 0} 行 · ${draft.chars || 0} 字`];
    if (chapter && chapter.currentDraftId === draft.id) bits.push("当前");
    meta.textContent = bits.join(" · ");
    main.appendChild(name);
    main.appendChild(meta);
    li.appendChild(icon);
    li.appendChild(main);
    li.addEventListener("click", () => this.cb.onOpenDoc && this.cb.onOpenDoc(draft.id));
    li.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (this.cb.onDraftMenu) this.cb.onDraftMenu(Object.assign({ chapter }, draft), event.clientX, event.clientY);
    });
    return li;
  }

  assetNode(item, chapters) {
    const li = document.createElement("li");
    li.className = "row asset-row";
    li.dataset.name = item.name;
    li.title = item.chap ? `已绑定：${this._chapterTitle(chapters, item.chap)}` : "未绑定章节";
    const icon = document.createElement("div");
    icon.className = "asset-icon";
    icon.textContent = (item.ext || "").replace(".", "") || "文件";
    const main = document.createElement("div");
    main.className = "main-col";
    const name = document.createElement("div");
    name.className = "name";
    const txt = document.createElement("span");
    txt.className = "txt";
    txt.textContent = item.name;
    name.appendChild(txt);
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = item.chap ? `已绑定 ${this._chapterTitle(chapters, item.chap)}` : "未绑定";
    main.appendChild(name);
    main.appendChild(meta);
    li.appendChild(icon);
    li.appendChild(main);
    if (item.chap && this.cb.onOpenChapter) {
      li.addEventListener("click", () => this.cb.onOpenChapter(item.chap));
    }
    li.addEventListener("dblclick", () => this.cb.onOpenAsset && this.cb.onOpenAsset(item.name));
    li.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (this.cb.onAssetMenu) this.cb.onAssetMenu(item, chapters, event.clientX, event.clientY);
    });
    return li;
  }

  _chapterTitle(chapters, id) {
    const chap = (chapters || []).find((c) => c.id === id);
    return chap ? chap.title : "已删章节";
  }

  // ------------------------------------------------------------ 文档
  _bindDocFilter() {
    this.filterText = "";
    this.filterStatus = "";
    this.els.docFilter.addEventListener("input", () => {
      this.filterText = this.els.docFilter.value.trim().toLowerCase();
      this.applyDocFilter();
    });
    if (this.els.docStatus) {
      this.els.docStatus.addEventListener("change", () => {
        this.filterStatus = this.els.docStatus.value;
        this.applyDocFilter();
      });
    }
  }

  applyDocFilter() {
    for (const node of this.docNodes.values()) {
      const name = node.dataset.name || "";
      const status = node.dataset.status || "";
      const byName = !this.filterText || name.includes(this.filterText);
      const byStatus = !this.filterStatus || status === this.filterStatus;
      node.style.display = byName && byStatus ? "" : "none";
    }
    // 章/卷里一页都不剩就整块藏起来，避免一串空标题
    for (const li of this.els.docList.querySelectorAll(".tree-chap")) {
      const rows = li.querySelectorAll(".row");
      const visible = [...rows].some((row) => row.style.display !== "none");
      li.style.display = visible || !rows.length ? "" : "none";
    }
    for (const li of this.els.docList.querySelectorAll(".tree-vol")) {
      const chaps = [...li.querySelectorAll(".tree-chap")];
      const visible = chaps.some((chap) => chap.style.display !== "none");
      li.style.display = visible || !chaps.length ? "" : "none";
    }
  }

  setActiveDoc(id) {
    this.activeDocId = id;
    for (const [key, node] of this.docNodes) {
      node.classList.toggle("active", key === id);
    }
  }

  // ------------------------------------------------------------ 多选
  selectionIds() {
    return [...this.selected];
  }

  clearSelection(notify = true) {
    if (!this.selected.size) return;
    this.selected.clear();
    for (const node of this.docNodes.values()) node.classList.remove("picked");
    if (notify && this.cb.onDocsSelected) this.cb.onDocsSelected([]);
  }

  setSelection(ids, notify = true) {
    const wanted = new Set(ids || []);
    this.selected = wanted;
    for (const [id, node] of this.docNodes) node.classList.toggle("picked", wanted.has(id));
    if (notify && this.cb.onDocsSelected) this.cb.onDocsSelected([...wanted]);
  }

  toggleSelection(id) {
    if (this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
    this.anchorId = id;
    this._syncPicked();
  }

  _syncPicked() {
    for (const [id, node] of this.docNodes) node.classList.toggle("picked", this.selected.has(id));
    if (this.cb.onDocsSelected) this.cb.onDocsSelected([...this.selected]);
  }

  _visibleIds() {
    return [...this.docNodes.entries()]
      .filter(([, node]) => node.style.display !== "none")
      .map(([id]) => id);
  }

  _selectRange(id, additive) {
    const ids = this._visibleIds();
    const to = ids.indexOf(id);
    const from = this.anchorId ? ids.indexOf(this.anchorId) : to;
    if (to < 0 || from < 0) return this.toggleSelection(id);
    if (!additive) this.selected.clear();
    const [a, b] = from <= to ? [from, to] : [to, from];
    for (let i = a; i <= b; i++) this.selected.add(ids[i]);
    this._syncPicked();
  }

  _onDocClick(event, id) {
    if (event.shiftKey) {
      this._selectRange(id, event.ctrlKey || event.metaKey);
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      this.toggleSelection(id);
      return;
    }
    this.clearSelection(false);
    this.anchorId = id;
    this.cb.onOpenDoc(id);
  }

  renderDocs(pages, { activeId = null, editedCount = 0, structure = null } = {}) {
    const chapters = (structure && structure.chapters) || [];
    const volumes = (structure && structure.volumes) || [];
    const key =
      pages.map((p) => `${p.id}:${p.status}:${p.lines}:${p.edited}:${p.review}:${p.kind}:${p.name}:${p.chap}`).join("|") +
      "#" +
      chapters.map((c) => `${c.id}:${c.title}:${c.vol}`).join("|") +
      "#" +
      volumes.map((v) => `${v.id}:${v.title}`).join("|");
    if (key === this.lastPagesKey) {
      if (activeId !== this.activeDocId) this.setActiveDoc(activeId);
      return;
    }
    this.lastPagesKey = key;
    this.activeDocId = activeId;

    const list = this.els.docList;
    const keepScroll = list.scrollTop;
    list.textContent = "";
    this.docNodes.clear();

    const byChap = new Map();
    for (const page of pages) {
      const cid = page.chap || (chapters[0] ? chapters[0].id : "");
      if (!byChap.has(cid)) byChap.set(cid, []);
      byChap.get(cid).push(page);
    }

    const makeHead = (li, icon, title, count) => {
      const head = document.createElement("div");
      head.className = "tree-head";
      const tw = document.createElement("span");
      tw.className = "tw";
      tw.textContent = "›";
      head.appendChild(tw);
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = title;
      head.appendChild(label);
      if (count != null) {
        const badge = document.createElement("span");
        badge.className = "count";
        badge.textContent = String(count);
        head.appendChild(badge);
      }
      head.addEventListener("click", () => {
        const collapsed = li.classList.toggle("collapsed");
        li.classList.toggle("expanded", !collapsed);
        const id = li.dataset.nodeId || "";
        if (collapsed) this.collapsed.add(id);
        else this.collapsed.delete(id);
      });
      li.appendChild(head);
    };

    const attachChapters = (parent, volId) => {
      for (const chap of chapters) {
        if ((chap.vol || "") !== volId) continue;
        const items = byChap.get(chap.id) || [];
        const chapLi = document.createElement("li");
        chapLi.className = "tree-chap expanded";
        chapLi.dataset.nodeId = chap.id;
        makeHead(chapLi, "chap", chap.title, items.length);
        const body = document.createElement("ul");
        body.className = "tree-body tree-pages";
        for (const page of items) body.appendChild(this.docNodeFor(page, activeId));
        chapLi.appendChild(body);
        parent.appendChild(chapLi);
      }
    };

    if (volumes.length) {
      for (const vol of volumes) {
        const volLi = document.createElement("li");
        volLi.className = "tree-vol expanded";
        volLi.dataset.nodeId = vol.id;
        makeHead(volLi, "vol", vol.title, null);
        const body = document.createElement("ul");
        body.className = "tree-body";
        attachChapters(body, vol.id);
        volLi.appendChild(body);
        list.appendChild(volLi);
      }
    } else {
      // 没有卷章结构（还没建项目）时直接平铺
      for (const page of pages) list.appendChild(this.docNodeFor(page, activeId));
    }

    for (const li of list.querySelectorAll(".tree-vol,.tree-chap")) {
      if (this.collapsed.has(li.dataset.nodeId)) {
        li.classList.add("collapsed");
        li.classList.remove("expanded");
      }
    }

    // 选中项里被删掉的页要一起清掉
    let dropped = 0;
    for (const id of [...this.selected]) {
      if (!this.docNodes.has(id)) {
        this.selected.delete(id);
        dropped += 1;
      }
    }
    if (dropped) this._syncPicked();
    else for (const [id, node] of this.docNodes) node.classList.toggle("picked", this.selected.has(id));

    this.els.docEmpty.hidden = pages.length > 0;
    this.applyDocFilter();
    list.scrollTop = keepScroll;   // 识别中每 400ms 重建一次，别把列表滚回去
    this.els.badge.textContent = editedCount > 0 ? String(editedCount) : "";
    this.els.badge.hidden = editedCount <= 0;
  }

  docNodeFor(page, activeId) {
    let node = this.docNodes.get(page.id);
    if (!node) {
      node = this.buildDocNode(page);
      this.docNodes.set(page.id, node);
    }
    this.updateDocNode(node, page, page.id === activeId);
    if (this.selected.has(page.id)) node.classList.add("picked");
    return node;
  }

  buildDocNode(page) {
    const li = document.createElement("li");
    li.className = "row";
    li.dataset.id = page.id;

    let thumb;
    if (page.kind === "image") {
      thumb = document.createElement("img");
      thumb.className = "thumb";
      thumb.loading = "lazy";
      thumb.alt = "";
      thumb.src = api.thumbUrl(page.id, THUMB_SIZE);
    } else {
      // 文本页 / 占位页没有缩略图，用一个同尺寸的方块占位
      thumb = document.createElement("div");
      thumb.className = "doc-kind";
      thumb.textContent = page.kind === "text" ? "文本" : "待图";
    }
    li.dataset.kind = page.kind || "image";

    const main = document.createElement("div");
    main.className = "main-col";

    const name = document.createElement("div");
    name.className = "name";
    const nameText = document.createElement("span");
    nameText.className = "txt";
    name.appendChild(nameText);
    const edited = document.createElement("span");
    edited.className = "edited";
    edited.textContent = "●";
    edited.hidden = true;
    name.appendChild(edited);

    const meta = document.createElement("div");
    meta.className = "meta";

    main.appendChild(name);
    main.appendChild(meta);

    const dot = document.createElement("span");
    dot.className = "dot";

    li.appendChild(thumb);
    li.appendChild(main);
    li.appendChild(dot);

    // 手稿页可拖到正文的章 / 稿上完成「归稿」
    if (page.kind === "image") {
      li.draggable = true;
      li.addEventListener("dragstart", (event) => {
        const ids = this.selected.has(page.id) ? [...this.selected] : [page.id];
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData("application/x-localocr-pages", JSON.stringify(ids));
        event.dataTransfer.setData("text/plain", ids.join(","));
        if (this.cb.onDragStart) this.cb.onDragStart(ids);
        li.classList.add("dragging");
      });
      li.addEventListener("dragend", () => li.classList.remove("dragging"));
    }
    li.addEventListener("click", (event) => this._onDocClick(event, page.id));
    li.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      // 右键不改选择状态：只在没选中它时把它设为当前（便于批量操作对上号）
      if (!this.selected.has(page.id)) this.setSelection([page.id]);
      if (this.cb.onDocContextMenu) this.cb.onDocContextMenu(page.id, event.clientX, event.clientY);
    });

    return li;
  }

  updateDocNode(node, page, active) {
    node.dataset.name = page.name.toLowerCase();
    node.dataset.status = page.status || "";
    const hand = page.hand_status || page.status || "";
    node.dataset.hand = hand;
    node.classList.toggle("transferred", hand === "transferred");
    node.classList.toggle("proofed", hand === "proofed");
    node.classList.toggle("active", active);
    node.querySelector(".name .txt").textContent = page.name;
    node.querySelector(".name .edited").hidden = !page.edited;

    const parts = [];
    if (hand === "transferred") parts.push("已归稿");
    if (page.kind && page.kind !== "image") {
      parts.push(page.kind === "text" ? "文本页" : "占位页 · 待补图片");
      if (page.lines) parts.push(`${page.lines} 行`);
    } else if (page.status === "done" || page.status === "error") {
      parts.push(STATUS_TEXT[page.status] || page.status);
      if (page.lines) parts.push(`${page.lines} 行`);
      if (page.mean) parts.push(`均分 ${page.mean.toFixed(3)}`);
    } else {
      parts.push(STATUS_TEXT[page.status] || page.status);
    }
    const meta = node.querySelector(".meta");
    meta.textContent = "";
    meta.appendChild(document.createTextNode(parts.join(" · ")));
    if (page.review > 0) {
      const warn = document.createElement("span");
      warn.className = "warn";
      warn.textContent = ` · ${page.review} 复核`;
      meta.appendChild(warn);
    }
    meta.title = page.path || "";

    const dot = node.querySelector(".dot");
    dot.className = `dot s-${page.status}`;
    dot.title = STATUS_TEXT[page.status] || "";
  }

  // ------------------------------------------------------------ 问题
  _bindIssueFilter() {
    this.els.issueFilter.addEventListener("input", () => {
      this.issueFilter = this.els.issueFilter.value.trim().toLowerCase();
      this.renderProblems(this.lastProblems || []);
    });
  }

  renderProblems(items) {
    if (items) this.lastProblems = items;
    const source = this.lastProblems || [];
    const filtered = this.issueFilter
      ? source.filter(
          (item) =>
            item.file.toLowerCase().includes(this.issueFilter) ||
            item.text.toLowerCase().includes(this.issueFilter)
        )
      : source;

    this.els.issueCount.textContent = `${filtered.length}${filtered.length !== source.length ? "/" + source.length : ""}`;
    this.els.issueEmpty.hidden = filtered.length > 0;
    this.els.issueEmpty.textContent = source.length
      ? "没有匹配的问题。"
      : "还没有识别结果，或者所有行都足够清晰。";

    const list = this.els.issueList;
    list.textContent = "";
    let currentFile = "";
    for (const item of filtered) {
      if (item.file !== currentFile) {
        currentFile = item.file;
        const head = document.createElement("li");
        head.className = "group-head";
        const count = filtered.filter((entry) => entry.file === currentFile).length;
        head.innerHTML = `<span></span><span>${count}</span>`;
        head.firstChild.textContent = currentFile;
        list.appendChild(head);
      }
      const li = document.createElement("li");
      li.className = "hit-row";
      li.title = item.text;

      const l1 = document.createElement("span");
      l1.className = "l1";
      l1.textContent = `第 ${item.line} 行`;
      const l2 = document.createElement("span");
      l2.className = "l2";
      l2.textContent = item.text || "（空）";
      const score = document.createElement("span");
      score.className = "badge-score";
      score.textContent = item.score.toFixed(2);

      li.appendChild(l1);
      li.appendChild(score);
      li.appendChild(l2);
      li.addEventListener("click", () => this.cb.onOpenLine(item.id, item.line));
      list.appendChild(li);
    }
  }

  // ------------------------------------------------------------ 搜索
  _bindSearch() {
    this.els.searchInput.addEventListener("input", () => {
      clearTimeout(this.searchTimer);
      const query = this.els.searchInput.value.trim();
      this.searchTimer = setTimeout(() => this.runSearch(query), SEARCH_DEBOUNCE);
    });
    this.els.searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        clearTimeout(this.searchTimer);
        this.runSearch(this.els.searchInput.value.trim());
      }
    });
  }

  async runSearch(query) {
    const seq = ++this.searchSeq;
    if (!query) {
      this.els.searchResults.textContent = "";
      this.els.searchEmpty.hidden = false;
      return;
    }
    let data;
    try {
      data = await api.search(query);
    } catch (error) {
      this.cb.toast(error.message, true);
      return;
    }
    if (seq !== this.searchSeq) return;
    const items = data.items || [];
    this.els.searchEmpty.hidden = items.length > 0;
    this.els.searchEmpty.textContent = items.length ? "" : "没有找到匹配的文本。";

    const list = this.els.searchResults;
    list.textContent = "";
    let currentFile = "";
    for (const item of items) {
      if (item.file !== currentFile) {
        currentFile = item.file;
        const head = document.createElement("li");
        head.className = "group-head";
        const count = items.filter((entry) => entry.file === currentFile).length;
        head.innerHTML = `<span></span><span>${count}</span>`;
        head.firstChild.textContent = currentFile;
        list.appendChild(head);
      }
      const li = document.createElement("li");
      li.className = "hit-row";
      const l1 = document.createElement("span");
      l1.className = "l1";
      l1.textContent = `L${item.line}:${item.col}`;
      const l2 = document.createElement("span");
      l2.className = "l2";
      if (typeof item.before === "string" && typeof item.after === "string") {
        // D3：服务端给出命中前后各 10 个字符，这里负责省略号与 <mark>
        const lead = document.createElement("span");
        lead.className = "ctx";
        lead.textContent = (item.before.length >= 10 ? "…" : "") + item.before;
        const mark = document.createElement("mark");
        mark.textContent = item.match || query;
        const tail = document.createElement("span");
        tail.className = "ctx";
        tail.textContent = item.after + (item.after.length >= 10 ? "…" : "");
        l2.append(lead, mark, tail);
      } else {
        const snippet = item.snippet || "";
        const index = snippet.toLowerCase().indexOf(query.toLowerCase());
        if (index >= 0) {
          l2.appendChild(document.createTextNode(snippet.slice(0, index)));
          const mark = document.createElement("mark");
          mark.textContent = snippet.slice(index, index + query.length);
          l2.appendChild(mark);
          l2.appendChild(document.createTextNode(snippet.slice(index + query.length)));
        } else {
          l2.textContent = snippet;
        }
      }
      li.appendChild(l1);
      li.appendChild(l2);
      li.addEventListener("click", () => this.cb.onOpenLine(item.id, item.line));
      list.appendChild(li);
    }
  }

  focusSearch() {
    this.setView("search");
    this.els.searchInput.focus();
    this.els.searchInput.select();
  }

  // ------------------------------------------------------------ 项目
  setProject(project) {
    this.project = project || null;
    if (!this.els.projCurrentName) return;
    this.els.projCurrentName.textContent = project ? project.name : "未打开项目";
    if (project) {
      const state = project.pending ? "保存中…" : `已保存 ${project.updated || ""}`;
      // 字数只统计稿子（成稿正文）；图片手稿的字数单独标注，避免「没写多少字却显示几万字」
      const draftChars = project.chars || 0;
      const pageChars = project.page_chars || 0;
      this.els.projCurrentMeta.textContent =
        `${project.pages} 页手稿 · 已识别 ${project.done} 页 · 稿子 ${draftChars} 字` +
        (pageChars ? ` · 手稿正文 ${pageChars} 字` : "") +
        ` · ${state}`;
    } else {
      this.els.projCurrentMeta.textContent = "新建或打开一个项目，识别结果与编辑内容会自动保存";
    }
    if (this.els.projClose) this.els.projClose.disabled = !project;
  }

  renderProjects(items, currentSlug) {
    if (!this.els.projList) return;
    const list = this.els.projList;
    list.textContent = "";
    this.els.projEmpty.hidden = items.length > 0;
    for (const item of items) {
      const li = document.createElement("li");
      li.className = `proj-item${item.slug === currentSlug ? " active" : ""}`;
      li.dataset.slug = item.slug;

      const title = document.createElement("div");
      title.className = "p-name";
      title.textContent = item.name;

      const meta = document.createElement("div");
      meta.className = "p-meta";
      meta.textContent = `${item.pages} 页 · ${item.chars} 字 · ${item.updated || ""}`;

      const del = document.createElement("button");
      del.className = "mini p-del";
      del.title = "删除项目（含已保存文本）";
      del.textContent = "×";
      del.addEventListener("click", (event) => {
        event.stopPropagation();
        this.cb.onDeleteProject(item.slug, item.name);
      });

      li.appendChild(title);
      li.appendChild(meta);
      li.appendChild(del);
      li.addEventListener("click", () => this.cb.onOpenProject(item.slug));
      list.appendChild(li);
    }
  }
}
