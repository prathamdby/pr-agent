import * as stylex from "@stylexjs/stylex";

export const shared = stylex.create({
  srOnly: {
    position: "absolute",
    width: "1px",
    height: "1px",
    padding: 0,
    margin: "-1px",
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    whiteSpace: "nowrap",
    borderWidth: 0,
  },
  truncate: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  wrapAnywhere: {
    overflowWrap: "anywhere",
  },
  invisible: {
    visibility: "hidden",
  },
  stackCell: {
    gridColumnStart: "1",
    gridRowStart: "1",
  },
  grid: {
    display: "grid",
  },
  gridCenter: {
    display: "grid",
    placeItems: "center",
  },
  outlineNone: {
    outline: "none",
  },
  scrollMtPageSm: {
    scrollMarginTop: "var(--spacing-page-sm)",
  },
});
