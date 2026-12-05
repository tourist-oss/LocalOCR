// 主窗口装配：注册并安装功能模块，然后启动。
// 插件只需在 registry 里追加自己的 feature/command/view，不用改这里。
import { createRegistry } from "./core/registry.js";
import { createBus } from "./core/events.js";
import { createStore } from "./core/store.js";
import { createContext } from "./core/context.js";
import { runSelfCheck } from "./core/selfcheck.js";
import { LifecycleFeature } from "./core/lifecycle.js";
import { App } from "./shell/app.js";
import { api } from "./services/index.js";

import { OnboardingFeature } from "./features/onboarding.js";
import { SettingsFeature } from "./features/settings/index.js";
import { RecentFeature } from "./features/settings/recent.js";
import { RulesFeature } from "./features/settings/rules.js";
import { ConfigIoFeature } from "./features/settings/config-io.js";
import { StatusFeature } from "./features/status/poll.js";
import { ManuscriptFeature } from "./features/manuscript/index.js";
import { OutlineFeature } from "./features/outline/index.js";
import { DocumentsFeature } from "./features/documents/index.js";
import { LexiconFeature } from "./features/lexicon/index.js";
import { FormatFeature } from "./features/lexicon/format.js";
import { ReviewFeature } from "./features/lexicon/review.js";
import { WritingFeature } from "./features/writing/index.js";
import { WelcomeFeature } from "./features/welcome.js";
import { DocumentToolsFeature } from "./features/documents/tools.js";
import { BatchFeature } from "./features/documents/batch.js";
import { ManuscriptActionsFeature } from "./features/manuscript/actions.js";
import { ProjectFeature } from "./features/project/index.js";
import { MergeFeature } from "./features/project/merge.js";
import { SearchFeature } from "./features/search.js";
import { ReviewNavFeature } from "./features/documents/review-nav.js";
import { ViewFeature } from "./ui/view.js";
import { CommandsFeature } from "./features/commands.js";
import { ToastFeature } from "./ui/toast.js";
import { BindingsFeature } from "./shell/bindings.js";
import { ViewBindings } from "./features/bindings/view.js";
import { ManuscriptBindings } from "./features/bindings/manuscript.js";
import { WelcomeBindings } from "./features/bindings/welcome.js";
import { BatchBindings } from "./features/bindings/batch.js";
import { ProjectBindings } from "./features/bindings/project.js";
import { SettingsBindings } from "./features/bindings/settings.js";
import { LexiconUiBindings } from "./features/bindings/lexicon-ui.js";
import { DocumentsBindings } from "./features/bindings/documents.js";
import { ReviewBindings } from "./features/bindings/review.js";
import { SearchBindings } from "./features/bindings/search.js";
import { ShortcutsBindings } from "./features/bindings/shortcuts.js";

const registry = createRegistry();
registry
  .registerFeature("onboarding", OnboardingFeature)
  .registerFeature("settings", SettingsFeature)
  .registerFeature("settings.recent", RecentFeature)
  .registerFeature("settings.rules", RulesFeature)
  .registerFeature("settings.config-io", ConfigIoFeature)
  .registerFeature("status", StatusFeature)
  .registerFeature("manuscript", ManuscriptFeature)
  .registerFeature("outline", OutlineFeature)
  .registerFeature("documents", DocumentsFeature)
  .registerFeature("lexicon", LexiconFeature)
  .registerFeature("lexicon.format", FormatFeature)
  .registerFeature("lexicon.review", ReviewFeature)
  .registerFeature("writing", WritingFeature)
  .registerFeature("welcome", WelcomeFeature)
  .registerFeature("documents.tools", DocumentToolsFeature)
  .registerFeature("documents.batch", BatchFeature)
  .registerFeature("manuscript.actions", ManuscriptActionsFeature)
  .registerFeature("project", ProjectFeature)
  .registerFeature("project.merge", MergeFeature)
  .registerFeature("search", SearchFeature)
  .registerFeature("documents.review-nav", ReviewNavFeature)
  .registerFeature("view", ViewFeature)
  .registerFeature("commands", CommandsFeature)
  .registerFeature("toast", ToastFeature)
  .registerFeature("bindings.view", ViewBindings)
  .registerFeature("bindings.manuscript", ManuscriptBindings)
  .registerFeature("bindings.welcome", WelcomeBindings)
  .registerFeature("bindings.batch", BatchBindings)
  .registerFeature("bindings.project", ProjectBindings)
  .registerFeature("bindings.settings", SettingsBindings)
  .registerFeature("bindings.lexicon-ui", LexiconUiBindings)
  .registerFeature("bindings.documents", DocumentsBindings)
  .registerFeature("bindings.review", ReviewBindings)
  .registerFeature("bindings.search", SearchBindings)
  .registerFeature("bindings.shortcuts", ShortcutsBindings)
  .registerFeature("lifecycle", LifecycleFeature)
  .registerFeature("bindings", BindingsFeature);

registry.installInto(App);

const app = new App();
// 运行时内核：功能模块与未来插件通过它拿到受控入口，而不是全局 window。
app.api = api;
app.bus = createBus();
app.store = createStore({});
app.ctx = createContext(app);
app.registry = registry;
window.__app = app;

// 挂载：每个特性若有 mount() 就在这里执行（事件绑定全部登记到 lifecycle）
registry.mountAll(app);

app.init()
  .then(() => runSelfCheck(app))
  .catch((error) => {
    console.error(error);
    document.body.innerHTML = `<pre style="padding:24px;font:13px monospace">启动失败：${error.message}</pre>`;
  });
