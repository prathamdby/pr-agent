import type { ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { ChevronRight, Info } from "@/components/icons";
import { ScrollArea } from "@/components/scroll-area";
import { TruncatedText } from "@/components/truncated-text";
import { cx, sx, type StyleArg } from "@/lib/ui";
import { shadows } from "../../styles/shadows.stylex";
import { shared } from "@/styles/shared";

type Frame = "inline" | "window";

type GhCommentProps = {
  readonly surface: string;
  readonly frame?: Frame;
  readonly children: ReactNode;
};

const styles = stylex.create({
  comment: {
    overflow: "hidden",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-mock)",
    color: "var(--color-text)",
  },
  commentInline: {
    borderRadius: "var(--radius-sm)",
    backgroundColor: "var(--color-surface)",
    boxShadow: shadows.soft,
  },
  header: {
    display: "flex",
    alignItems: "center",
    gap: "var(--spacing-inline)",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",

    backgroundColor: "var(--color-surface-raised)",
    paddingInline: "var(--spacing-related)",
    paddingBlock: "var(--spacing-inline)",
  },
  avatar: {
    width: "1.25rem",
    height: "1.25rem",
    flexShrink: 0,
    borderRadius: "var(--radius-xs)",
    outline: "none",
  },
  headerText: {
    minWidth: 0,
  },
  botBadge: {
    borderRadius: "var(--radius-xs)",
    paddingInline: "var(--spacing-hair)",
    paddingBlock: 0,
    fontSize: "var(--text-badge)",
    fontWeight: 500,
    color: "var(--color-text-secondary)",
    boxShadow: shadows.ring,
  },
  surface: {
    marginLeft: "auto",
    display: {
      default: "none",
      "@media (min-width: 40rem)": "inline",
    },
    flexShrink: 0,
    fontSize: "var(--text-meta)",
    color: "var(--color-text-tertiary)",
  },
  body: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-related)",
    paddingInline: "var(--spacing-inset-sm)",
    paddingBlock: "var(--spacing-related)",
  },
  title: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",

    paddingBottom: "var(--spacing-inline)",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-detail)",
    fontWeight: 600,
    color: "var(--color-text)",
  },
  note: {
    borderLeftWidth: "3px",
    borderLeftStyle: "solid",
    borderLeftColor: "var(--color-accent-solid)",

    paddingBlock: "var(--spacing-hair)",
    paddingLeft: "var(--spacing-related)",
    color: "var(--color-text-secondary)",
  },
  noteLabel: {
    marginBottom: "var(--spacing-hair)",
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--spacing-hair)",
    fontWeight: 500,
    color: "var(--color-accent-text)",
  },
  noteIcon: {
    width: "0.875rem",
    height: "0.875rem",
  },
  code: {
    borderRadius: "var(--radius-xs)",
    backgroundColor: "var(--color-surface-raised)",
    paddingInline: "var(--spacing-hair)",
    paddingBlock: 0,
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-meta)",
    color: "var(--color-text)",
  },
  label: {
    fontWeight: 600,
    color: "var(--color-text)",
  },
  secondaryText: {
    color: "var(--color-text-secondary)",
  },
  table: {
    width: "100%",
    borderCollapse: "collapse",
    textAlign: "left",
  },
  kvRow: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",

    verticalAlign: "top",
  },
  kvRowLast: {
    borderBottomWidth: 0,
  },
  kvKey: {
    width: {
      default: "6rem",
      "@media (min-width: 40rem)": "7rem",
    },
    paddingBlock: "var(--spacing-inline)",
    paddingRight: "var(--spacing-related)",
    fontWeight: 600,
    color: "var(--color-text)",
  },
  kvValue: {
    paddingBlock: "var(--spacing-inline)",
    color: "var(--color-text-secondary)",
  },
  detailsSummary: {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--spacing-hair)",
    color: "var(--color-text-secondary)",
  },
  detailsChevron: {
    width: "0.875rem",
    height: "0.875rem",
    transitionProperty: {
      default: "transform, translate, scale, rotate",
      "@media (prefers-reduced-motion: reduce)": "none",
    },
    transitionDuration: "200ms",
    transitionTimingFunction: "var(--ease-out-quart)",
  },
  detailsBody: {
    marginTop: "var(--spacing-inline)",
    color: "var(--color-text-secondary)",
  },
  pill: {
    display: "inline-flex",
    height: "1.25rem",
    alignItems: "center",
    gap: "var(--spacing-hair)",
    borderRadius: "9999px",
    paddingInline: "var(--spacing-inline)",
    fontSize: "var(--text-meta)",
    fontWeight: 500,
    whiteSpace: "nowrap",
  },
  toneSuccess: {
    backgroundColor: "var(--color-success-soft)",
    color: "var(--color-success)",
  },
  toneDanger: {
    backgroundColor: "var(--color-danger-soft)",
    color: "var(--color-danger)",
  },
  toneWarning: {
    backgroundColor: "var(--color-warning-soft)",
    color: "var(--color-warning)",
  },
  toneNeutral: {
    backgroundColor: "var(--color-surface-raised)",
    color: "var(--color-text-secondary)",
    boxShadow: shadows.ring,
  },
  toneAccent: {
    backgroundColor: "var(--color-accent-soft)",
    color: "var(--color-accent-text)",
  },
  pre: {
    borderRadius: "var(--radius-xs)",
    backgroundColor: "var(--color-surface-raised)",
    padding: "var(--spacing-related)",
    paddingBottom: "var(--spacing-group)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-meta)",
    lineHeight: "var(--leading-mock)",
    color: "var(--color-text)",
  },
});

