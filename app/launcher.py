"""LocalOCR 启动器：本地 HTTP 服务 + pywebview 窗口（不可用时回退 Edge --app）。

用法：
    python launcher.py            正常启动
    python launcher.py --debug    打开开发者工具
    python launcher.py --legacy   启动旧版 ttk 界面
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

from server import AppState, load_settings, save_settings, start_server  # noqa: E402
import kernel  # noqa: E402

IMAGE_TYPES = (
    "图片 (*.png;*.jpg;*.jpeg;*.bmp;*.webp;*.tif;*.tiff;*.gif)",
    "所有文件 (*.*)",
)
TEXT_TYPES = (
    "文本 (*.txt;*.md;*.markdown)",
    "所有文件 (*.*)",
)
ANY_TYPES = (
    "资料 (*.md;*.txt;*.xmind;*.png;*.jpg;*.jpeg;*.pdf)",
    "所有文件 (*.*)",
)

EDGE_CANDIDATES = [
    # Edge 的常见安装位置：系统级两处 + 用户级一处（便携/绿色版可再加）
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    str(Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft/Edge/Application/msedge.exe"),
]

# pywebview 的 js_api 对象会被整体序列化给 JS，实例上不能挂 Window 之类的
# 原生对象（会触发 pywebview 无限递归遍历 .NET 属性，导致窗口卡死/未响应）。
# 因此 Window 引用只放在模块级，Bridge 实例保持"只有方法、没有属性"。
WINDOW = None

# 原图置顶小窗是独立进程：主窗口关掉时一起收掉，避免开几个后留下孤儿进程
CHILDREN: list = []


def kill_children() -> None:
    for process in list(CHILDREN):
        try:
            if process.poll() is None:
                process.terminate()
        except Exception:
            pass
    CHILDREN.clear()


def find_edge() -> str | None:
    for path in EDGE_CANDIDATES:
        if os.path.isfile(path):
            return path
    return None


class Bridge:
    """暴露给前端的原生能力（文件/文件夹选择）。

    注意：这个类的实例会被 pywebview 递归序列化，只能有方法，不能有属性。
    """

    def _dialog(self, kind: str, multiple: bool = False, types=None) -> list[str]:
        if WINDOW is None:
            return []
        kwargs = {"allow_multiple": multiple}
        if types is not None:
            kwargs["file_types"] = types
        try:
            result = WINDOW.create_file_dialog(kind, **kwargs)
        except Exception:
            return []
        if not result:
            return []
        if isinstance(result, str):
            return [result]
        return [str(item) for item in result]

    def pick_files(self) -> list[str]:
        import webview

        kind = getattr(webview, "OPEN_DIALOG", None)
        if kind is None:
            kind = webview.FileDialog.OPEN
        return self._dialog(kind, True, IMAGE_TYPES)

    def pick_image(self) -> list[str]:
        """选单张图片（给"重新指定图片"用）。"""
        import webview

        kind = getattr(webview, "OPEN_DIALOG", None)
        if kind is None:
            kind = webview.FileDialog.OPEN
        return self._dialog(kind, False, IMAGE_TYPES)

    def pick_text(self) -> list[str]:
        """选一个 .txt/.md（导入章节、按大纲建章用）。"""
        import webview

        kind = getattr(webview, "OPEN_DIALOG", None)
        if kind is None:
            kind = webview.FileDialog.OPEN
        return self._dialog(kind, False, TEXT_TYPES)

    def pick_any(self) -> list[str]:
        """资料库：任意类型，可多选。"""
        import webview

        kind = getattr(webview, "OPEN_DIALOG", None)
        if kind is None:
            kind = webview.FileDialog.OPEN
        return self._dialog(kind, True, ANY_TYPES)

    def save_json(self, name: str, content: str) -> str:
        """把文本存成文件（设置导出用），返回保存路径，取消返回空串。"""
        import webview

        kind = getattr(webview, "SAVE_DIALOG", None)
        if kind is None:
            kind = webview.FileDialog.SAVE
        if WINDOW is None:
            return ""
        try:
            target = WINDOW.create_file_dialog(kind, save_filename=name)
        except Exception:
            return ""
        if not target:
            return ""
        path = Path(target if isinstance(target, str) else target[0])
        try:
            path.write_text(content, encoding="utf-8")
            return str(path)
        except OSError:
            return ""

    def pick_folder(self) -> list[str]:
        import webview

        kind = getattr(webview, "FOLDER_DIALOG", None)
        if kind is None:
            kind = webview.FileDialog.FOLDER
        return self._dialog(kind, False)

    def pick_save_dir(self) -> list[str]:
        return self.pick_folder()

    def get_settings(self) -> dict:
        return load_settings()

    def open_path(self, path: str) -> bool:
        """在资源管理器里打开导出目录（R7：先取 dirname，传文件也能用）。"""
        if not path:
            return False
        target = Path(str(path))
        folder = target if target.is_dir() else target.parent
        if not folder.exists():
            return False
        try:
            os.startfile(str(folder))  # type: ignore[attr-defined]
            return True
        except OSError:
            return False

    def open_image_window(self, url: str, title: str = "") -> bool:
        """在独立的置顶小窗里打开原图（每调用一次开一个新窗）。"""
        if not url:
            return False
        python = Path(sys.executable)
        pythonw = python.with_name("pythonw.exe")
        exe = pythonw if pythonw.exists() else python
        script = APP_DIR / "image_window.py"
        try:
            process = subprocess.Popen(
                [str(exe), str(script), "--url", str(url), "--title", str(title or "原图")],
                cwd=str(APP_DIR),
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            CHILDREN.append(process)
            return True
        except OSError:
            return False


def run_legacy() -> None:
    python = Path(sys.executable)
    pythonw = python.with_name("pythonw.exe")
    exe = pythonw if pythonw.exists() else python
    subprocess.Popen([str(exe), str(APP_DIR / "ocr_gui.py")])


def run_edge(url: str) -> bool:
    edge = find_edge()
    if not edge:
        return False
    subprocess.Popen(
        [edge, f"--app={url}", "--window-size=1380,880"],
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    return True


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--debug", action="store_true")
    parser.add_argument("--legacy", action="store_true")
    parser.add_argument("--no-window", action="store_true")
    parser.add_argument("--edge", action="store_true", help="强制用 Edge 应用窗口")
    parser.add_argument(
        "--kernel",
        choices=["auto", "bundled", "system"],
        default="auto",
        help="浏览器内核：auto=优先随包固定版，bundled=必须用随包，system=用系统",
    )
    parser.add_argument("--doctor", action="store_true", help="打印内核解析结果后退出")
    args = parser.parse_args()

    if args.doctor:
        print(kernel.doctor(), flush=True)
        return

    if args.kernel == "bundled" and kernel.bundled_runtime() is None:
        print("找不到随包 WebView2 运行时：请解压到 runtime/webview2/ 或设置 LOCALOCR_WEBVIEW2_DIR", flush=True)
        return

    if args.legacy:
        run_legacy()
        return

    settings = load_settings()
    state = AppState()
    httpd, port = start_server(args.port or None, state)
    url = f"http://127.0.0.1:{port}/"
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    print(f"LocalOCR server on {url}", flush=True)

    if args.no_window:
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            pass
        finally:
            httpd.shutdown()
        return

    window_size = settings.get("window") or {}
    width = int(window_size.get("width") or 1360)
    height = int(window_size.get("height") or 880)

    if not args.edge:
        try:
            import webview

            kernel.configure(args.kernel, webview)
            global WINDOW
            bridge = Bridge()
            window = webview.create_window(
                "LocalOCR 文本工作台",
                url,
                width=width,
                height=height,
                min_size=(960, 620),
                js_api=bridge,
                text_select=True,
            )
            WINDOW = window

            def remember_window_size() -> None:
                try:
                    data = dict(state.settings)
                    data["window"] = {
                        "width": int(window.width),
                        "height": int(window.height),
                    }
                    save_settings(data)
                except Exception:
                    pass

            try:
                window.events.closed += remember_window_size
            except Exception:
                pass

            # 关窗前的安全网：识别结果只存在内存里、又没建项目时，先问一句（评审 P0-1）
            def guard_unsaved() -> bool:
                try:
                    pages = len(state.order)
                    if not pages or state.project:
                        return True
                    done = sum(1 for path in state.order if state.status.get(path) == "done")
                    if not done and not state.edited:
                        return True
                    import ctypes

                    text = (
                        f"还有 {done or pages} 页识别结果没有存进项目。\n"
                        "关闭这个窗口后，这些内容会丢失。\n\n"
                        "是：先存成项目再关闭\n"
                        "否：直接关闭（内容会丢）\n"
                        "取消：不关闭，回去建项目"
                    )
                    # MB_YESNOCANCEL(0x03) | MB_ICONWARNING(0x30)
                    choice = ctypes.windll.user32.MessageBoxW(0, text, "LocalOCR", 0x33)
                    if choice == 6:  # 是
                        name = time.strftime("自动保存-%Y%m%d-%H%M%S")
                        state.adopt_project(name)
                        return True
                    if choice == 7:  # 否
                        return True
                    return False  # 取消
                except Exception:
                    return True

            try:
                window.events.closing += guard_unsaved
            except Exception:
                pass

            webview.start(debug=args.debug)
            kill_children()
            httpd.shutdown()
            return
        except Exception as exc:  # pywebview 不可用 → 回退
            print(f"pywebview 启动失败：{exc}", flush=True)

    if run_edge(url):
        print("已用 Edge 应用窗口打开", flush=True)
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            pass
        finally:
            httpd.shutdown()
        return

    webbrowser.open(url)
    print(f"已用默认浏览器打开 {url}（按 Ctrl+C 退出）", flush=True)
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.shutdown()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        import traceback

        message = traceback.format_exc()
        try:
            import ctypes

            ctypes.windll.user32.MessageBoxW(0, message[-1800:], "LocalOCR 启动失败", 0x10)
        except Exception:
            pass
        raise
