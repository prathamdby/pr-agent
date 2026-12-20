import * as stylex from "@stylexjs/stylex";
import { ReviewSummaryMock } from "@/components/github-output/review-summary";
import { CheckCircle, XCircle } from "@/components/icons";
import { GhCode, GhPill } from "@/components/github-output/primitives";
import { TruncatedText } from "@/components/truncated-text";
import { shared } from "@/styles/shared";
import { shadows } from "../styles/shadows.stylex";
import { cx, sx } from "@/lib/ui";

const TABS = [
  { label: "Conversation", count: null, active: true },
  { label: "Commits", count: 3, active: false },
  { label: "Checks", count: 2, active: false },
  { label: "Files changed", count: 6, active: false },
] as const;

const styles = stylex.create({
  root: {
    width: "100%",
    overflow: "hidden",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-mock)",
    color: "var(--color-text)",
  },
  chrome: {
    display: "flex",
    alignItems: "center",
    gap: "var(--spacing-related)",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",

    backgroundColor: "var(--color-surface-raised)",
    paddingInline: "var(--spacing-related)",
    paddingBlock: "var(--spacing-inline)",
  },
  dots: {
    display: "flex",
    gap: "var(--spacing-hair)",
  },
  dot: {
    width: "0.625rem",
    height: "0.625rem",
    borderRadius: "9999px",
    backgroundColor: "var(--color-line)",
  },
  url: {
    minWidth: 0,
    flex: "1 1 0%",
    borderRadius: "var(--radius-xs)",
    backgroundColor: "var(--color-surface)",
    paddingInline: "var(--spacing-related)",
    paddingBlock: "var(--spacing-hair)",
    textAlign: "center",
    fontSize: "var(--text-meta)",
    color: "var(--color-text-tertiary)",
    boxShadow: shadows.ring,
  },
  head: {
    paddingInline: "var(--spacing-inset-sm)",
    paddingTop: "var(--spacing-inset-sm)",
  },
  title: {
    textWrap: "balance",
    fontSize: "var(--text-ui)",
    lineHeight: "1.375",
    fontWeight: 600,
    letterSpacing: "-0.01em",
  },
  number: {
    fontWeight: 400,
    color: "var(--color-text-tertiary)",
  },
  meta: {
    marginTop: "var(--spacing-inline)",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "var(--spacing-inline)",
    color: "var(--color-text-secondary)",
  },
  tabs: {
    marginTop: "var(--spacing-related)",
    display: "flex",
    columnGap: "var(--spacing-cluster)",
    overflowX: "auto",
    color: "var(--color-text-secondary)",
    boxShadow: "inset 0 -1px 0 var(--color-line)",
  },
  tab: {
    display: "flex",
    flexShrink: 0,
    alignItems: "center",
    gap: "var(--spacing-hair)",
    paddingBottom: "var(--spacing-inline)",
    whiteSpace: "nowrap",
  },
  tabActive: {
    borderBottomWidth: "2px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-accent-solid)",

    fontWeight: 500,
    color: "var(--color-text)",
  },
  count: {
    borderRadius: "9999px",
    backgroundColor: "var(--color-surface-raised)",
    paddingInline: "var(--spacing-inline)",
    fontSize: "var(--text-badge)",
    color: "var(--color-text-secondary)",
    boxShadow: shadows.ring,
  },
  body: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-related)",
    padding: "var(--spacing-inset-sm)",
  },
  checks: {
    overflow: "hidden",
    borderRadius: "var(--radius-sm)",
    boxShadow: shadows.ring,
  },
  checksHeader: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "var(--spacing-inline)",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",

    backgroundColor: "var(--color-surface-raised)",
    paddingInline: "var(--spacing-related)",
    paddingBlock: "var(--spacing-inline)",
  },
  checksTitle: {
    whiteSpace: "nowrap",
    fontWeight: 500,
    color: "var(--color-text)",
  },
  checksStats: {
    marginLeft: "auto",
    whiteSpace: "nowrap",
    color: "var(--color-text-tertiary)",
  },
  checkRow: {
    display: "flex",
    alignItems: "center",
    gap: "var(--spacing-inline)",
    paddingInline: "var(--spacing-related)",
    paddingBlock: "var(--spacing-inline)",
  },
  checkDivider: {
    borderTopWidth: "1px",
    borderTopStyle: "solid",
    borderTopColor: "var(--color-line)",
  },
  iconDanger: {
    width: "1rem",
    height: "1rem",
    flexShrink: 0,
    color: "var(--color-danger)",
  },
  iconDangerSmall: {
    width: "0.875rem",
    height: "0.875rem",
    flexShrink: 0,
    color: "var(--color-danger)",
  },
  iconSuccess: {
    width: "0.875rem",
    height: "0.875rem",
    flexShrink: 0,
    color: "var(--color-success)",
  },
  checkName: {
    flexShrink: 0,
    whiteSpace: "nowrap",
    fontWeight: 500,
  },
  checkText: {
    minWidth: 0,
    color: "var(--color-text-tertiary)",
  },
  details: {
    marginLeft: "auto",
    flexShrink: 0,
    whiteSpace: "nowrap",
    color: "var(--color-accent-text)",
  },
});

