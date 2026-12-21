import { enhanceScrollAreas } from "@/lib/scroll-bar-manager";

const COPY_RESET_MS = 1600;

function resetCopyButton(button: HTMLButtonElement) {
  button.dataset.copied = "false";
  button.querySelector('[data-copy-icon="idle"]')?.setAttribute("data-shown", "true");
  button.querySelector('[data-copy-icon="done"]')?.setAttribute("data-shown", "false");
  const status = button.nextElementSibling;
  if (status?.getAttribute("role") === "status") {
    status.textContent = "";
  }
}

function markCopyButtonCopied(
  button: HTMLButtonElement,
  timers: WeakMap<HTMLButtonElement, number>,
) {
  button.dataset.copied = "true";
  button.querySelector('[data-copy-icon="idle"]')?.setAttribute("data-shown", "false");
  button.querySelector('[data-copy-icon="done"]')?.setAttribute("data-shown", "true");
  const status = button.nextElementSibling;
  if (status?.getAttribute("role") === "status") {
    status.textContent = "Copied to clipboard";
  }
  const previous = timers.get(button);
  if (previous !== undefined) {
    window.clearTimeout(previous);
  }
  const timer = window.setTimeout(() => {
    timers.delete(button);
    resetCopyButton(button);
  }, COPY_RESET_MS);
  timers.set(button, timer);
}

function syncTruncatedTitle(node: HTMLElement) {
  if (node.scrollWidth > node.clientWidth) {
    node.title = (node.textContent ?? "").replace(/\s+/g, " ").trim();
  } else {
    node.removeAttribute("title");
  }
}

function onTruncateEnter(event: Event) {
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }
  const node = target.closest<HTMLElement>("[data-truncated-text]");
  if (node !== null) {
    syncTruncatedTitle(node);
  }
}

function onTruncateLeave(event: Event) {
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }
  const node = target.closest<HTMLElement>("[data-truncated-text]");
  if (node === null) {
    return;
  }
  const related =
    event instanceof MouseEvent || event instanceof FocusEvent ? event.relatedTarget : null;
  if (related instanceof Node && node.contains(related)) {
    return;
  }
  node.removeAttribute("title");
}

function onTabsKeyDown(event: KeyboardEvent) {
  if (event.key !== "Home" && event.key !== "End") {
    return;
  }
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || !target.classList.contains("tabs-radio")) {
    return;
  }
  const shell = target.closest(".tabs-shell");
  if (shell === null) {
    return;
  }
  const radios = [...shell.querySelectorAll<HTMLInputElement>("input.tabs-radio")];
  const next = event.key === "Home" ? radios[0] : radios[radios.length - 1];
  if (next === undefined) {
    return;
  }
  event.preventDefault();
  next.checked = true;
  next.focus();
}

export function attachProgressiveEnhancements(doc: Document = document): () => void {
  const copyTimers = new WeakMap<HTMLButtonElement, number>();
  const activeCopyButtons = new Set<HTMLButtonElement>();

  const onClick = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    const button = target.closest<HTMLButtonElement>("button[data-copy-text]");
    if (button === null) {
      return;
    }
    const value = button.dataset.copyText;
    if (value === undefined || !navigator.clipboard?.writeText) {
      return;
    }
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        activeCopyButtons.add(button);
        markCopyButtonCopied(button, copyTimers);
      })
      .catch(() => {});
  };

  doc.addEventListener("click", onClick);
  doc.addEventListener("pointerover", onTruncateEnter);
  doc.addEventListener("pointerout", onTruncateLeave);
  doc.addEventListener("focusin", onTruncateEnter);
  doc.addEventListener("focusout", onTruncateLeave);
  doc.addEventListener("keydown", onTabsKeyDown);

  const cleanupScrollAreas = enhanceScrollAreas(doc);

  return () => {
    doc.removeEventListener("click", onClick);
    doc.removeEventListener("pointerover", onTruncateEnter);
    doc.removeEventListener("pointerout", onTruncateLeave);
    doc.removeEventListener("focusin", onTruncateEnter);
    doc.removeEventListener("focusout", onTruncateLeave);
    doc.removeEventListener("keydown", onTabsKeyDown);
    for (const button of activeCopyButtons) {
      const timer = copyTimers.get(button);
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
    }
    activeCopyButtons.clear();
    cleanupScrollAreas();
  };
}
