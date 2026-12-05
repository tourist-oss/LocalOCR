// 自动拆分自 app.js 的「大纲」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class OutlineFeature {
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

}
