"""独立的小图窗（置顶）。

主窗口点「浮动」时由 launcher 用 pythonw 拉起：
    pythonw image_window.py --url http://127.0.0.1:8801/window/image?id=xxx --title 第3页.png

窗口本身是 pywebview + 系统 WebView2，`on_top=True` 让它压在其他窗口上面，
再点一次主窗口的按钮会开新窗，关掉窗口即退出进程。
"""
from __future__ import annotations

import argparse
import sys
import traceback
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

import kernel  # noqa: E402

WIDTH, HEIGHT = 620, 520


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="LocalOCR 原图置顶小窗")
    parser.add_argument("--url", required=True, help="要打开的页面地址")
    parser.add_argument("--title", default="原图", help="窗口标题")
    parser.add_argument("--width", type=int, default=WIDTH)
    parser.add_argument("--height", type=int, default=HEIGHT)
    parser.add_argument("--no-top", action="store_true", help="不置顶（调试用）")
    parser.add_argument("--probe", default="", help="隐藏窗口并执行一段 JS，打印结果后退出")
    parser.add_argument("--probe-file", default="", help="同上，但 JS 从文件读取（避免命令行转义踩坑）")
    return parser


def force_topmost(title: str) -> bool:
    """不依赖 pywebview 的 TopMost，直接把窗口钉在最上层。

    EdgeChromium 后端里 `on_top` 有时在窗体句柄创建前设置、被后续样式覆盖，
    这里用 Win32 再钉一次，保证"置顶"这个承诺是真的。
    """
    try:
        import ctypes
        import time

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        HWND_TOPMOST = ctypes.c_void_p(-1)
        SWP_NOSIZE, SWP_NOMOVE, SWP_NOACTIVATE = 0x0001, 0x0002, 0x0010
        for _ in range(20):
            hwnd = user32.FindWindowW(None, title)
            if hwnd:
                user32.SetWindowPos(
                    ctypes.c_void_p(hwnd),
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                )
                return True
            time.sleep(0.15)
    except Exception:
        return False
    return False


def run(args: argparse.Namespace) -> int:
    import webview

    kernel.configure("auto", webview)

    probe = (args.probe or "").strip()
    if args.probe_file:
        probe = Path(args.probe_file).read_text(encoding="utf-8").strip()
    window = webview.create_window(
        args.title,
        args.url,
        width=args.width,
        height=args.height,
        min_size=(280, 220),
        on_top=not args.no_top,
        hidden=bool(probe),
        text_select=True,
        background_color="#fbfbfc",
    )

    if probe:
        result: list = []

        def evaluate() -> None:
            try:
                import time

                time.sleep(1.0)  # 等页面里的图片和脚本跑完
                result.append(window.evaluate_js(probe))
            except Exception as exc:  # pragma: no cover - 仅调试路径
                result.append(f"probe error: {exc}")
            finally:
                try:
                    window.destroy()
                except Exception:
                    pass

        window.events.loaded += evaluate
        webview.start(debug=False)
        print(result[0] if result else "probe produced no result")
        return 0

    if not args.no_top:
        def pin() -> None:
            force_topmost(args.title)

        try:
            window.events.shown += pin
        except Exception:
            pass

    webview.start(debug=False)
    return 0


def main() -> int:
    args = build_parser().parse_args()
    try:
        return run(args)
    except Exception:
        message = traceback.format_exc()
        try:
            import ctypes

            ctypes.windll.user32.MessageBoxW(0, message[-1200:], "LocalOCR 原图小窗启动失败", 0x10)
        except Exception:
            print(message, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
