export type ScrollAxis = "x" | "y";
export type ScrollbarMode = "always" | "scrolling";

export type ScrollAreaRegistration = {
  readonly axis: ScrollAxis;
  readonly target: HTMLElement | "document";
  readonly barEl: HTMLElement;
  readonly thumbEl: HTMLElement;
};

const TRACK_INSET = 3;
const MIN_THUMB = 32;
const MAX_THUMB_RATIO = 0.4;
const LENGTH_EASE_RATE = 14;
const HIDE_DELAY_MS = 800;
const PAGE_RATIO = 0.9;
const PAGE_DURATION_MS = 260;

type PageAnimation = {
  readonly from: number;
  readonly to: number;
  readonly start: number;
  readonly duration: number;
};

type ManagedEntry = {
  readonly axis: ScrollAxis;
  readonly target: HTMLElement | "document";
  readonly barEl: HTMLElement;
  readonly thumbEl: HTMLElement;
  dirty: boolean;
  overflows: boolean;
  currentLen: number;
  targetLen: number;
  initialized: boolean;
  lastPos: number;
  hovered: boolean;
  dragging: boolean;
  dragPointerId: number | null;
  dragStartPointer: number;
  dragStartScroll: number;
  hideTimer: number | null;
  pageAnim: PageAnimation | null;
};

const entries = new Set<ManagedEntry>();
let mode: ScrollbarMode = "always";
let modeMeasured = false;
let rafId: number | null = null;
let lastFrameTime = 0;
let resizeObserver: ResizeObserver | null = null;
let globalListenersAttached = false;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function measureScrollbarMode(): ScrollbarMode {
  if (typeof document === "undefined" || document.body === null) {
    return "always";
  }
  const probe = document.createElement("div");
  probe.style.position = "fixed";
  probe.style.top = "-9999px";
  probe.style.left = "-9999px";
  probe.style.width = "100px";
  probe.style.height = "100px";
  probe.style.overflow = "scroll";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  document.body.appendChild(probe);
  const classicWidth = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  return classicWidth > 0 ? "always" : "scrolling";
}

function applyModeToEntry(entry: ManagedEntry) {
  entry.barEl.dataset.mode = mode;
  if (mode === "always") {
    clearHideTimer(entry);
    entry.barEl.dataset.shown = entry.overflows ? "true" : "false";
  } else if (!entry.hovered && !entry.dragging) {
    entry.barEl.dataset.shown = "false";
  }
}

function refreshMode() {
  const next = measureScrollbarMode();
  const changed = !modeMeasured || next !== mode;
  mode = next;
  modeMeasured = true;
  if (!changed) {
    return;
  }
  for (const entry of entries) {
    applyModeToEntry(entry);
    entry.dirty = true;
  }
  scheduleLoop();
}

function handleWindowResize() {
  refreshMode();
  for (const entry of entries) {
    entry.dirty = true;
  }
  scheduleLoop();
}

function handleWindowFocus() {
  refreshMode();
}

function ensureGlobalListeners() {
  if (globalListenersAttached || typeof window === "undefined") {
    return;
  }
  globalListenersAttached = true;
  refreshMode();
  window.addEventListener("resize", handleWindowResize, { passive: true });
  window.addEventListener("focus", handleWindowFocus, { passive: true });
}

function maybeTeardownGlobalListeners() {
  if (entries.size > 0 || !globalListenersAttached || typeof window === "undefined") {
    return;
  }
  globalListenersAttached = false;
  window.removeEventListener("resize", handleWindowResize);
  window.removeEventListener("focus", handleWindowFocus);
  if (resizeObserver !== null) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function getResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") {
    return null;
  }
  if (resizeObserver === null) {
    resizeObserver = new ResizeObserver(() => {
      for (const entry of entries) {
        entry.dirty = true;
      }
      scheduleLoop();
    });
  }
  return resizeObserver;
}

function readMetrics(entry: ManagedEntry) {
  if (entry.target === "document") {
    const doc = document.documentElement;
    if (entry.axis === "y") {
      return {
        scrollPos: window.scrollY || doc.scrollTop,
        scrollSize: doc.scrollHeight,
        viewSize: window.innerHeight || doc.clientHeight,
        barSize: entry.barEl.clientHeight || window.innerHeight,
      };
    }
    return {
      scrollPos: window.scrollX || doc.scrollLeft,
      scrollSize: doc.scrollWidth,
      viewSize: window.innerWidth || doc.clientWidth,
      barSize: entry.barEl.clientWidth || window.innerWidth,
    };
  }
  const el = entry.target;
  if (entry.axis === "y") {
    return {
      scrollPos: el.scrollTop,
      scrollSize: el.scrollHeight,
      viewSize: el.clientHeight,
      barSize: entry.barEl.clientHeight || el.clientHeight,
    };
  }
  return {
    scrollPos: el.scrollLeft,
    scrollSize: el.scrollWidth,
    viewSize: el.clientWidth,
    barSize: entry.barEl.clientWidth || el.clientWidth,
  };
}

