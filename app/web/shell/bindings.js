// 事件绑定聚合：具体绑定已按域拆到 features/bindings/*.js，这里只按原顺序调用。
// 顺序有意义：后绑定的会覆盖先绑定的同 id 处理。
// 所有监听都经 this.on(...) 登记在 lifecycle 上，unmount() 一次性摘干净。
export class BindingsFeature {
  mount() {
    this.bindActivityBar();
    this.bindDocToolbar();
    this.bindWelcome();
    this.bindBatchBar();
    this.bindProjectPanel();
    this.bindMergePanel();
    this.bindSettingsPanel();
    this.bindLexiconUi();
    this.bindImagePane();
    this.bindContextMenus();
    this.bindOutputPanel();
    this.bindReviewBar();
    this.bindFindBar();
    this.bindSplitters();
    this.bindDropFiles();
    this.bindShortcuts();
    this.bindWindowResize();
  }

  unmount() {
    this.lifecycle.dispose();
  }
}
