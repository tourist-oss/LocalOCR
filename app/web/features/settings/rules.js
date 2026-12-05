// 自动拆分自 app.js 的「纠错规则表」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class RulesFeature {
  // ------------------------------------------------------------ 纠错规则表
  readPrep() {
    return {
      rotate: $("set-prep-rotate").checked,
      trim: $("set-prep-trim").checked,
      contrast: $("set-prep-contrast").checked,
      deskew: $("set-prep-deskew").checked,
    };
  }

  collectRules() {
    const rows = [...document.querySelectorAll("#rule-list .rule-row")];
    return rows
      .map((row) => {
        const meta = row.__ruleMeta || {};
        const pair = !!row.querySelector(".rule-pair")?.checked;
        const second = row.querySelector(".rule-replacement2");
        return {
          pattern: row.querySelector(".rule-pattern").value,
          replacement: row.querySelector(".rule-replacement").value,
          replacement2: pair && second ? second.value : "",
          pair,
          regex: row.querySelector(".rule-regex").checked,
          enabled: row.querySelector(".rule-enabled").checked,
          name: meta.name || "",
        };
      })
      .filter((rule) => rule.pattern.trim() !== "");
  }

  renderRules(rules) {
    const list = $("rule-list");
    list.textContent = "";
    if (!rules.length) {
      const empty = document.createElement("div");
      empty.className = "rule-empty";
      empty.textContent = "还没有规则。点下面「+ 添加规则」。";
      list.append(empty);
      return;
    }
    for (const rule of rules) list.append(this.buildRuleRow(rule));
  }

  buildRuleRow(rule) {
    const row = document.createElement("div");
    row.className = "rule-row";
    row.__ruleMeta = { note: rule.note || "", name: rule.name || "" };
    if (rule.note) row.title = rule.note;

    const pattern = document.createElement("input");
    pattern.type = "text";
    pattern.className = "rule-pattern";
    pattern.placeholder = "查找";
    pattern.value = rule.pattern || "";

    const replacement = document.createElement("input");
    replacement.type = "text";
    replacement.className = "rule-replacement";
    replacement.placeholder = rule.pair ? "左（第一处）" : "替换为";
    replacement.value = rule.replacement || "";

    // 成对替换的第二个值：中文引号“”这种左右不同的符号
    const replacement2 = document.createElement("input");
    replacement2.type = "text";
    replacement2.className = "rule-replacement2";
    replacement2.placeholder = "右（第二处）";
    replacement2.value = rule.replacement2 || "";
    replacement2.hidden = !rule.pair;

    const remove = document.createElement("button");
    remove.className = "mini rule-del";
    remove.type = "button";
    remove.textContent = "×";
    remove.title = "删除这条规则";

    const flags = document.createElement("div");
    flags.className = "rule-flags";
    const regexLabel = document.createElement("label");
    const regex = document.createElement("input");
    regex.type = "checkbox";
    regex.className = "rule-regex";
    regex.checked = !!rule.regex;
    regexLabel.append(regex, document.createTextNode("正则"));

    const pairLabel = document.createElement("label");
    const pair = document.createElement("input");
    pair.type = "checkbox";
    pair.className = "rule-pair";
    pair.checked = !!rule.pair;
    pair.title = "第 1、3、5… 处用左值，第 2、4、6… 处用右值（中文引号用这个）";
    pairLabel.append(pair, document.createTextNode("成对"));

    const enabledLabel = document.createElement("label");
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.className = "rule-enabled";
    enabled.checked = rule.enabled !== false;
    enabledLabel.append(enabled, document.createTextNode("启用"));
    if (rule.name) {
      const nameTag = document.createElement("span");
      nameTag.className = "rule-name";
      nameTag.textContent = rule.name;
      flags.append(nameTag);
    }
    flags.append(regexLabel, pairLabel, enabledLabel);

    const validate = () => {
      let bad = false;
      if (regex.checked && pattern.value) {
        try {
          new RegExp(pattern.value);
        } catch {
          bad = true;
        }
      }
      pattern.classList.toggle("invalid", bad);
      pattern.title = bad ? "正则表达式不合法，这条不会生效" : "";
    };
    const commit = () => {
      validate();
      this.persistSettings({ rules: this.collectRules() });
    };
    const syncPair = () => {
      replacement2.hidden = !pair.checked;
      replacement.placeholder = pair.checked ? "左（第一处）" : "替换为";
      row.classList.toggle("pair", pair.checked);
    };
    syncPair();

    pattern.addEventListener("input", commit);
    replacement.addEventListener("input", commit);
    replacement2.addEventListener("input", commit);
    regex.addEventListener("change", commit);
    pair.addEventListener("change", () => {
      syncPair();
      commit();
    });
    enabled.addEventListener("change", commit);
    remove.addEventListener("click", () => {
      row.remove();
      if (!document.querySelectorAll("#rule-list .rule-row").length) {
        this.renderRules([]);
      }
      this.persistSettings({ rules: this.collectRules() });
    });

    row.append(pattern, replacement, replacement2, remove, flags);
    validate();
    return row;
  }

  addRule() {
    const list = $("rule-list");
    const empty = list.querySelector(".rule-empty");
    if (empty) empty.remove();
    const row = this.buildRuleRow({ pattern: "", replacement: "", regex: false, enabled: true });
    list.append(row);
    row.querySelector(".rule-pattern").focus();
  }

  /** 把服务端预置的标点/错字规则一次加进表里（已存在的同 pattern 跳过） */
  async addPresetRules() {
    let presets = [];
    try {
      const result = await api.rulePresets();
      presets = result.presets || [];
    } catch (error) {
      this.toast(error.message, true);
      return;
    }
    if (!presets.length) {
      this.toast("没有可用的推荐规则");
      return;
    }
    const own = this.collectRules();
    const key = (rule) => `${rule.pattern}\u0000${rule.regex ? 1 : 0}`;
    const have = new Set(own.map(key));
    const added = presets.filter((preset) => !have.has(key(preset)));
    if (!added.length) {
      this.toast("推荐规则都已经在列表里了");
      return;
    }
    this.renderRules([...own, ...added]);
    this.persistSettings({ rules: this.collectRules() });
    const off = added.filter((preset) => preset.enabled === false).length;
    this.toast(
      off
        ? `已添加 ${added.length} 条推荐规则（其中 ${off} 条默认没勾「启用」，按需打开）`
        : `已添加 ${added.length} 条推荐规则`
    );
  }

  async applyRulesNow() {
    if (!this.snapshot || !this.snapshot.pages.length) {
      this.toast("还没有识别的页", true);
      return;
    }
    if (!window.confirm("把当前规则表应用到所有已识别、且没手工改过的页？")) return;
    try {
      const result = await api.applyRules();
      this.toast(result.hits ? `规则命中 ${result.hits} 处，改动 ${result.pages} 页` : "规则没有匹配到内容");
      this.lastRev = 0;
      await this.refresh();
      if (this.currentId) this.openDoc(this.currentId);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async applyPreprocessNow() {
    if (!this.snapshot || !this.snapshot.pages.length) {
      this.toast("还没有图片", true);
      return;
    }
    if (!window.confirm("按当前预处理开关重新识别所有页？已手工编辑的文本会保留（只重建框）。")) return;
    try {
      await api.saveSettings(Object.assign({}, this.settings, { preprocess: this.readPrep() }));
      this.settings.preprocess = this.readPrep();
      await api.applyPreprocess(null, true);
      this.lastRev = 0;
      await this.refresh();
      this.toast("已重新排队识别");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

}
