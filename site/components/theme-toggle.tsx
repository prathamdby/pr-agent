import { useSyncExternalStore } from "react";
import * as stylex from "@stylexjs/stylex";
import { Moon, Sun } from "@/components/icons";
import { THEME_CHROME, THEME_STORAGE_KEY, type Theme } from "@/lib/theme";
import { sx } from "@/lib/ui";

let chosenTheme: Theme | null = null;

const styles = stylex.create({
  icon: {
    width: "1rem",
    height: "1rem",
  },
});

function readTheme() {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function readStored() {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : null;
  } catch {
    return null;
  }
}

function paint(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_CHROME[theme]);
}

function followSystem(event: MediaQueryListEvent) {
  if (chosenTheme === null && readStored() === null) {
    paint(event.matches ? "dark" : "light");
  }
}

function subscribe(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const system = matchMedia("(prefers-color-scheme: dark)");
  system.addEventListener("change", followSystem);
  return () => {
    observer.disconnect();
    system.removeEventListener("change", followSystem);
  };
}

function choose(next: Theme) {
  chosenTheme = next;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    paint(next);
    return;
  }
  if (readTheme() === next) {
    return;
  }
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (still || typeof document.startViewTransition !== "function") {
    paint(next);
    return;
  }
  document.startViewTransition(() => paint(next));
}

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, readTheme, () => "light" as const);
  return (
    <div role="group" aria-label="Theme" className="theme-toggle">
      <span aria-hidden="true" className="theme-thumb" />
      <button
        type="button"
        data-slot="sun"
        aria-label="Light theme"
        aria-pressed={theme === "light"}
        className="theme-slot"
        onClick={() => choose("light")}
      >
        <Sun className={sx(styles.icon)} />
      </button>
      <button
        type="button"
        data-slot="moon"
        aria-label="Dark theme"
        aria-pressed={theme === "dark"}
        className="theme-slot"
        onClick={() => choose("dark")}
      >
        <Moon className={sx(styles.icon)} />
      </button>
    </div>
  );
}
