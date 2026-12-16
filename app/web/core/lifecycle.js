// 可注销的监听表：所有对 DOM / window / document 的订阅都走这里，
// 卸载时一次性摘干净，插件热插拔才不会留下野监听。
export function createLifecycle() {
  const cleanups = [];
  let disposed = false;

  return {
    get size() {
      return cleanups.length;
    },
    /** 订阅事件，返回解绑函数 */
    on(target, type, handler, options) {
      if (!target) return () => {};
      target.addEventListener(type, handler, options);
      const off = () => target.removeEventListener(type, handler, options);
      cleanups.push(off);
      return off;
    },
    /** 登记任意清理动作（定时器、ResizeObserver、全局键盘钩子等） */
    cleanup(fn) {
      if (typeof fn === "function") cleanups.push(fn);
      return fn;
    },
    /** 摘掉全部订阅；之后仍可继续 on（re-mount 用） */
    dispose() {
      disposed = true;
      while (cleanups.length) {
        const fn = cleanups.pop();
        try {
          fn();
        } catch (error) {
          console.error("[lifecycle] 清理失败", error);
        }
      }
    },
    get disposed() {
      return disposed && cleanups.length === 0;
    },
  };
}

// 作为特性混入 App：this.on(...) / this.cleanup(...)
export class LifecycleFeature {
  on(target, type, handler, options) {
    return this.lifecycle.on(target, type, handler, options);
  }

  cleanup(fn) {
    return this.lifecycle.cleanup(fn);
  }

  /** 卸载所有特性：先摘监听，再给每个特性一次 unmount 机会 */
  unmountFeatures() {
    if (this.registry && typeof this.registry.unmountAll === "function") {
      this.registry.unmountAll(this);
    }
    this.lifecycle.dispose();
  }
}
