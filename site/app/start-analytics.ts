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
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(start, { timeout: 6000 });
  } else {
    setTimeout(start, 4000);
  }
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
