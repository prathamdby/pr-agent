import type { ComponentType, ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { useSuspenseQuery } from "@tanstack/react-query";
import { GhPill } from "@/components/github-output/primitives";
import { Info } from "@/components/icons";
import { Document, Eye, Question, Refresh, Wrench } from "@/components/icons-deferred";
import { Section, SectionHeading } from "@/components/section";
import { TruncatedText } from "@/components/truncated-text";
import { capabilitiesQuery } from "@/lib/queries";
import type { CapabilityId } from "@/lib/content";
import { cx, sx } from "@/lib/ui";
import { shared } from "@/styles/shared";

type IconComponent = ComponentType<{ readonly className?: string }>;

type CapabilityItem = {
  readonly id: CapabilityId;
  readonly title: string;
  readonly trigger: string;
  readonly detail: string;
};

function capability(items: readonly CapabilityItem[], id: CapabilityId) {
  const item = items.find((entry) => entry.id === id);
  if (item === undefined) {
    throw new Error(`Missing capability copy for ${id}`);
  }
  return item;
}

function command(trigger: string) {
  return ((pinnedReturn: string | null) => pinnedReturn)(trigger.match(/\/[a-z-]+/)?.[0] ?? null);
}

const styles = stylex.create({
  grid: {
    marginTop: {
      default: "var(--spacing-block)",
      "@media (min-width: 40rem)": "var(--spacing-region)",
    },
    display: "grid",
    gap: "var(--spacing-cluster)",
    listStyle: "none",
    padding: 0,
  },
  gridColumns: {
    gridTemplateColumns: {
      "@media (min-width: 40rem)": "repeat(2, minmax(0, 1fr))",
      "@media (min-width: 64rem)": "repeat(3, minmax(0, 1fr))",
    },
  },
  iconTile: {
    display: "grid",
    placeItems: "center",
    width: "2.5rem",
    height: "2.5rem",
    flexShrink: 0,
    borderRadius: "var(--radius-sm)",
    backgroundColor: "var(--color-accent-soft)",
    color: "var(--color-accent-text)",
  },
  iconTileIcon: {
    width: "1.25rem",
    height: "1.25rem",
  },
  chip: {
    fontWeight: 500,
    color: "var(--color-text-secondary)",
  },
  chipCode: {
    fontFamily: "var(--font-mono)",
    fontWeight: 500,
    color: "var(--color-accent-text)",
  },
  title: {
    fontSize: "var(--text-lead)",
    lineHeight: "1.375",
    fontWeight: "var(--font-weight-title)",
    letterSpacing: "var(--tracking-title)",
    color: "var(--color-text)",
  },
  trigger: {
    marginTop: "var(--spacing-inline)",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
  detail: {
    marginTop: "var(--spacing-related)",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-tertiary)",
  },
  card: {
    display: "flex",
    flexDirection: "column",
    padding: "var(--spacing-inset-md)",
  },
  cardHeader: {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "var(--spacing-related)",
  },
  cardCopy: {
    marginTop: "var(--spacing-group)",
  },
  rail: {
    pointerEvents: "none",
    position: "absolute",
    left: 0,
    width: "2.5rem",
  },
  railSvg: {
    height: "100%",
    width: "100%",
    color: "var(--color-line)",
  },
  railTop: {
    top: "var(--spacing-page-sm)",
    bottom: 0,
  },
  railInsetY: {
    top: 0,
    bottom: 0,
  },
  reviewCard: {
    gridRow: {
      "@media (min-width: 40rem)": "span 2 / span 2",
    },
  },
  reviewGrid: {
    display: "grid",
    gridTemplateColumns: "2.5rem minmax(0, 1fr)",
    columnGap: "var(--spacing-group)",
  },
  relative: {
    position: "relative",
  },
  z10: {
    position: "relative",
    zIndex: 10,
  },
  minW0: {
    minWidth: 0,
  },
  commandRow: {
    display: "flex",
    height: "2.5rem",
    alignItems: "center",
  },
  copySpaced: {
    marginTop: "var(--spacing-related)",
  },
  middleRailRow: {
    position: "relative",
    display: "flex",
    height: "5rem",
    alignItems: "center",
    justifyContent: "center",
  },
  infoBadge: {
    position: "relative",
    zIndex: 10,
    display: "grid",
    placeItems: "center",
    width: "1.125rem",
    height: "1.125rem",
    borderRadius: "9999px",
    backgroundColor: "var(--color-accent-solid)",
    color: "var(--color-on-accent)",
  },
  infoIcon: {
    width: "0.875rem",
    height: "0.875rem",
  },
  middleNote: {
    display: "flex",
    height: "5rem",
    alignItems: "center",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    color: "var(--color-text-tertiary)",
  },
  connector: {
    pointerEvents: "none",
    position: "absolute",
    top: 0,
    left: 0,
    height: "10rem",
    width: "3.5rem",
    color: "var(--color-line)",
  },
  triageCard: {
    gridColumn: {
      "@media (min-width: 40rem)": "span 2 / span 2",
    },
  },
  triageGrid: {
    display: "grid",
    gap: "var(--spacing-group)",
    gridTemplateColumns: {
      "@media (min-width: 48rem)": "repeat(2, minmax(0, 1fr))",
    },
  },
  triageColumn: {
    display: "flex",
    flexDirection: "column",
  },
  verdicts: {
    display: "flex",
    alignItems: "center",
    borderRadius: "var(--radius-md)",
    padding: "var(--spacing-inset-sm)",
  },
  verdictWindow: {
    width: "100%",
    overflow: "hidden",
    borderRadius: "var(--radius-sm)",
    fontSize: "0.75rem",
    lineHeight: "1.375",
    color: "var(--color-text)",
  },
  verdictHeader: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",

    backgroundColor: "var(--color-surface-raised)",
    paddingInline: "var(--spacing-related)",
    paddingBlock: "var(--spacing-inline)",
    fontWeight: 600,
  },
  verdictList: {
    listStyle: "none",
    margin: 0,
    padding: 0,
  },
  verdictRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "var(--spacing-related)",
    paddingInline: "var(--spacing-related)",
    paddingBlock: "var(--spacing-inline)",
  },
  verdictRowDivider: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
  },
  verdictFinding: {
    minWidth: 0,
    color: "var(--color-text-secondary)",
  },
});

