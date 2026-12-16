/** 轻量事件总线：监听器抛错只记日志，不影响业务链路。 */
export class Emitter {
  constructor(logger) {
    this.listeners = new Map();
    this.logger = logger;
  }
  on(name, fn) {
    if (typeof fn !== 'function') throw new TypeError('listener must be a function');
    const list = this.listeners.get(name) ?? new Set();
    list.add(fn);
    this.listeners.set(name, list);
    return () => { list.delete(fn); if (list.size === 0) this.listeners.delete(name); };
  }
  emit(name, payload) {
    const list = this.listeners.get(name);
    if (!list) return;
    for (const fn of [...list]) {
      try {
        const result = fn(payload);
        if (result && typeof result.catch === 'function') result.catch((error) => this.logger?.warn?.(`ranscope event ${name} failed: ${error?.message ?? error}`));
      } catch (error) {
        this.logger?.warn?.(`ranscope event ${name} failed: ${error?.message ?? error}`);
      }
    }
  }
  off(name, fn) { this.listeners.get(name)?.delete(fn); }
  clear() { this.listeners.clear(); }
}
