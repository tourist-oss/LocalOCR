// 自动拆分自 app.js 的「状态轮询」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api } from "../../services/index.js";
import { POLL } from "../../config.js";

export class StatusFeature {
  // ------------------------------------------------------------ 状态轮询
  async poll() {
    await this.refresh();
    const delay = this.snapshot && this.snapshot.running ? POLL.running : POLL.idle;
    this.pollTimer = setTimeout(() => this.poll(), delay);
  }

  async refresh() {
    let data;
    try {
      data = await api.state(this.lastRev);
    } catch (error) {
      $("status-engine").textContent = "服务未响应";
      return;
    }
    if (data.unchanged) return;
    this.lastRev = data.rev;
    this.snapshot = data;
    this.applyState(data);
  }

  /** D4：粗估剩余时间。第一张还没出来时用档位的名义值，别让用户盯着一个空数字。 */
  estimateEta(data) {
    if (!data.running || data.total <= 0) {
      this.etaStart = 0;
      this.etaDone = 0;
      return 0;
    }
    const now = performance.now();
    if (!this.etaStart || data.done < this.etaDone) {
      this.etaStart = now;
      this.etaDone = 0;
      this.etaBase = data.done;
    }
    this.etaDone = data.done;
    const finished = data.done - (this.etaBase || 0);
    const elapsed = (now - this.etaStart) / 1000;
    const nominal = data.tier === "medium" ? 3 : data.tier === "tiny" ? 0.5 : 1;
    const per =
      finished >= 1 && elapsed > 0.4 ? Math.max(0.15, elapsed / finished) : nominal;
    const remain = Math.max(0, data.total - data.done);
    return Math.round(remain * per);
  }