function IconTile({ icon: Icon }: { readonly icon: IconComponent }) {
  return (
    <span className={sx(styles.iconTile)}>
      <Icon className={sx(styles.iconTileIcon)} />
    </span>
  );
}

function CommandChip({ value }: { readonly value: string | null }) {
  if (value === null) {
    return <span className={cx("chip", sx(styles.chip))}>Automatic</span>;
  }
  return <code className={cx("chip", sx(styles.chipCode))}>{value}</code>;
}

function Copy({
  items,
  id,
  balance = false,
}: {
  readonly items: readonly CapabilityItem[];
  readonly id: CapabilityId;
  readonly balance?: boolean;
}) {
  const item = capability(items, id);
  return (
    <>
      <h3 className={sx(styles.title)}>{item.title}</h3>
      <p className={sx(styles.trigger)}>{item.trigger}.</p>
      <p className={cx(balance ? "text-balance" : null, sx(styles.detail))}>{item.detail}</p>
    </>
  );
}

function Card({
  items,
  id,
  icon,
  className,
  children,
}: {
  readonly items: readonly CapabilityItem[];
  readonly id: CapabilityId;
  readonly icon: IconComponent;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const item = capability(items, id);
  return (
    <li className={cx("card", sx(styles.card), className)}>
      <div className={sx(styles.cardHeader)}>
        <IconTile icon={icon} />
        <CommandChip value={command(item.trigger)} />
      </div>
      <div className={sx(styles.cardCopy)}>
        <Copy items={items} id={id} />
      </div>
      {children}
    </li>
  );
}

function Rail({ className }: { readonly className: string }) {
  return (
    <span aria-hidden="true" className={cx(sx(styles.rail), className)}>
      <svg className={sx(styles.railSvg)} preserveAspectRatio="none">
        <line x1="20.5" y1="0" x2="20.5" y2="100%" stroke="currentColor" strokeDasharray="3 3" />
      </svg>
    </span>
  );
}

function ReviewLoopCard({ items }: { readonly items: readonly CapabilityItem[] }) {
  const review = capability(items, "review");
  const verify = capability(items, "verify");
  return (
    <li className={cx("card", sx(styles.card, styles.reviewCard))}>
      <div className={sx(styles.reviewGrid)}>
        <div className={sx(styles.relative)}>
          <Rail className={sx(styles.railTop)} />
          <div className={sx(styles.z10)}>
            <IconTile icon={Eye} />
          </div>
        </div>
        <div className={sx(styles.minW0)}>
          <div className={sx(styles.commandRow)}>
            <CommandChip value={command(review.trigger)} />
          </div>
          <div className={sx(styles.copySpaced)}>
            <Copy items={items} id="review" balance />
          </div>
        </div>

        <div className={sx(styles.middleRailRow)}>
          <Rail className={sx(styles.railInsetY)} />
          <span className={sx(styles.infoBadge)}>
            <Info className={sx(styles.infoIcon)} />
          </span>
        </div>
        <p className={sx(styles.middleNote)}>Then, after every push</p>

        <div className={sx(styles.relative)}>
          <svg aria-hidden="true" className={sx(styles.connector)} viewBox="0 0 56 160" fill="none">
            <path
              d="M20.5 0V126a16 16 0 0 0 16 16H52"
              stroke="currentColor"
              strokeDasharray="3 3"
            />
          </svg>
          <div className={sx(styles.z10)}>
            <IconTile icon={Refresh} />
          </div>
        </div>
        <div className={sx(styles.minW0)}>
          <div className={sx(styles.commandRow)}>
            <CommandChip value={command(verify.trigger)} />
          </div>
          <div className={sx(styles.copySpaced)}>
            <Copy items={items} id="verify" />
          </div>
        </div>
      </div>
    </li>
  );
}

type Verdict = {
  readonly finding: string;
  readonly tone: "success" | "accent" | "neutral" | "warning";
  readonly verdict: string;
};

const VERDICTS: readonly Verdict[] = [
  { finding: "Ack races the write", tone: "success", verdict: "Fixed" },
  { finding: "Stale head guard", tone: "accent", verdict: "Resolved" },
  { finding: "Retry flag unused", tone: "neutral", verdict: "Skipped" },
  { finding: "Docs skip ack wait", tone: "warning", verdict: "Dismissed" },
];

function TriageVerdicts() {
  return (
    <div className={cx("wash wash-clouds", sx(styles.verdicts))} aria-hidden="true">
      <div className={cx("window", sx(styles.verdictWindow))}>
        <div className={sx(styles.verdictHeader)}>PR Agent Triage</div>
        <ul className={sx(styles.verdictList)}>
          {VERDICTS.map((row, index) => (
            <li
              key={row.finding}
              className={sx(
                styles.verdictRow,
                index === VERDICTS.length - 1 ? null : styles.verdictRowDivider,
              )}
            >
              <TruncatedText className={cx(sx(shared.truncate), sx(styles.verdictFinding))}>
                {row.finding}
              </TruncatedText>
              <GhPill tone={row.tone}>{row.verdict}</GhPill>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function TriageCard({ items }: { readonly items: readonly CapabilityItem[] }) {
  const triage = capability(items, "triage");
  return (
    <li className={cx("card", sx(styles.card, styles.triageCard))}>
      <div className={sx(styles.triageGrid)}>
        <div className={sx(styles.triageColumn)}>
          <div className={sx(styles.cardHeader)}>
            <IconTile icon={Wrench} />
            <CommandChip value={command(triage.trigger)} />
          </div>
          <div className={sx(styles.cardCopy)}>
            <Copy items={items} id="triage" />
          </div>
        </div>
        <TriageVerdicts />
      </div>
    </li>
  );
}

export function Capabilities() {
  const items = useSuspenseQuery(capabilitiesQuery).data;
  return (
    <Section id="capabilities" labelledBy="capabilities-heading">
      <SectionHeading
        id="capabilities-heading"
        eyebrow="Commands"
        title="What your team gets back in GitHub"
        description="Ask from a pull request comment, or let the automatic path run when a pull request opens."
      />

      <ul className={sx(styles.grid, styles.gridColumns)}>
        <ReviewLoopCard items={items} />
        <Card items={items} id="describe" icon={Document} />
        <Card items={items} id="ask" icon={Question} />
        <TriageCard items={items} />
      </ul>
    </Section>
  );
}
