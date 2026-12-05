// 服务层统一出口：业务只 import 这里，不直接依赖具体后端地址或桌面桥。
export * from "./http/client.js";
export * from "./http/manuscript.js";
export * from "./http/projects.js";
export * from "./http/drafts.js";
export * from "./http/outline.js";
export * from "./http/lexicon.js";
export * from "./http/assets.js";
export * from "./http/settings.js";
export * from "./system/bridge.js";
export * from "./system/files.js";
export * from "./system/shell.js";

import { manuscriptApi } from "./http/manuscript.js";
import { projectsApi } from "./http/projects.js";
import { draftsApi } from "./http/drafts.js";
import { outlineApi } from "./http/outline.js";
import { lexiconApi } from "./http/lexicon.js";
import { assetsApi } from "./http/assets.js";
import { settingsApi } from "./http/settings.js";

// 兼容既有调用：api.xxx 仍是同一个扁平对象，只是实现已分域。
export const api = {
  ...manuscriptApi,
  ...projectsApi,
  ...draftsApi,
  ...outlineApi,
  ...lexiconApi,
  ...assetsApi,
  ...settingsApi,
};
