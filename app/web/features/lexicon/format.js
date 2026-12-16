/** 格式规范化：勾选规则、预览、整页应用 */
import { $ } from "../../core/dom.js";
import {
  api,
} from "../../services/index.js";

export class FormatFeature {
  formatKeys() {
    return Array.from(document.querySelectorAll("#fmt-rules input:checked")).map((el) => el.value);
  }

  async openFormatDialog() {
    if (!this.currentId) {
      this.toast("先打开一页");
      return;
    }
    $("format-dialog").hidden = false;
    $("fmt-preview").textContent = "正在检查…";
    $("fmt-sum").textContent = "";
    try {
      const data = await api.formatPlan(this.currentId, null);
      this.renderFormatRules(data.rules || []);
      this.formatRules = data.rules || [];
      await this.loadFormatPreview();
    } catch (err) {
      $("fmt-preview").textContent = err.message;
    }
  }

  renderFormatRules(rules) {
    const box = $("fmt-rules");
    if (box.childElementCount || !rules.length) return;
    for (const rule of rules) {
      const label = document.createElement("label");
      label.className = "fmt-rule";
      label.title = rule.desc;
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = rule.key;
      input.checked = true;
      input.addEventListener("change", () => this.loadFormatPreview());
      const span = document.createElement("span");
      span.textContent = rule.label;
      label.append(input, span);
      box.append(label);
    }
  }

  async loadFormatPreview() {
    if (!this.currentId) return;
    const keys = this.formatKeys();
    if (!keys.length) {
      $("fmt-preview").innerHTML = '<div class="fmt-empty">没有选中任何规则。</div>';
      $("fmt-sum").textContent = "";
      return;
    }
    try {
      const data = await api.formatPlan(this.currentId, keys);
      const stats = data.stats || {};
      const changed = stats.changed || 0;
      $("fmt-sum").textContent = changed
        ? `本页 ${stats.lines || 0} 行里有 ${changed} 行会被改动`
        : "本页没有需要改的地方";
      const box = $("fmt-preview");
      box.textContent = "";
      if (!changed) {
        box.innerHTML = '<div class="fmt-empty">没有需要改的地方。</div>';
        return;
      }
      for (const hit of data.hits || []) {
        const row = document.createElement("div");
        row.className = "fmt-line";
        const no = document.createElement("span");
        no.className = "fmt-no";
        no.textContent = `L${hit.line}`;
        const before = document.createElement("span");
        before.className = "fmt-before";
        before.textContent = hit.before;
        const arrow = document.createElement("span");
        arrow.textContent = "  →  ";
        const after = document.createElement("span");
        after.className = "fmt-after";
        after.textContent = hit.after;
        row.append(no, before, arrow, after);
        box.append(row);
      }
    } catch (err) {
      $("fmt-preview").textContent = err.message;
    }
  }

  async applyFormat() {
    if (!this.currentId) return;
    const keys = this.formatKeys();
    if (!keys.length) {
      this.toast("没有选中任何规则", true);
      return;
    }
    try {
      const data = await api.formatApply(this.currentId, keys);
      $("format-dialog").hidden = true;
      if (!data.changed) {
        this.toast("没有需要改的地方");
        return;
      }
      // 同一页调 openDoc 会早退（不重载），所以直接用返回的文本刷新编辑器
      if (typeof data.text === "string") {
        const imagePages = this.snapshot?.pages || [];
        const page = imagePages.find((item) => item.id === this.currentId);
        if (page) {
          page.text = data.text;
          this.editor.load(page);
          this.tabs.markClean?.(this.currentId);
        }
      }
      this.toast(`已规范化 ${data.changed} 行`);
      await this.refreshLexicon(this.currentId);
    } catch (err) {
      this.toast(err.message, true);
    }
  }
}
