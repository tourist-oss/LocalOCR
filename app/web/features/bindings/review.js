// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ReviewBindings {

  bindReviewBar() {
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
  }
}
