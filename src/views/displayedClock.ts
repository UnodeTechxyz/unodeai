import type { ClockFacts } from './systemClock';

interface ClockRect { bottom: number; right: number; top: number; left: number }
interface ClockElement {
  checkVisibility?(options: { visibilityProperty: boolean }): boolean;
  getClientRects(): ArrayLike<ClockRect>;
  getBoundingClientRect(): ClockRect;
  parentElement: ClockElement | null;
}
declare const document: {
  hidden: boolean;
  body: object;
  querySelectorAll(selector: string): ArrayLike<ClockElement>;
  addEventListener(type: string, listener: () => void, capture?: boolean): void;
  removeEventListener(type: string, listener: () => void, capture?: boolean): void;
};
declare const window: {
  innerWidth: number;
  innerHeight: number;
  getComputedStyle(node: ClockElement): { overflowX: string; overflowY: string };
  addEventListener(type: 'focus' | 'resize', listener: () => void): void;
  removeEventListener(type: 'resize', listener: () => void): void;
};
declare const navigator: { userAgent: string };
declare const MutationObserver: new (callback: () => void) => {
  observe(target: object, options: { childList: boolean; subtree: boolean; attributes: boolean; attributeFilter: string[] }): void;
  disconnect(): void;
};

/** Serialized into the webview. Only explicitly marked local dates/times can request a clock read. */
export function observeDisplayedClock(report: (facts: ClockFacts) => void): void {
  let lastReport: number | undefined;
  const observer = typeof MutationObserver === 'function' ? new MutationObserver(firstReport) : undefined;

  function isOnScreen(node: ClockElement): boolean {
    if (typeof node.checkVisibility === 'function' && !node.checkVisibility({ visibilityProperty: true })) return false;
    let left = 0, top = 0, right = window.innerWidth, bottom = window.innerHeight;
    // The transcript and Inspector have their own scrollers inside the editor viewport.
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const { overflowX, overflowY } = window.getComputedStyle(parent);
      if (overflowX === 'visible' && overflowY === 'visible') continue;
      const bounds = parent.getBoundingClientRect();
      if (overflowX !== 'visible') { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right); }
      if (overflowY !== 'visible') { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom); }
    }
    return Array.from(node.getClientRects()).some(rect => Math.max(left, rect.left) < Math.min(right, rect.right)
      && Math.max(top, rect.top) < Math.min(bottom, rect.bottom));
  }

  function reportClock(): void {
    const now = Date.now();
    if (document.hidden || (lastReport !== undefined && now - lastReport < 60_000)) return;
    const showingTime = Array.from(document.querySelectorAll('[data-local-clock]')).some(isOnScreen);
    if (!showingTime) return;
    const options = Intl.DateTimeFormat().resolvedOptions();
    const engine = (navigator.userAgent.match(new RegExp('(Chrome|Electron)/[0-9.]+', 'g')) || []).join(', ');
    lastReport = now;
    observer?.disconnect();
    document.removeEventListener('scroll', firstReport, true);
    document.removeEventListener('toggle', firstReport, true);
    document.removeEventListener('visibilitychange', firstReport);
    window.removeEventListener('resize', firstReport);
    report({ zone: options.timeZone || undefined, locale: options.locale || undefined,
      offsetMinutes: new Date().getTimezoneOffset(), runtime: engine || undefined });
  }

  function firstReport(): void {
    if (lastReport === undefined) reportClock();
  }

  observer?.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'open'] });
  document.addEventListener('scroll', firstReport, true);
  document.addEventListener('toggle', firstReport, true);
  document.addEventListener('visibilitychange', firstReport);
  window.addEventListener('focus', reportClock);
  window.addEventListener('resize', firstReport);
  setInterval(reportClock, 600_000);
  firstReport();
}
