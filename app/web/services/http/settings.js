// 设置与纠错规则域。
import { request, postJSON, getJSON } from "./client.js";

export const settingsApi = {
  settings: () => request("/api/settings"),
  saveSettings: (data) => postJSON("/api/settings", data),
  saveRules: (rules) => postJSON("/api/rules", { rules }),
  rulePresets: () => getJSON("/api/rules/presets"),
  applyRules: () => postJSON("/api/rules/apply", {}),
  vlmModels: () => getJSON("/api/vlm/models"),
  vlmStop: () => postJSON("/api/vlm/stop", {}),
  vlmDownload: (id) => postJSON("/api/vlm/download", { id }),
  vlmCancel: (id) => postJSON("/api/vlm/cancel", { id }),
  vlmDelete: (id) => postJSON("/api/vlm/delete", { id }),
};
