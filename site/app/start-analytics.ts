let started = false;

function start() {
  if (started) {
    return;
  }
  started = true;
  void import("@/lib/analytics").then((module) => module.sampleWebVitals());
}

function trigger() {
  start();
}

function schedule() {
  window.setTimeout(() => {
    if ("requestIdleCallback" in window) {
      window.requestIdleCallback(start, { timeout: 4000 });
    } else {
      start();
    }
  }, 2500);
}

export function startAnalytics() {
  window.addEventListener("pointerdown", trigger, { once: true, passive: true });
  window.addEventListener("keydown", trigger, { once: true });
  if (document.readyState === "complete") {
    schedule();
  } else {
    window.addEventListener("load", schedule, { once: true });
  }
}
