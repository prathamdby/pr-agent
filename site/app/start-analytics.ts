let state: "idle" | "loading" | "done" = "idle";

function start() {
  if (state !== "idle") {
    return;
  }
  state = "loading";
  void import("@/lib/analytics")
    .then((module) => {
      state = "done";
      module.sampleWebVitals();
    })
    .catch(() => {
      state = "idle";
    });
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
  window.addEventListener("pointerdown", trigger, { passive: true });
  window.addEventListener("keydown", trigger);
  if (document.readyState === "complete") {
    schedule();
  } else {
    window.addEventListener("load", schedule, { once: true });
  }
}
