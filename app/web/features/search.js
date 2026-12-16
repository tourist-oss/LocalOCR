// 自动拆分自 app.js 的「查找」分区；行为与拆分前一致。
import { $ } from "../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../config.js";

export class SearchFeature {
  // ------------------------------------------------------------ 查找
  openFind(withReplace = false) {
    if (!this.editor.pageId) return;
    const bar = $("findbar");
    bar.hidden = false;
    const input = $("find-input");
    const selected = this.el.textarea.value.slice(
      this.el.textarea.selectionStart,
      this.el.textarea.selectionEnd
    );
    if (selected && selected.length < 80 && !selected.includes("\n")) input.value = selected;
    $("replace-input").style.display = withReplace ? "" : "none";
    $("btn-replace-one").style.display = withReplace ? "" : "none";
    $("btn-replace-all").style.display = withReplace ? "" : "none";
    input.focus();
    input.select();
    this.updateFindCount();
  }

  closeFind() {
    $("findbar").hidden = true;
    this.el.textarea.focus();
  }

  updateFindCount() {
    const query = $("find-input").value;
    const total = query ? this.editor.countMatches(query) : 0;
    $("find-count").textContent = `${total}`;
    // 替换预览：告诉用户点"全部替换"会改几处，避免盲操作
    const hint = $("replace-hint");
    if (hint) {
      const replacement = $("replace-input").value;
      hint.hidden = !query;
      hint.textContent = !query
        ? ""
        : total === 0
          ? "没有匹配"
          : `全部替换会改 ${total} 处${replacement === query ? "（和原文相同）" : ""}`;
    }
  }

  findStep(backward = false) {
    const query = $("find-input").value;
    if (!query) return;
    const from = backward
      ? this.el.textarea.selectionStart
      : this.el.textarea.selectionEnd;
    const hit = this.editor.find(query, from, backward);
    if (!hit) {
      this.toast("没有找到匹配项", true);
      return;
    }
    this.editor.gotoOffset(hit.start, hit.end);
  }

  replaceOne() {
    const query = $("find-input").value;
    const replacement = $("replace-input").value;
    if (!query) return;
    const ta = this.el.textarea;
    const selected = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    if (selected === query) {
      ta.setRangeText(replacement, ta.selectionStart, ta.selectionEnd, "end");
      ta.dispatchEvent(new Event("input"));
    }
    this.findStep(false);
    this.updateFindCount();
  }

  replaceAll() {
    const query = $("find-input").value;
    const replacement = $("replace-input").value;
    if (!query) return;
    const count = this.editor.replaceAll(query, replacement);
    this.updateFindCount();
    this.toast(`替换了 ${count} 处`);
  }

}
