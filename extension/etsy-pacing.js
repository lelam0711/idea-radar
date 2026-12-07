const KEY = "ideaRadarEtsyPacingV1";
export const DEFAULT_ETSY_PACING = Object.freeze({ enabled: true, minIntervalSeconds: 5, pagesBeforeBreak: 15, breakMinutes: 3 });

export function normalizeEtsyPacing(value = {}) {
  const bounded = (number, fallback, min, max) => Number.isInteger(Number(number)) && Number(number) >= min && Number(number) <= max ? Number(number) : fallback;
  return {
    enabled: value.enabled !== false,
    minIntervalSeconds: bounded(value.minIntervalSeconds, DEFAULT_ETSY_PACING.minIntervalSeconds, 4, 120),
    pagesBeforeBreak: bounded(value.pagesBeforeBreak, DEFAULT_ETSY_PACING.pagesBeforeBreak, 3, 100),
    breakMinutes: bounded(value.breakMinutes, DEFAULT_ETSY_PACING.breakMinutes, 1, 120),
  };
}

// Every navigation goes through this limiter. Its budget belongs to the
// Chrome profile, not an individual keyword or job; restarting cannot erase
// an already-started cooldown. No Etsy requests occur during a break.
export class EtsyNavigationPacer {
  constructor({ storage, settings, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), onCheck = async () => {}, onWait = async () => {}, onResume = async () => {} }) {
    this.storage = storage;
    this.settings = normalizeEtsyPacing(settings);
    this.now = now;
    this.sleep = sleep;
    this.onCheck = onCheck;
    this.onWait = onWait;
    this.onResume = onResume;
  }

  async beforeNavigation() {
    await this.onCheck();
    const stored = (await this.storage.get(KEY))[KEY] ?? {};
    const state = {
      pages: Math.max(0, Math.trunc(Number(stored.pages) || 0)),
      lastNavigationAt: Math.max(0, Number(stored.lastNavigationAt) || 0),
      cooldownUntil: Math.max(0, Number(stored.cooldownUntil) || 0),
    };
    const settings = this.settings;
    const breakMs = settings.breakMinutes * 60_000;
    if (settings.enabled && !state.cooldownUntil && state.lastNavigationAt && this.now() - state.lastNavigationAt >= breakMs) state.pages = 0;
    if (!settings.enabled) state.cooldownUntil = 0;
    if (settings.enabled && state.pages >= settings.pagesBeforeBreak && !state.cooldownUntil) {
      state.cooldownUntil = state.lastNavigationAt + breakMs;
      await this.#save(state);
    }
    if (state.cooldownUntil) {
      await this.#wait(state.cooldownUntil, "BATCH_BREAK", state.pages);
      state.pages = 0;
      state.cooldownUntil = 0;
      await this.#save(state);
    }
    const interval = settings.enabled ? settings.minIntervalSeconds * 1_000 : 3_500;
    await this.#wait(state.lastNavigationAt + interval, "PAGE_INTERVAL", state.pages);
    await this.onCheck();
    state.pages += 1;
    state.lastNavigationAt = this.now();
    await this.#save(state);
    return { pagesSinceBreak: state.pages, lastNavigationAt: state.lastNavigationAt };
  }

  async #wait(until, reason, pages) {
    let waited = false;
    while (this.now() < until) {
      await this.onCheck();
      await this.onWait({ reason, pagesSinceBreak: pages, resumeAt: new Date(until).toISOString(), remainingSeconds: Math.ceil((until - this.now()) / 1_000) });
      waited = true;
      await this.sleep(Math.min(10_000, Math.max(1, until - this.now())));
    }
    if (waited) await this.onResume();
  }

  #save(state) { return this.storage.set({ [KEY]: state }); }
}