export function GhComment({ surface, frame = "inline", children }: GhCommentProps) {
  return (
    <article
      className={cx(
        frame === "window" ? "window" : null,
        sx(styles.comment, frame === "inline" ? styles.commentInline : null),
      )}
    >
      <header className={sx(styles.header)}>
        <img src="/logo.png" alt="" width={20} height={20} className={sx(styles.avatar)} />
        <TruncatedText as="p" className={cx(sx(shared.truncate), sx(styles.headerText))}>
          <span className={sx(styles.label)}>pr-agent</span>{" "}
          <span className={sx(styles.botBadge)}>bot</span>{" "}
          <span className={sx(styles.secondaryText)}>commented just now</span>
        </TruncatedText>
        <span className={sx(styles.surface)}>{surface}</span>
      </header>
      <div className={sx(styles.body)}>{children}</div>
    </article>
  );
}

export function GhTitle({ children }: { readonly children: ReactNode }) {
  return <p className={sx(styles.title)}>{children}</p>;
}

export function GhNote({ children }: { readonly children: ReactNode }) {
  return (
    <div className={sx(styles.note)}>
      <p className={sx(styles.noteLabel)}>
        <Info className={sx(styles.noteIcon)} />
        Note
      </p>
      <div>{children}</div>
    </div>
  );
}

export function GhCode({ children }: { readonly children: ReactNode }) {
  return <code className={sx(styles.code)}>{children}</code>;
}

export function GhLabel({ children }: { readonly children: ReactNode }) {
  return <p className={sx(styles.label)}>{children}</p>;
}

type KvRow = {
  readonly label: ReactNode;
  readonly value: ReactNode;
};

export function GhKvTable({ rows }: { readonly rows: readonly KvRow[] }) {
  return (
    <table className={sx(styles.table)}>
      <tbody>
        {rows.map((row, index) => (
          <tr
            key={index}
            className={sx(styles.kvRow, index === rows.length - 1 ? styles.kvRowLast : null)}
          >
            <th scope="row" className={sx(styles.kvKey)}>
              {row.label}
            </th>
            <td className={sx(styles.kvValue)}>{row.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function GhDetails({
  summary,
  children,
}: {
  readonly summary: string;
  readonly children: ReactNode;
}) {
  return (
    <details className="disclosure">
      <summary className={cx("hit-area", sx(styles.detailsSummary))}>
        <ChevronRight className={cx("disclosure-chevron", sx(styles.detailsChevron))} />
        {summary}
      </summary>
      <div className={sx(styles.detailsBody)}>{children}</div>
    </details>
  );
}

type Tone = "success" | "danger" | "warning" | "neutral" | "accent";

const TONES: Record<Tone, StyleArg> = {
  success: styles.toneSuccess,
  danger: styles.toneDanger,
  warning: styles.toneWarning,
  neutral: styles.toneNeutral,
  accent: styles.toneAccent,
};

export function GhPill({ tone, children }: { readonly tone: Tone; readonly children: ReactNode }) {
  return <span className={sx(styles.pill, TONES[tone])}>{children}</span>;
}

export function GhPre({ children }: { readonly children: string }) {
  return (
    <ScrollArea axis="x" as="pre" viewportClassName={sx(styles.pre)}>
      <code>{children}</code>
    </ScrollArea>
  );
}
