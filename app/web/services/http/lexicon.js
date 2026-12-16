// 词库 / 专名 / 格式规范化域。
import { request, postJSON } from "./client.js";

export const lexiconApi = {
  // 词库：像输入法词库一样维护「认识的字词」，不认识的标出来
  lexicon: () => request("/api/lexicon"),
  lexiconPage: (id) => request(`/api/lexicon/page?id=${encodeURIComponent(id)}`),
  lexiconToggle: (enabled) => postJSON("/api/lexicon/toggle", { enabled }),
  lexiconAdd: (words, scope = "project") => postJSON("/api/lexicon/add", { words, scope }),
  lexiconIgnore: (words) => postJSON("/api/lexicon/ignore", { words }),
  lexiconRemove: (word, scope = "project") => postJSON("/api/lexicon/remove", { word, scope }),
  lexiconLists: () => request("/api/lexicon/lists"),
  lexiconMerge: (from, to, words = null) =>
    postJSON("/api/lexicon/merge", { from, to, words }),
  lexiconUnignore: (words) => postJSON("/api/lexicon/unignore", { words }),
  lexicalExportUrl: (scope = "user") =>
    `/api/lexicon/export?scope=${encodeURIComponent(scope)}`,
  lexiconImport: (path, scope = "user") => postJSON("/api/lexicon/import", { path, scope }),
  lexiconComplete: (tail, manual = false) =>
    request(`/api/lexicon/complete?tail=${encodeURIComponent(tail)}${manual ? "&manual=1" : ""}`),
  completeToggle: (enabled) => postJSON("/api/complete/toggle", { enabled }),
  targetsToggle: (enabled) => postJSON("/api/targets/toggle", { enabled }),
  // 专名基准（人物 / 设定）：正文里形近、同音的错写会被标出来
  canon: () => request("/api/canon"),
  canonPage: (id) => request(`/api/canon/page?id=${encodeURIComponent(id)}`),
  canonSave: (kind, content) => postJSON("/api/canon/save", { kind, content }),
  formatPlan: (id, rules) => postJSON("/api/format/plan", { page: id, rules }),
  formatApply: (id, rules) => postJSON("/api/format/apply", { page: id, rules }),
};
