// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class SettingsBindings {

  bindSettingsPanel() {
    // 设置
    $("set-tier").addEventListener("change", () => this.setTier($("set-tier").value));
    $("set-font").addEventListener("input", () => {
      const size = Number($("set-font").value);
      $("set-font-val").textContent = String(size);
      this.editor.setFontSize(size);
      this.persistSettings({ font_size: size });
    });
    $("set-family").addEventListener("change", () => {
      const family = $("set-family").value;
      this.editor.setFontFamily(family);
      this.persistSettings({ font_family: family });
    });
    $("set-theme").addEventListener("change", () => {
      const theme = $("set-theme").value;
      document.documentElement.dataset.theme = theme;
      this.persistSettings({ theme });
      this.editor.scheduleMinimap(0);
    });
    $("set-image").addEventListener("change", () => this.toggleImage());
    $("set-link-boxes").addEventListener("change", () => {
      this.persistSettings({ link_boxes: $("set-link-boxes").checked });
      this.scheduleOverlay();
    });
    $("set-refine").addEventListener("change", () => {
      this.persistSettings({ refine: $("set-refine").checked }, false);
      this.toast($("set-refine").checked ? "已开启二次识别，下次识别生效" : "已关闭二次识别，下次识别生效");
    });
    $("set-original").addEventListener("change", () => {
      this.setCompare($("set-original").checked, false);
      this.persistSettings({ show_original: $("set-original").checked }, false);
    });
    $("set-lex").addEventListener("change", async () => {
      const on = $("set-lex").checked;
      try {
        const data = await api.lexiconToggle(on);
        this.persistSettings({ lexicon: { enabled: on } }, false);
        // 本地立刻更新 snapshot：refreshLexicon 读的是它，不能等状态轮询
        if (this.snapshot) {
          this.snapshot.lexicon = Object.assign({}, this.snapshot.lexicon || {}, { enabled: on });
        }
        this.updateLexStats(data);
        this.toast(on ? "已开启词库检查：词库外的词会画波浪线" : "已关闭词库检查");
      } catch (error) {
        $("set-lex").checked = !on;
        this.toast(error.message, true);
      }
      await this.refreshLexicon(this.currentId);
    });

    $("set-complete").addEventListener("change", async () => {
      const on = $("set-complete").checked;
      try {
        await api.completeToggle(on);
        this.persistSettings({ complete: { enabled: on } }, false);
        if (this.snapshot) {
          this.snapshot.lexicon = Object.assign({}, this.snapshot.lexicon || {}, { complete: on });
        }
        if (!on) this.editor.closeComplete();
        this.toast(
          on
            ? "已开启输入提示：打出几个字会列候选词，↑↓ 选、Tab/Enter 补上"
            : "已关闭输入提示；仍可按 Ctrl+空格 手动唤出候选"
        );
      } catch (error) {
        $("set-complete").checked = !on;
        this.toast(error.message, true);
      }
    });
    $("set-targets").addEventListener("change", async () => {
      const on = $("set-targets").checked;
      try {
        await api.targetsToggle(on);
        this.persistSettings({ targets: { enabled: on } }, false);
        if (this.snapshot) {
          this.snapshot.lexicon = Object.assign({}, this.snapshot.lexicon || {}, { targets: on });
        }
        await this.refreshLexicon(this.currentId);
        this.toast(on ? "已开启待核靶点：数字日期、生僻字、风格化写法会标虚线" : "已关闭待核靶点");
      } catch (error) {
        $("set-targets").checked = !on;
        this.toast(error.message, true);
      }
    });
    $("status-targets").addEventListener("click", () => this.jumpNextTarget());
    $("status-quality").addEventListener("click", () => {
      const el = $("status-quality");
      const rect = el.getBoundingClientRect();
      this.openQualityMenu(rect.left, rect.top - 6);
    });
    $("btn-lex-manage").addEventListener("click", () => this.openLexManage());
    $("btn-lexm-x").addEventListener("click", () => ($("lex-manage-dialog").hidden = true));
    $("btn-lexm-close").addEventListener("click", () => ($("lex-manage-dialog").hidden = true));
    $("lexm-filter").addEventListener("input", () => this.renderLexManage());
    $("btn-lexm-to-project").addEventListener("click", () => this.mergeLexicon("user", "project"));
    $("btn-lexm-to-user").addEventListener("click", () => this.mergeLexicon("project", "user"));
    $("btn-lexm-export").addEventListener("click", () => this.exportLexiconLists());
    $("btn-canon-person").addEventListener("click", () => this.openCanonDialog("person"));
    $("btn-canon-setting").addEventListener("click", () => this.openCanonDialog("setting"));
    $("btn-canon-x").addEventListener("click", () => this.closeCanonDialog());
    $("btn-canon-cancel").addEventListener("click", () => this.closeCanonDialog());
    $("btn-canon-save").addEventListener("click", () => this.saveCanon());
    $("btn-format").addEventListener("click", () => this.openFormatDialog());
    $("btn-format-x").addEventListener("click", () => ($("format-dialog").hidden = true));
    $("btn-format-cancel").addEventListener("click", () => ($("format-dialog").hidden = true));
    $("btn-format-apply").addEventListener("click", () => this.applyFormat());
    $("lr-history").addEventListener("click", () => this.openUndoDialog());
    $("btn-undo-x").addEventListener("click", () => ($("undo-dialog").hidden = true));
    $("btn-undo-close").addEventListener("click", () => ($("undo-dialog").hidden = true));
    $("btn-undo-all").addEventListener("click", () => this.undoAllSteps());
    $("canon-dialog").addEventListener("click", (event) => {
      if (event.target.id === "canon-dialog") this.closeCanonDialog();
    });
    $("btn-lex-import").addEventListener("click", () => void this.importLexicon());
    $("btn-lex-close").addEventListener("click", () => ($("lex-dialog").hidden = true));
    $("btn-lex-add-all").addEventListener("click", () => void this.lexAll("add"));
    $("btn-lex-ignore-all").addEventListener("click", () => void this.lexAll("ignore"));
    $("lex-dialog").addEventListener("click", (event) => {
      if (event.target === $("lex-dialog")) $("lex-dialog").hidden = true;
    });
    $("btn-hide-compare").addEventListener("click", () => {
      this.setCompare(false);
      $("set-original").checked = false;
    });
    this.el.textarea.addEventListener("scroll", () => this.syncCompareScroll());
    for (const id of ["set-prep-rotate", "set-prep-trim", "set-prep-contrast", "set-prep-deskew"]) {
      $(id).addEventListener("change", () => this.persistSettings({ preprocess: this.readPrep() }, false));
    }
    $("btn-rule-add").addEventListener("click", () => this.addRule());
    $("btn-rule-presets")?.addEventListener("click", () => this.addPresetRules());
    $("btn-rule-apply").addEventListener("click", () => this.applyRulesNow());
    $("btn-settings-export").addEventListener("click", () => this.exportSettingsFile());
    $("btn-mig-scan")?.addEventListener("click", () => void this.scanLegacy());
    $("btn-mig-run")?.addEventListener("click", () => void this.runMigrate());
    $("btn-settings-import").addEventListener("click", () => this.importSettingsFile());
    $("btn-prep-apply").addEventListener("click", () => this.applyPreprocessNow());
    $("btn-pick-export").addEventListener("click", async () => {
      const picked = await pickSaveDir();
      if (!picked || !picked.length) return;
      $("set-export").value = picked[0];
      this.persistSettings({ export_dir: picked[0] });
      this.toast("导出目录已设置");
    });
  }
}
