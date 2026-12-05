"""路由注册表。

`routes` 包只做一件事：收集 `@route(method, path)` 注册的处理函数，
并给 `server.py` 提供 `dispatch(handler, method, path)`。

`server.py` 在文件末尾 `from routes import dispatch` 之后才导入各域模块
（`routes.projects` 等），而各模块顶部又 `from routes import route`，
这个顺序不会形成循环导入。
"""

from __future__ import annotations

from typing import Callable

ROUTES: dict[tuple[str, str], Callable] = {}


def route(method: str, path: str):
    """把一个处理函数挂到 (method, path) 上。"""

    def decorator(fn: Callable):
        ROUTES[(method.upper(), path)] = fn
        return fn

    return decorator


def dispatch(handler, method: str, path: str) -> bool:
    """有对应路由就调用并返回 True；没有返回 False，交给调用方回 404。"""
    fn = ROUTES.get((method.upper(), path))
    if fn is None:
        return False
    fn(handler)
    return True


__all__ = ["ROUTES", "route", "dispatch"]