function writeScrollPos(entry: ManagedEntry, pos: number) {
  if (entry.target === "document") {
    if (entry.axis === "y") {
      window.scrollTo({ top: pos, behavior: "instant" });
    } else {
      window.scrollTo({ left: pos, behavior: "instant" });
    }
    return;
  }
  if (entry.axis === "y") {
    entry.target.scrollTop = pos;
  } else {
    entry.target.scrollLeft = pos;
  }
}

function clearHideTimer(entry: ManagedEntry) {
  if (entry.hideTimer !== null) {
    window.clearTimeout(entry.hideTimer);
    entry.hideTimer = null;
  }
}

function showBriefly(entry: ManagedEntry) {
  if (!entry.overflows) {
    return;
  }
  entry.barEl.dataset.shown = "true";
  if (mode === "always") {
    return;
  }
  clearHideTimer(entry);
  if (entry.hovered || entry.dragging) {
    return;
  }
  entry.hideTimer = window.setTimeout(() => {
    entry.hideTimer = null;
    if (mode === "scrolling" && !entry.hovered && !entry.dragging) {
      entry.barEl.dataset.shown = "false";
    }
  }, HIDE_DELAY_MS);
}

function easeOutCubic(t: number): number {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

function tick(now: number) {
  rafId = null;
  const dt = lastFrameTime === 0 ? 0.016 : Math.min(0.1, (now - lastFrameTime) / 1000);
  lastFrameTime = now;
  const reduced = prefersReducedMotion();
  let keepRunning = false;

  for (const entry of entries) {
    if (entry.pageAnim !== null) {
      const anim = entry.pageAnim;
      const elapsed = now - anim.start;
      const progress = anim.duration <= 0 ? 1 : Math.min(1, elapsed / anim.duration);
      const eased = easeOutCubic(progress);
      writeScrollPos(entry, anim.from + (anim.to - anim.from) * eased);
      entry.dirty = true;
      if (progress >= 1) {
        entry.pageAnim = null;
      } else {
        keepRunning = true;
      }
    }

    const metrics = readMetrics(entry);
    const maxScroll = Math.max(0, metrics.scrollSize - metrics.viewSize);
    const overflows = maxScroll > 1 && metrics.barSize > TRACK_INSET * 2;
    const posChanged = Math.abs(metrics.scrollPos - entry.lastPos) > 0.5;

    if (!entry.dirty && !posChanged && overflows === entry.overflows) {
      continue;
    }
    entry.dirty = false;

    if (overflows !== entry.overflows) {
      entry.overflows = overflows;
      entry.barEl.dataset.overflow = overflows ? "true" : "false";
      if (!overflows) {
        clearHideTimer(entry);
        entry.barEl.dataset.shown = "false";
        entry.initialized = false;
        continue;
      }
      if (mode === "always") {
        entry.barEl.dataset.shown = "true";
      }
    }

    if (!overflows) {
      continue;
    }

    if (!entry.initialized) {
      entry.lastPos = metrics.scrollPos;
    } else if (posChanged) {
      entry.lastPos = metrics.scrollPos;
      showBriefly(entry);
    }

    const trackLen = Math.max(0, metrics.barSize - TRACK_INSET * 2);
    const rawLen = (metrics.viewSize / Math.max(1, metrics.scrollSize)) * trackLen;
    const cappedLen = Math.min(trackLen * MAX_THUMB_RATIO, rawLen);
    const targetLen = Math.min(trackLen, Math.max(MIN_THUMB, cappedLen));
    entry.targetLen = targetLen;

    if (!entry.initialized || reduced) {
      entry.currentLen = targetLen;
      entry.initialized = true;
    } else if (Math.abs(targetLen - entry.currentLen) > 0.25) {
      entry.currentLen += (targetLen - entry.currentLen) * (1 - Math.exp(-LENGTH_EASE_RATE * dt));
      entry.dirty = true;
      keepRunning = true;
    } else {
      entry.currentLen = targetLen;
    }

    const maxTravel = Math.max(0, trackLen - entry.currentLen);
    const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, metrics.scrollPos / maxScroll)) : 0;
    const offset = TRACK_INSET + ratio * maxTravel;

    if (entry.axis === "y") {
      entry.thumbEl.style.height = `${entry.currentLen}px`;
      entry.thumbEl.style.transform = `translate3d(0, ${offset}px, 0)`;
    } else {
      entry.thumbEl.style.width = `${entry.currentLen}px`;
      entry.thumbEl.style.transform = `translate3d(${offset}px, 0, 0)`;
    }
  }

  if (keepRunning) {
    rafId = requestAnimationFrame(tick);
  } else {
    lastFrameTime = 0;
  }
}

