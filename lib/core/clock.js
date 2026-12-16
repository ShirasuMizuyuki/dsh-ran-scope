/** 可注入时钟，默认跟随系统时间。 */
export function createClock(clock) {
  if (clock && typeof clock.now === 'function') return clock;
  return {
    now: () => Date.now(),
    setTimer: (fn, ms, unref = true) => {
      const timer = setTimeout(fn, ms);
      if (unref && typeof timer.unref === 'function') timer.unref();
      return timer;
    },
    clearTimer: (timer) => clearTimeout(timer),
  };
}
