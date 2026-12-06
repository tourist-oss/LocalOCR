// 自动拆分自 app.js 的「设置」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class SettingsFeature {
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
    $("set-polish").value = s.polish_display || "collapse";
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

}