function scheduleLoop() {
  if (rafId !== null || typeof requestAnimationFrame === "undefined") {
    return;
  }
  rafId = requestAnimationFrame(tick);
}

export function registerScrollArea(reg: ScrollAreaRegistration): () => void {
  ensureGlobalListeners();

  const entry: ManagedEntry = {
    axis: reg.axis,
    target: reg.target,
    barEl: reg.barEl,
    thumbEl: reg.thumbEl,
    dirty: true,
    overflows: false,
    currentLen: MIN_THUMB,
    targetLen: MIN_THUMB,
    initialized: false,
    lastPos: -1,
    hovered: false,
    dragging: false,
    dragPointerId: null,
    dragStartPointer: 0,
    dragStartScroll: 0,
    hideTimer: null,
    pageAnim: null,
  };

  entry.barEl.dataset.axis = entry.axis;
  entry.barEl.dataset.overflow = "false";
  applyModeToEntry(entry);

  const onScroll = () => {
    entry.dirty = true;
    scheduleLoop();
  };

  const onPointerEnter = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      return;
    }
    entry.hovered = true;
    showBriefly(entry);
  };

  const onPointerLeave = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      return;
    }
    entry.hovered = false;
    if (mode === "scrolling" && !entry.dragging) {
      showBriefly(entry);
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || !entry.overflows || entry.barEl.dataset.shown !== "true") {
      return;
    }
    event.preventDefault();
    entry.pageAnim = null;

    const pointerCoord = entry.axis === "y" ? event.clientY : event.clientX;
    const thumbRect = entry.thumbEl.getBoundingClientRect();
    const thumbStart = entry.axis === "y" ? thumbRect.top : thumbRect.left;
    const thumbEnd = entry.axis === "y" ? thumbRect.bottom : thumbRect.right;
    const hitThumb =
      event.target === entry.thumbEl || (pointerCoord >= thumbStart && pointerCoord <= thumbEnd);

    if (hitThumb) {
      const metrics = readMetrics(entry);
      entry.dragging = true;
      entry.dragPointerId = event.pointerId;
      entry.dragStartPointer = pointerCoord;
      entry.dragStartScroll = metrics.scrollPos;
      entry.barEl.dataset.dragging = "true";
      entry.barEl.setPointerCapture(event.pointerId);
      showBriefly(entry);
      return;
    }

    const metrics = readMetrics(entry);
    const maxScroll = Math.max(0, metrics.scrollSize - metrics.viewSize);
    const direction = pointerCoord < thumbStart ? -1 : 1;
    const delta = direction * metrics.viewSize * PAGE_RATIO;
    const targetPos = Math.min(maxScroll, Math.max(0, metrics.scrollPos + delta));

    showBriefly(entry);
    if (prefersReducedMotion()) {
      writeScrollPos(entry, targetPos);
      entry.dirty = true;
      scheduleLoop();
      return;
    }
    entry.pageAnim = {
      from: metrics.scrollPos,
      to: targetPos,
      start: performance.now(),
      duration: PAGE_DURATION_MS,
    };
    scheduleLoop();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!entry.dragging || event.pointerId !== entry.dragPointerId) {
      return;
    }
    const metrics = readMetrics(entry);
    const trackLen = Math.max(1, metrics.barSize - TRACK_INSET * 2);
    const maxTravel = Math.max(1, trackLen - entry.currentLen);
    const maxScroll = Math.max(0, metrics.scrollSize - metrics.viewSize);
    const pointerCoord = entry.axis === "y" ? event.clientY : event.clientX;
    const deltaPx = pointerCoord - entry.dragStartPointer;
    const nextScroll = Math.min(
      maxScroll,
      Math.max(0, entry.dragStartScroll + (deltaPx / maxTravel) * maxScroll),
    );
    writeScrollPos(entry, nextScroll);
    entry.dirty = true;
    scheduleLoop();
  };

  const endDrag = (event: PointerEvent) => {
    if (!entry.dragging || event.pointerId !== entry.dragPointerId) {
      return;
    }
    entry.dragging = false;
    entry.dragPointerId = null;
    delete entry.barEl.dataset.dragging;
    if (entry.barEl.hasPointerCapture(event.pointerId)) {
      entry.barEl.releasePointerCapture(event.pointerId);
    }
    if (mode === "scrolling") {
      showBriefly(entry);
    }
  };

  const onWheel =
    entry.target === "document" || entry.axis !== "x"
      ? null
      : (event: WheelEvent) => {
          if (!entry.overflows || entry.target === "document" || event.deltaX === 0) {
            return;
          }
          const unit =
            event.deltaMode === WheelEvent.DOM_DELTA_LINE
              ? 16
              : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
                ? entry.target.clientWidth
                : 1;
          const delta = event.deltaX * unit;
          const maxLeft = entry.target.scrollWidth - entry.target.clientWidth;
          const canMove =
            (delta < 0 && entry.target.scrollLeft > 0) ||
            (delta > 0 && entry.target.scrollLeft < maxLeft);
          if (!canMove) {
            return;
          }
          event.preventDefault();
          entry.pageAnim = null;
          entry.target.scrollLeft += delta;
          entry.dirty = true;
          scheduleLoop();
        };

  const scrollSource: Window | HTMLElement = entry.target === "document" ? window : entry.target;
  scrollSource.addEventListener("scroll", onScroll, { passive: true });
  entry.barEl.addEventListener("pointerenter", onPointerEnter);
  entry.barEl.addEventListener("pointerleave", onPointerLeave);
  entry.barEl.addEventListener("pointerdown", onPointerDown);
  entry.barEl.addEventListener("pointermove", onPointerMove);
  entry.barEl.addEventListener("pointerup", endDrag);
  entry.barEl.addEventListener("pointercancel", endDrag);
  if (onWheel !== null) {
    entry.barEl.addEventListener("wheel", onWheel, { passive: false });
  }

  const observer = getResizeObserver();
  if (observer !== null) {
    if (entry.target === "document") {
      observer.observe(document.documentElement);
      if (document.body !== null) {
        observer.observe(document.body);
      }
    } else {
      observer.observe(entry.target);
      const firstChild = entry.target.firstElementChild;
      if (firstChild !== null) {
        observer.observe(firstChild);
      }
    }
  }

  entries.add(entry);
  scheduleLoop();

  return () => {
    clearHideTimer(entry);
    scrollSource.removeEventListener("scroll", onScroll);
    entry.barEl.removeEventListener("pointerenter", onPointerEnter);
    entry.barEl.removeEventListener("pointerleave", onPointerLeave);
    entry.barEl.removeEventListener("pointerdown", onPointerDown);
    entry.barEl.removeEventListener("pointermove", onPointerMove);
    entry.barEl.removeEventListener("pointerup", endDrag);
    entry.barEl.removeEventListener("pointercancel", endDrag);
    if (onWheel !== null) {
      entry.barEl.removeEventListener("wheel", onWheel);
    }
    if (observer !== null) {
      if (entry.target === "document") {
        observer.unobserve(document.documentElement);
        if (document.body !== null) {
          observer.unobserve(document.body);
        }
      } else {
        observer.unobserve(entry.target);
        const firstChild = entry.target.firstElementChild;
        if (firstChild !== null) {
          observer.unobserve(firstChild);
        }
      }
    }
    entries.delete(entry);
    maybeTeardownGlobalListeners();
  };
}

