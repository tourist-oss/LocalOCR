// 自动拆分自 app.js 的「手稿视图」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ManuscriptFeature {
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

}