export function PrWindow() {
  return (
    <div className={cx("window", sx(styles.root))} aria-hidden="true">
      <div className={sx(styles.chrome)}>
        <span className={sx(styles.dots)}>
          <span className={sx(styles.dot)} />
          <span className={sx(styles.dot)} />
          <span className={sx(styles.dot)} />
        </span>
        <TruncatedText className={cx("tabular", sx(shared.truncate, styles.url))}>
          github.com/acme/api/pull/284
        </TruncatedText>
      </div>

      <div className={sx(styles.head)}>
        <p className={sx(styles.title)}>
          Route env knobs through settings{" "}
          <span className={cx("tabular", sx(styles.number))}>#284</span>
        </p>
        <p className={sx(styles.meta)}>
          <GhPill tone="success">Open</GhPill>
          <span>
            pratham wants to merge 3 commits into <GhCode>main</GhCode> from{" "}
            <GhCode>pd/settings-knobs</GhCode>
          </span>
        </p>
        <ul className={cx("scrollbar-none scroll-hint", sx(styles.tabs))}>
          {TABS.map((tab) => (
            <li key={tab.label} className={sx(styles.tab, tab.active && styles.tabActive)}>
              {tab.label}
              {tab.count === null ? null : (
                <span className={cx("tabular", sx(styles.count))}>{tab.count}</span>
              )}
            </li>
          ))}
        </ul>
      </div>

      <div className={sx(styles.body)}>
        <ReviewSummaryMock compact />

        <div className={sx(styles.checks)}>
          <div className={sx(styles.checksHeader)}>
            <XCircle className={sx(styles.iconDanger)} />
            <p className={sx(styles.checksTitle)}>Some checks were not successful</p>
            <span className={cx("tabular", sx(styles.checksStats))}>1 failing, 1 successful</span>
          </div>
          <ul>
            <li className={sx(styles.checkRow)}>
              <XCircle className={sx(styles.iconDangerSmall)} />
              <span className={sx(styles.checkName)}>PR Agent Review</span>
              <TruncatedText className={cx("tabular", sx(shared.truncate, styles.checkText))}>
                Failing after 2m. One P1 finding.
              </TruncatedText>
              <span className={sx(styles.details)}>Details</span>
            </li>
            <li className={sx(styles.checkRow, styles.checkDivider)}>
              <CheckCircle className={sx(styles.iconSuccess)} />
              <span className={sx(styles.checkName)}>ci / test</span>
              <TruncatedText className={cx("tabular", sx(shared.truncate, styles.checkText))}>
                Successful in 4m
              </TruncatedText>
              <span className={sx(styles.details)}>Details</span>
            </li>
          </ul>
        </div>
      </div>
    </div>
  );
}