const elementCleanups = new WeakMap<HTMLElement, () => void>();

export function registerScrollAreaElement(container: HTMLElement): () => void {
  if (elementCleanups.has(container)) {
    return () => {};
  }
  const viewport = container.querySelector<HTMLElement>(".scroll-area-viewport");
  const barEl = container.querySelector<HTMLElement>(".scroll-bar");
  const thumbEl = container.querySelector<HTMLElement>(".scroll-bar-thumb");
  if (viewport === null || barEl === null || thumbEl === null) {
    return () => {};
  }
  const axis: ScrollAxis = container.dataset.scrollArea === "y" ? "y" : "x";
  const teardown = registerScrollArea({ axis, target: viewport, barEl, thumbEl });
  const cleanup = () => {
    elementCleanups.delete(container);
    teardown();
  };
  elementCleanups.set(container, cleanup);
  return cleanup;
}

export function cleanupScrollAreasIn(root: ParentNode) {
  for (const container of root.querySelectorAll<HTMLElement>("[data-scroll-area]")) {
    elementCleanups.get(container)?.();
  }
}

export function enhanceScrollAreas(root: ParentNode = document): () => void {
  const cleanups: Array<() => void> = [];
  for (const container of root.querySelectorAll<HTMLElement>("[data-scroll-area]")) {
    cleanups.push(registerScrollAreaElement(container));
  }
  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
