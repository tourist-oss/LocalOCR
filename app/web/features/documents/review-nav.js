// 自动拆分自 app.js 的「复核导航」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ReviewNavFeature {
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

}
