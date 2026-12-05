// 自动拆分自 app.js 的「批量多选」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class BatchFeature {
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

}
