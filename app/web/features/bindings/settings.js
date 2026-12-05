// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class SettingsBindings {

  bindSettingsPanel() {
    // 设置
    this.on($("set-tier"), "change", () => this.setTier($("set-tier").value));
    this.on($("set-font"), "input", () => {
      const size = Number($("set-font").value);
      $("set-font-val").textContent = String(size);
      this.editor.setFontSize(size);
      this.persistSettings({ font_size: size });
    });
    this.on($("set-family"), "change", () => {
      const family = $("set-family").value;
      this.editor.setFontFamily(family);
      this.persistSettings({ font_family: family });
    });
    this.on($("set-theme"), "change", () => {
      const theme = $("set-theme").value;
      document.documentElement.dataset.theme = theme;
      this.persistSettings({ theme });
      this.editor.scheduleMinimap(0);
    });
    this.on($("set-image"), "change", () => this.toggleImage());
    this.on($("set-link-boxes"), "change", () => {
      this.persistSettings({ link_boxes: $("set-link-boxes").checked });
      this.scheduleOverlay();
    });
    this.on($("set-refine"), "change", () => {
      this.persistSettings({ refine: $("set-refine").checked }, false);
      this.toast($("set-refine").checked ? "已开启二次识别，下次识别生效" : "已关闭二次识别，下次识别生效");
    });
    this.on($("set-original"), "change", () => {
      this.setCompare($("set-original").checked, false);
      this.persistSettings({ show_original: $("set-original").checked }, false);
    });
    this.on($("btn-hide-compare"), "click", () => {
      this.setCompare(false);
      $("set-original").checked = false;
    });
    this.on(this.el.textarea, "scroll", () => this.syncCompareScroll());
    for (const id of ["set-prep-rotate", "set-prep-trim", "set-prep-contrast", "set-prep-deskew"]) {
      this.on($(id), "change", () => this.persistSettings({ preprocess: this.readPrep() }, false));
    }
    this.on($("btn-rule-add"), "click", () => this.addRule());
    this.on($("btn-rule-presets"), "click", () => this.addPresetRules());
    this.on($("btn-rule-apply"), "click", () => this.applyRulesNow());
    this.on($("btn-settings-export"), "click", () => this.exportSettingsFile());
    this.on($("btn-mig-scan"), "click", () => void this.scanLegacy());
    this.on($("btn-mig-run"), "click", () => void this.runMigrate());
    this.on($("btn-settings-import"), "click", () => this.importSettingsFile());
    this.on($("btn-prep-apply"), "click", () => this.applyPreprocessNow());
    this.on($("btn-pick-export"), "click", async () => {
      const picked = await pickSaveDir();
      if (!picked || !picked.length) return;
      $("set-export").value = picked[0];
      this.persistSettings({ export_dir: picked[0] });
      this.toast("导出目录已设置");
    });
  }
}
