// 文件选择/读取/保存：桌面壳用原生对话框，浏览器里退回 <input type=file> 上传。
// 所有与「本地文件系统」打交道的入口都收在这里，业务模块不直接碰 <input>。
import { hasBridge } from "./bridge.js";
import { manuscriptApi } from "../http/manuscript.js";

export async function pickFiles() {
  if (!hasBridge()) return null;
  return (await window.pywebview.api.pick_files()) || [];
}

export async function pickFolder() {
  if (!hasBridge()) return null;
  return (await window.pywebview.api.pick_folder()) || [];
}

export async function pickSaveDir() {
  if (!hasBridge()) return null;
  return (await window.pywebview.api.pick_save_dir()) || [];
}

// 选单张图片：桌面壳用原生对话框，浏览器里走上传（上传后落在临时目录，路径仍可用）
export async function pickImage() {
  if (hasBridge() && typeof window.pywebview.api.pick_image === "function") {
    const picked = (await window.pywebview.api.pick_image()) || [];
    return picked[0] || "";
  }
  const results = await uploadDialog(false);
  const ok = results.find((item) => item.ok && item.path);
  return ok ? ok.path : "";
}

// 保存一份文本到用户选的位置（设置导出用）；返回路径，取消返回空串
export async function saveTextFile(name, content) {
  if (hasBridge() && typeof window.pywebview.api.save_json === "function") {
    return (await window.pywebview.api.save_json(name, content)) || "";
  }
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return name;
}

// 选一个 JSON/text 文件读回文本（设置导入用）
export function readTextFile(accept = ".json") {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";
    document.body.appendChild(input);
    input.addEventListener("change", async () => {
      const file = (input.files || [])[0];
      input.remove();
      if (!file) return resolve("");
      resolve(await file.text());
    });
    input.click();
  });
}

// 选一个文本文件（导入章节 / 大纲建章用）
export async function pickTextFile(accept = ".txt,.md,.markdown") {
  if (hasBridge() && typeof window.pywebview.api.pick_text === "function") {
    const picked = (await window.pywebview.api.pick_text()) || [];
    return picked[0] || "";
  }
  const results = await uploadDialog(false, accept);
  const ok = results.find((item) => item.ok && item.path);
  return ok ? ok.path : "";
}

// 资料库：任意类型、可多选
export async function pickFilesAny() {
  if (hasBridge() && typeof window.pywebview.api.pick_any === "function") {
    return (await window.pywebview.api.pick_any()) || [];
  }
  const results = await uploadDialog(true, "");
  return results.filter((item) => item.ok && item.path).map((item) => item.path);
}

// 浏览器回退：<input type=file> 上传
export function uploadDialog(multiple = true, accept = "image/*") {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = "none";
    document.body.appendChild(input);
    input.addEventListener("change", async () => {
      const files = Array.from(input.files || []);
      input.remove();
      const results = [];
      for (const file of files) {
        try {
          results.push(await manuscriptApi.upload(file));
        } catch (error) {
          results.push({ ok: false, error: error.message });
        }
      }
      resolve(results);
    });
    input.click();
  });
}
