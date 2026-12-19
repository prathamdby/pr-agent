import type { ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { shared } from "@/styles/shared";
import { shadows } from "../styles/shadows.stylex";
import { cx, sx } from "@/lib/ui";

type SectionProps = {
  readonly id: string;
  readonly labelledBy: string;
  readonly className?: string;
  readonly children: ReactNode;
};

const styles = stylex.create({
  section: {
    paddingBlock: {
      default: "var(--spacing-section-sm)",
      "@media (min-width: 40rem)": "var(--spacing-section-md)",
      "@media (min-width: 64rem)": "var(--spacing-section-lg)",
    },
  },
  eyebrow: {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--spacing-inline)",
    rotate: "-2deg",
    borderRadius: "9999px",
    paddingBlock: "var(--spacing-hair)",
    paddingRight: "var(--spacing-related)",
    paddingLeft: "var(--spacing-inline)",
    fontSize: "var(--text-label)",
    fontWeight: "var(--font-weight-title)",
    letterSpacing: "var(--tracking-label)",
    whiteSpace: "nowrap",
    color: "var(--color-accent-text)",
    boxShadow: shadows.soft,
  },
  eyebrowMark: {
    height: "0.375rem",
    width: "0.875rem",
    borderRadius: "9999px",
    backgroundColor: "var(--color-accent-solid)",
  },
  title: {
    marginTop: "var(--spacing-group)",
    fontSize: "clamp(1.875rem, 3.4vw, 2.625rem)",
    fontWeight: "var(--font-weight-display)",
    lineHeight: "1.12",
    letterSpacing: "-0.025em",
    color: "var(--color-text)",
  },
  heading: {
    display: "flex",
    flexDirection: {
      default: "column",
      "@media (min-width: 48rem)": "row",
    },
    alignItems: {
      "@media (min-width: 48rem)": "flex-end",
    },
    justifyContent: {
      "@media (min-width: 48rem)": "space-between",
    },
    gap: {
      default: "var(--spacing-cluster)",
      "@media (min-width: 48rem)": "var(--spacing-region)",
    },
  },
  headingCopy: {
    maxWidth: "42rem",
  },
  description: {
    marginTop: "var(--spacing-related)",
    maxWidth: "58ch",
    fontSize: {
      default: "1rem",
      "@media (min-width: 40rem)": "var(--text-lead)",
    },
    lineHeight: "var(--leading-description)",
    color: "var(--color-text-secondary)",
  },
  action: {
    flexShrink: 0,
  },
});

export function Section({ id, labelledBy, className, children }: SectionProps) {
  return (
    <section aria-labelledby={labelledBy} className={cx(sx(styles.section), className)}>
      <div id={id} className={cx("container-x", sx(shared.scrollMtPageSm))}>
        {children}
      </div>
    </section>
  );
}

export function Eyebrow({ children }: { readonly children: ReactNode }) {
  return (
    <p className={cx("tabular sky-tint", sx(styles.eyebrow))}>
      <span aria-hidden="true" className={sx(styles.eyebrowMark)} />
      {children}
    </p>
  );
}

type SectionTitleProps = {
  readonly id: string;
  readonly eyebrow: string;
  readonly figure?: ReactNode;
  readonly children: ReactNode;
};

export function SectionTitle({ id, eyebrow, figure, children }: SectionTitleProps) {
  return (
    <>
      <Eyebrow>{eyebrow}</Eyebrow>
      {figure}
      <h2 id={id} className={sx(styles.title)}>
        {children}
      </h2>
    </>
  );
}

type SectionHeadingProps = {
  readonly id: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
};

export function SectionHeading({ id, eyebrow, title, description, action }: SectionHeadingProps) {
  return (
    <div className={sx(styles.heading)}>
      <div className={sx(styles.headingCopy)}>
        <SectionTitle id={id} eyebrow={eyebrow}>
          {title}
        </SectionTitle>
        {description ? <p className={sx(styles.description)}>{description}</p> : null}
      </div>
      {action ? <div className={sx(styles.action)}>{action}</div> : null}
    </div>
  );
}
