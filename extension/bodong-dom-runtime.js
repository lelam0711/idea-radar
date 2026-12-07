(() => {
  // DOM mutations and extension messages keep working when a tab is hidden.
  // Page setTimeout / requestAnimationFrame are not an automation clock.
  function createRuntime(env = globalThis) {
    function waitFor(check, timeout = 10000, label = "thành phần giao diện Bodong") {
      return new Promise((resolve, reject) => {
        let observer;
        let deadline;
        let fallback;
        let settled = false;
        const started = (env.now || Date.now)();
        const cleanup = () => {
          observer?.disconnect();
          if (deadline !== undefined) env.clearTimeout(deadline);
          if (fallback !== undefined) env.clearInterval(fallback);
        };
        const fail = (error) => { if (!settled) { settled = true; cleanup(); reject(error); } };
        const inspect = () => {
          if (settled) return;
          try {
            if ((env.now || Date.now)() - started > timeout) return fail(new Error(`Hết thời gian chờ: ${label}`));
            const value = check();
            if (value) { settled = true; cleanup(); resolve(value); }
          } catch (error) { fail(error); }
        };
        inspect();
        if (settled) return;
        if (env.MutationObserver && env.document) {
          observer = new env.MutationObserver(inspect);
          observer.observe(env.document.documentElement || env.document, { childList: true, subtree: true, attributes: true, characterData: true });
        }
        // Fallback for non-DOM conditions. It is not needed for normal form
        // readiness or slider state changes and can safely be browser-throttled.
        fallback = env.setInterval(inspect, 250);
        deadline = env.setTimeout(() => fail(new Error(`Hết thời gian chờ: ${label}`)), timeout);
        inspect(); // Close the gap between the first read and attaching observer.
      });
    }

    async function setSteppedValue(read, press, target, { timeout = 5000, maxSteps = 220 } = {}) {
      const end = (env.now || Date.now)() + timeout;
      for (let count = 0; count < maxSteps; count++) {
        const before = read();
        if (before === target) return;
        if (!Number.isFinite(before)) throw new Error("Không đọc được giá trị Giống Mẫu Gốc");
        const remaining = end - (env.now || Date.now)();
        if (remaining <= 0) throw new Error(`Hết thời gian chỉnh slider ${target}%`);
        press(target > before ? "ArrowRight" : "ArrowLeft");
        // Wait for the actual React/Radix commit, not a 12ms page timer which
        // can become a second/minute for every individual arrow in a hidden tab.
        await waitFor(() => read() !== before, Math.min(3000, remaining), `cập nhật slider ${target}%`);
      }
      throw new Error(`Không thể đặt slider chính xác ${target}%`);
    }
    return { waitFor, setSteppedValue };
  }
  globalThis.__ideaRadarBodongDomRuntime = { createRuntime, ...createRuntime() };
})();
