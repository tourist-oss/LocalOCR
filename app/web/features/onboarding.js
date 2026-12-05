// 自动拆分自 app.js 的「首启引导」分区；行为与拆分前一致。
import { $ } from "../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../config.js";

export class OnboardingFeature {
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

}
