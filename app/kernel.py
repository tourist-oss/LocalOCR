"""浏览器内核解析：优先随包分发的 WebView2 固定版，其次系统 WebView2 / Edge / 浏览器。

目标：应用不再依赖用户机器预装 WebView2。把微软的 WebView2 Fixed Version
运行时放到 <项目根>/runtime/webview2/ 下即可；找不到时回退系统内核。
"""
from __future__ import annotations

import os
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
ROOT_DIR = APP_DIR.parent
BUNDLED_DIR = ROOT_DIR / "runtime" / "webview2"


def _candidate_dirs() -> list[Path]:
    dirs: list[Path] = []
    override = os.environ.get("LOCALOCR_WEBVIEW2_DIR")
    if override:
        dirs.append(Path(override))
    dirs.append(BUNDLED_DIR)
    return dirs


def bundled_runtime() -> Path | None:
    """返回含 msedgewebview2.exe 的固定版目录；没有则 None。"""
    for base in _candidate_dirs():
        if not base or not base.is_dir():
            continue
        exe = base / "msedgewebview2.exe"
        if exe.is_file():
            return base
        # 有些发行包会多套一层版本目录
        for found in sorted(base.glob("*/msedgewebview2.exe")):
            return found.parent
    return None


def user_data_dir() -> Path:
    """WebView2 的用户数据目录（放用户本地下，不写程序目录）。"""
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("XDG_DATA_HOME") or str(Path.home())
    return Path(base) / "LocalOCR" / "WebView2"


def configure(prefer: str = "auto", webview=None) -> str:
    """配置内核，返回实际使用的来源：bundled / system / edge / browser。

    prefer="system" 时跳过随包运行时；prefer="bundled" 时找不到会抛错。
    """
    if prefer == "system":
        return "system"
    runtime = bundled_runtime()
    if runtime is None:
        if prefer == "bundled":
            raise RuntimeError(
                "找不到随包 WebView2 运行时：请把固定版解压到 runtime/webview2/，"
                "或设置 LOCALOCR_WEBVIEW2_DIR。"
            )
        return "system"

    # WebView2 Loader 官方识别的环境变量；pywebview 也读 settings。
    os.environ["WEBVIEW2_BROWSER_EXECUTABLE_FOLDER"] = str(runtime)
    if webview is not None:
        try:
            webview.settings["WEBVIEW2_BROWSER_EXECUTABLE_FOLDER"] = str(runtime)
            webview.settings["WEBVIEW2_USER_DATA_FOLDER"] = str(user_data_dir())
        except Exception:
            # 不同 pywebview 版本的 settings 键名可能不同，环境变量已能兜底
            pass
    return "bundled"


def doctor() -> str:
    """返回人类可读的内核解析结果，供 --doctor 排查。"""
    runtime = bundled_runtime()
    lines = [f"bundled runtime: {runtime if runtime else '未找到'}", f"expected dir  : {BUNDLED_DIR}"]
    system_edge = ROOT_DIR / "runtime" / "edge"
    if system_edge.is_dir():
        lines.append(f"local edge    : {system_edge}")
    lines.append(f"user data dir : {user_data_dir()}")
    return "\n".join(lines)
