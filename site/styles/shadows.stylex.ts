import * as stylex from "@stylexjs/stylex";

export const shadows = stylex.defineConsts({
  ring: "0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.07 * var(--shadow-edge-weight)))",
  well: "inset 0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.06 * var(--shadow-edge-weight)))",
  track:
    "inset 0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.08 * var(--shadow-edge-weight) * 0.85))",
  soft: "0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.05 * var(--shadow-edge-weight))), 0 1px 1px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 2px 2px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 4px 4px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 8px 8px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight)))",
  card: "0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.05 * var(--shadow-edge-weight))), 0 1px 1px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 2px 2px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 4px 4px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 8px 8px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 16px 16px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 32px 32px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight)))",
  float:
    "0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.05 * var(--shadow-edge-weight))), 0 1px 1px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 2px 2px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 4px 4px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 8px 8px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 16px 16px rgb(var(--shadow-ink) / calc(0.04 * var(--shadow-drop-weight) * 0.75)), 0 32px 32px rgb(var(--shadow-ink) / calc(0.04 * var(--shadow-drop-weight) * 0.75)), 0 64px 64px rgb(var(--shadow-brand) / calc(0.06 * var(--shadow-glow-weight)))",
  button:
    "inset 0 1px 0 rgb(var(--palette-ink-lit) / 0.16), 0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.05 * var(--shadow-edge-weight))), 0 1px 1px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 2px 2px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 4px 4px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight))), 0 8px 8px rgb(var(--shadow-ink) / calc(0.03 * var(--shadow-drop-weight)))",
  buttonLift:
    "inset 0 1px 0 rgb(var(--palette-ink-lit) / 0.2), 0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.04 * var(--shadow-edge-weight))), 0 2px 2px rgb(var(--shadow-brand) / 0.18), 0 4px 4px rgb(var(--shadow-brand) / 0.16), 0 8px 8px rgb(var(--shadow-brand) / 0.14), 0 14px 18px rgb(var(--shadow-brand) / 0.12)",
  buttonPress:
    "inset 0 1px 2px rgb(var(--palette-ink-neutral) / 0.18), 0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.04 * var(--shadow-edge-weight))), 0 1px 1px rgb(var(--shadow-brand) / 0.18)",
  header:
    "0 1px 0 rgb(var(--header-edge) / var(--header-edge-alpha)), 0 2px 2px rgb(var(--shadow-ink) / calc(0.02 * var(--shadow-header-weight))), 0 4px 4px rgb(var(--shadow-ink) / calc(0.02 * var(--shadow-header-weight))), 0 8px 8px rgb(var(--shadow-ink) / calc(0.02 * var(--shadow-header-weight))), 0 16px 16px rgb(var(--shadow-ink) / calc(0.02 * var(--shadow-header-weight)))",
  headerEdge: "0 1px 0 rgb(var(--header-edge) / var(--header-edge-rest))",
  menu: "inset 0 1px 0 rgb(var(--palette-ink-lit) / var(--shadow-menu-lit)), 0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.06 * var(--shadow-edge-weight))), 0 2px 4px rgb(var(--shadow-ink) / calc(0.06 * var(--shadow-menu-near))), 0 8px 16px rgb(var(--shadow-ink) / calc(0.08 * var(--shadow-menu-weight))), 0 24px 48px rgb(var(--shadow-ink) / calc(0.12 * var(--shadow-menu-weight)))",
  thumb:
    "0 0 0 1px rgb(var(--shadow-edge, var(--shadow-ink)) / calc(0.06 * var(--shadow-edge-weight))), 0 1px 1px rgb(var(--shadow-ink) / calc(0.08 * var(--shadow-drop-weight) * 0.85)), 0 2px 4px rgb(var(--shadow-ink) / calc(0.08 * var(--shadow-drop-weight) * 0.6))",
});
