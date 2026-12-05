// 词库域的界面入口：开关、徽标、词库管理、专名基准、格式规范化、替换历史。
// 与 settings.js 的分工：这里全是「词库/校对」这条链上的东西。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class LexiconUiBindings {
  bindLexiconUi() {
    this.on($("set-lex"), "change", async () => {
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

    this.on($("set-complete"), "change", async () => {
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
    this.on($("set-targets"), "change", async () => {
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
    this.on($("status-targets"), "click", () => this.jumpNextTarget());
    this.on($("status-quality"), "click", () => {
      const el = $("status-quality");
      const rect = el.getBoundingClientRect();
      this.openQualityMenu(rect.left, rect.top - 6);
    });
    this.on($("btn-lex-manage"), "click", () => this.openLexManage());
    this.on($("btn-lexm-x"), "click", () => ($("lex-manage-dialog").hidden = true));
    this.on($("btn-lexm-close"), "click", () => ($("lex-manage-dialog").hidden = true));
    this.on($("lexm-filter"), "input", () => this.renderLexManage());
    this.on($("btn-lexm-to-project"), "click", () => this.mergeLexicon("user", "project"));
    this.on($("btn-lexm-to-user"), "click", () => this.mergeLexicon("project", "user"));
    this.on($("btn-lexm-export"), "click", () => this.exportLexiconLists());
    this.on($("btn-canon-person"), "click", () => this.openCanonDialog("person"));
    this.on($("btn-canon-setting"), "click", () => this.openCanonDialog("setting"));
    this.on($("btn-canon-x"), "click", () => this.closeCanonDialog());
    this.on($("btn-canon-cancel"), "click", () => this.closeCanonDialog());
    this.on($("btn-canon-save"), "click", () => this.saveCanon());
    this.on($("btn-format"), "click", () => this.openFormatDialog());
    this.on($("btn-format-x"), "click", () => ($("format-dialog").hidden = true));
    this.on($("btn-format-cancel"), "click", () => ($("format-dialog").hidden = true));
    this.on($("btn-format-apply"), "click", () => this.applyFormat());
    this.on($("lr-history"), "click", () => this.openUndoDialog());
    this.on($("btn-undo-x"), "click", () => ($("undo-dialog").hidden = true));
    this.on($("btn-undo-close"), "click", () => ($("undo-dialog").hidden = true));
    this.on($("btn-undo-all"), "click", () => this.undoAllSteps());
    this.on($("canon-dialog"), "click", (event) => {
      if (event.target.id === "canon-dialog") this.closeCanonDialog();
    });
    this.on($("btn-lex-import"), "click", () => void this.importLexicon());
    this.on($("btn-lex-close"), "click", () => ($("lex-dialog").hidden = true));
    this.on($("btn-lex-add-all"), "click", () => void this.lexAll("add"));
    this.on($("btn-lex-ignore-all"), "click", () => void this.lexAll("ignore"));
    this.on($("lex-dialog"), "click", (event) => {
      if (event.target === $("lex-dialog")) $("lex-dialog").hidden = true;
    });
  }
}