  applyState(data) {
    // v5：data.drafts 是正文稿，data.pages 只剩手稿页
    const allPages = data.pages || [];
    const drafts = data.drafts || [];
    // 后端写盘失败 / 打开项目时的异常，提示出来（此前这两种情况是静默的）
    if (data.save_error) {
      if (this._lastSaveError !== data.save_error) {
        this._lastSaveError = data.save_error;
        this.toast(`保存失败：${data.save_error}`, true);
      }
    } else if (this._lastSaveError) {
      this._lastSaveError = "";
      this.toast("保存恢复正常");
    }
    if (!this._shownWarnings) this._shownWarnings = new Set();
    for (const msg of data.warnings || []) {
      if (this._shownWarnings.has(msg)) continue;
      this._shownWarnings.add(msg);
      this.toast(msg, true);
    }
    const ocrPages = allPages.filter((p) => p.kind !== "text");
    this.chapters = (data.structure || {}).chapters || [];
    if (
      this.regionChanged("docs", {
        pages: ocrPages,
        activeId: this.currentId,
        editedCount: data.edited_count,
      })
    ) {
      this.sidebar.renderDocs(ocrPages, {
        activeId: this.currentId,
        editedCount: data.edited_count,
        structure: null,   // 手稿视图就是一条待处理队列，不按卷章分组
      });
    }
    if (this.regionChanged("problems", data.problem_items || [])) {
      this.sidebar.renderProblems(data.problem_items || []);
    }
    // 校对视图顶部：一句话说清「识别到哪了、还有多少要复核」
    const proofStat = $("proof-stat");
    if (proofStat) {
      const total = data.total || allPages.filter((p) => p.kind !== "text").length;
      const pending = ocrPages.filter((p) => p.status === "pending" || p.status === "running").length;
      const failed = ocrPages.filter((p) => p.status === "error").length;
      const reviewSum = ocrPages.reduce((sum, p) => sum + (p.review || 0), 0);
      const parts = [`已识别 ${total - pending} / ${total} 页`];
      if (reviewSum) parts.push(`${reviewSum} 行待复核`);
      if (failed) parts.push(`${failed} 页失败`);
      if (!reviewSum && !failed && !pending) parts.push("全部通过");
      proofStat.textContent = parts.join(" · ");
    }
    this.updateAckButton();
    const structure = data.structure || {};
    const binds = (data.outline && data.outline.bindings) || [];
    const bindCounts = {};
    for (const b of binds) bindCounts[b.chap] = (bindCounts[b.chap] || 0) + 1;
    if (
      this.regionChanged("project", {
        project: data.project || null,
        volumes: structure.volumes || [],
        chapters: structure.chapters || [],
        drafts,
        assets: data.assets || [],
        batches: data.batches || [],
        bindCounts,
      })
    ) {
      this.sidebar.renderProject({
        project: data.project || null,
        volumes: structure.volumes || [],
        chapters: structure.chapters || [],
        drafts,
        assets: data.assets || [],
        batches: data.batches || [],
        bindCounts,
      });
    }
    if (this.regionChanged("manuscript", { batches: data.batches || [], pages: ocrPages })) {
      this.renderManuscript(data.batches || [], ocrPages);
    }
    if (!$("hand-dialog")?.hidden) this.updateHandDialogMeta();
    if (this.el.ocrPanel && !this.el.ocrPanel.hidden) {
      if (this.regionChanged("ocrPanel", { pages: data.pages || [], batches: data.batches || [] })) {
        this.renderOcrPanel(data.pages || [], data.batches || []);
      }
    }

    // 更新状态栏
    const engine = $("status-engine");
    if (data.running) {
      engine.classList.add("busy");
      const eta = this.estimateEta(data);
      engine.textContent = `识别中 ${data.done}/${data.total}${eta ? ` · 剩约 ${eta} 秒` : ""}`;
      engine.title = `第 ${Math.min(data.done + 1, data.total)}/${data.total} 张${data.current ? `：${data.current}` : ""}`;
      $("status-progress").textContent = data.current ? `· ${data.current}` : "";
      $("btn-start").disabled = true;
      $("btn-stop").disabled = false;
      document.title = `${data.done}/${data.total} · LocalOCR 文本工作台`;
    } else {
      engine.classList.remove("busy");
      engine.textContent = data.pages.length || drafts.length ? "就绪" : "空列表";
      engine.title = "就绪";
      $("status-progress").textContent = "";
      $("btn-start").disabled = false;
      $("btn-stop").disabled = true;
      this.etaStart = 0;
      document.title = "LocalOCR 文本工作台";
    }

    const progress = $("progress");
    progress.hidden = !data.running || data.total <= 0;
    if (!progress.hidden) {
      const percent = Math.round((data.done / Math.max(1, data.total)) * 100);
      $("progress-fill").style.width = `${percent}%`;
      progress.title = `${data.done}/${data.total}`;
    }

    $("status-problems").textContent = `${data.problems} 复核`;
    $("status-problems").classList.toggle("has", data.problems > 0);
    // 状态栏页码（评审 P2-9：UTF-8 是噪音，页码才有用）
    const pageNo = data.pages.findIndex((page) => page.id === this.currentId);
    const draft = (data.drafts || []).find((item) => item.id === this.currentId);
    $("status-page").textContent = draft
      ? (draft.title || "一稿")
      : pageNo >= 0
        ? `第 ${pageNo + 1}/${data.pages.length} 页`
        : data.pages.length
          ? `—/${data.pages.length} 页`
          : "—";
    this.updateQuality(data);
    // 未建项目时提醒：结果只在内存里（评审 P0-1）
    const banner = $("unsaved-banner");
    if (banner) {
      banner.hidden = Boolean(data.project) || data.pages.length === 0;
    }
    $("badge-problems").textContent = data.problems ? String(data.problems) : "";
    $("badge-problems").hidden = !data.problems;
    $("tier-select").value = data.running
      ? (data.tier || "small")
      : ((data.batches && data.batches[0] && data.batches[0].tier) || data.tier || "small");
    $("status-tier").textContent = data.tier || "small";

    // 失败页可见性：工具条上的重试入口只在真有失败时出现
    const failed = data.pages.filter((page) => page.status === "error").length;
    const retryButton = $("btn-retry-failed");
    retryButton.hidden = failed === 0 || data.running;
    retryButton.textContent = failed ? `重试失败页（${failed}）` : "重试失败页";
    if (this.currentId) {
      const current = data.pages.find((page) => page.id === this.currentId);
      if (current && current.status !== "error" && !current.missing) $("error-bar").hidden = true;
    }

    // 当前文档识别完成 → 自动载入文本
    for (const page of data.pages) {
      const prev = this.prevStatus.get(page.id);
      if (prev !== "done" && page.status === "done") {
        if (
          this.currentId === page.id &&
          this.editor.pageId !== page.id &&
          !this.editor.dirty
        ) {
          // 只刷新当前标签，不切走别的 tab（评审 P2-13）
          this.openDoc(page.id);
        }
      }
      this.prevStatus.set(page.id, page.status);
    }

    if (!this.el.panel.hidden) this.renderLogs(data.logs || []);
    this.sidebar.setProject(data.project);
    this.updateProjectChip(data.project);
    this.updateBatchBar();
    if (this.mergeActive()) {
      this.renderMergeList(data.pages);
      this.scheduleMergeRefresh();
    }
    // 识别中标题由上面的进度分支负责；这里只在空闲时设置，避免把进度标题覆盖掉
    if (!data.running) {
      document.title = data.pages.length
        ? `LocalOCR · ${data.pages.length} 个文件`
        : "LocalOCR 文本工作台";
    }
  }

  /** 按区域记录输入签名：只有真变了才重渲染，避免每次自动保存都把整棵侧栏重建 */
  regionChanged(key, value) {
    const sig = JSON.stringify(value);
    if (!this._regionSigs) this._regionSigs = {};
    if (this._regionSigs[key] === sig) return false;
    this._regionSigs[key] = sig;
    return true;
  }

  /** 手稿视图顶部：批次标题 + 进度（页网格本身复用 renderDocs 的列表） */
}
