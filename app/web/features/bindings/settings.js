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
    this.on($("set-polish"), "change", () => {
      this.persistSettings({ polish_display: $("set-polish").value }, false);
      // 立刻按新方式重画当前页（折叠 / 标红 / 不显示）
      if (this.currentPage) this.applyPolish(this.currentPage);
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
    const vlmList = $("vlm-list");
    if (vlmList) {
      this.on(vlmList, "click", (event) => {
        const btn = event.target.closest("button[data-act]");
        const row = btn && btn.closest(".vlm-row");
        if (!btn || !row) return;
        void this.vlmAction(btn.dataset.act, row.dataset.id);
      });
      this.cleanup(() => {
        if (this._vlmTimer) clearTimeout(this._vlmTimer);
        this._vlmTimer = 0;
      });
    }
    void this.refreshVlmTiers();
  }

  /** VLM 精修档：模型没下载/不完整时把选项置灰，并说明缺什么。 */
  async refreshVlmTiers() {
    let items = [];
    try {
      const res = await api.vlmModels();
      items = res.items || [];
    } catch {
      items = [];
    }
    this.renderVlmList(items);
    this.scheduleVlmPoll(items);
    const byId = new Map(items.map((it) => [it.id, it]));
    const missing = [];
    document.querySelectorAll("option[data-vlm]").forEach((opt) => {
      const info = byId.get(opt.value);
      const label = opt.dataset.label || (opt.dataset.label = opt.textContent);
      const ready = Boolean(info && info.ready);
      opt.disabled = !ready;
      if (ready) {
        opt.textContent = label;
        opt.title = `${info.name} · ${info.license} · ${info.size_mb} MB`;
      } else {
        opt.textContent = `${label}（需先下载）`;
        opt.title = (info && info.reason) || "模型未下载";
        if (!missing.includes(label)) missing.push(label);
      }
    });
    const hint = $("vlm-hint");
    if (hint) {
      hint.hidden = missing.length === 0;
      hint.textContent = missing.length ? `以下精修档还没下载模型：${missing.join("、")}。点上面「下载」即可，约 1–2 GB/个。` : "";
    }
  }

  /** 渲染设置页的模型列表（下载进度、按钮）。 */
  renderVlmList(items) {
    const box = $("vlm-list");
    if (!box) return;
    if (!items.length) {
      box.textContent = "";
      const tip = document.createElement("p");
      tip.className = "hint";
      tip.textContent = "读不到模型状态";
      box.appendChild(tip);
      return;
    }
    const html = items.map((it) => {
      const partial = it.partial || 0;
      const running = it.state === "running";
      const pct = it.total
        ? Math.min(100, Math.round((((running ? it.done : partial) || 0) / it.total) * 100))
        : 0;
      const stateText =
        it.state === "running"
          ? `下载中 ${pct}%（${fmtMb(it.done)} / ${fmtMb(it.total)}）`
          : it.state === "error"
            ? `失败：${it.error || "未知错误"}${partial ? `（已下 ${fmtMb(partial)}，可续传）` : ""}`
            : it.state === "cancelled"
              ? `已暂停${partial ? `（已下 ${fmtMb(partial)}，可续传）` : ""}`
              : it.ready
                ? `已就绪${it.running ? " · 运行中" : ""}`
                : `未下载${partial ? `（已有 ${fmtMb(partial)}，可续传）` : ""}${it.reason ? "（" + it.reason + "）" : ""}`;
      return `<div class="vlm-row" data-id="${it.id}">
        <div class="vlm-head"><b>${it.label}</b><span class="vlm-meta">${it.name} · ${it.size_mb} MB · ${it.license}</span></div>
        <div class="vlm-bar"><i style="width:${pct}%"></i></div>
        <div class="vlm-foot">
          <span class="vlm-state">${stateText}</span>
          <button class="mini" data-act="download" ${running || it.ready ? "disabled" : ""}>${partial ? "继续" : "下载"}</button>
          <button class="mini" data-act="cancel" ${running ? "" : "disabled"}>取消</button>
          <button class="mini" data-act="delete" ${it.ready || running || partial ? "" : "disabled"}>删除</button>
        </div>
      </div>`;
    });
    box.innerHTML = html.join("");
  }

  /** 有下载在进行时每 1.2 秒刷新一次，结束后自动停。 */
  scheduleVlmPoll(items) {
    const busy = items.some((it) => it.state === "running");
    if (this._vlmTimer) {
      clearTimeout(this._vlmTimer);
      this._vlmTimer = 0;
    }
    if (!busy) return;
    this._vlmTimer = setTimeout(() => {
      this._vlmTimer = 0;
      void this.refreshVlmTiers();
    }, 1200);
  }

  async vlmAction(act, id) {
    try {
      const fn = act === "download" ? api.vlmDownload : act === "cancel" ? api.vlmCancel : api.vlmDelete;
      const res = await fn(id);
      if (res && res.message) this.toast(res.message);
    } catch (error) {
      this.toast(`操作失败：${error.message}`);
    }
    await this.refreshVlmTiers();
  }
}

function fmtMb(bytes) {
  const mb = (Number(bytes) || 0) / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}
