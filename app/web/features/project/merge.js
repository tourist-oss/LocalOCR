// 自动拆分自 app.js 的「拼接」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class MergeFeature {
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

}
