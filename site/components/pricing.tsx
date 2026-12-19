import type { ComponentType } from "react";
import * as stylex from "@stylexjs/stylex";
import { Server, Shield, Wallet } from "@/components/icons-deferred";
import { SectionTitle } from "@/components/section";
import { useSuspenseQuery } from "@tanstack/react-query";
import { pricingQuery } from "@/lib/queries";
import { cx, sx } from "@/lib/ui";
import { shadows } from "../styles/shadows.stylex";
import { shared } from "@/styles/shared";

type IconComponent = ComponentType<{ readonly className?: string }>;

const PLAN_ICONS: readonly IconComponent[] = [Wallet, Server, Shield];

const styles = stylex.create({
  section: {
    paddingBlock: {
      default: "var(--spacing-section-md)",
      "@media (min-width: 40rem)": "var(--spacing-section-lg)",
      "@media (min-width: 64rem)": "var(--spacing-section-2xl)",
    },
  },
  center: {
    marginInline: "auto",
    display: "flex",
    maxWidth: "42rem",
    flexDirection: "column",
    alignItems: "center",
    textAlign: "center",
  },
  figure: {
    marginTop: "var(--spacing-cluster)",
    marginBottom: "var(--spacing-inline)",
  },
  description: {
    marginTop: "var(--spacing-related)",
    maxWidth: "52ch",
    fontSize: {
      default: "1rem",
      "@media (min-width: 40rem)": "var(--text-lead)",
    },
    lineHeight: "var(--leading-description)",
    color: "var(--color-text-secondary)",
  },
  list: {
    marginTop: {
      default: "var(--spacing-block)",
      "@media (min-width: 40rem)": "var(--spacing-region)",
    },
    display: "grid",
    gap: "var(--spacing-cluster)",
    gridTemplateColumns: {
      "@media (min-width: 48rem)": "repeat(3, minmax(0, 1fr))",
    },
    listStyle: "none",
    padding: 0,
  },
  card: {
    display: "flex",
    flexDirection: "column",
    borderRadius: "var(--radius-xl)",
    backgroundColor: "var(--color-surface)",
    padding: "var(--spacing-inset-xs)",
    boxShadow: shadows.card,
  },
  art: {
    display: "flex",
    aspectRatio: "4 / 3",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: "var(--spacing-group)",
    borderRadius: "var(--radius-md)",
    boxShadow: shadows.soft,
  },
  artIcon: {
    display: "grid",
    placeItems: "center",
    width: "5rem",
    height: "5rem",
    borderRadius: "var(--radius-md)",
    backgroundColor: "var(--color-surface)",
    color: "var(--color-accent-text)",
    boxShadow: shadows.card,
  },
  artIconGlyph: {
    width: "2.25rem",
    height: "2.25rem",
  },
  price: {
    borderRadius: "9999px",
    backgroundColor: "var(--color-surface)",
    paddingInline: "var(--spacing-related)",
    paddingBlock: "var(--spacing-hair)",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    fontWeight: 500,
    whiteSpace: "nowrap",
    color: "var(--color-accent-text)",
    boxShadow: shadows.soft,
  },
  copy: {
    flex: 1,
    paddingInline: "var(--spacing-inset-sm)",
  },
  copyNormal: {
    paddingTop: "var(--spacing-inset-sm)",
    paddingBottom: "var(--spacing-related)",
  },
  copyFlipped: {
    order: -9999,
    paddingTop: "var(--spacing-related)",
    paddingBottom: "var(--spacing-inset-sm)",
  },
  title: {
    fontSize: "var(--text-lead)",
    lineHeight: "1.375",
    fontWeight: "var(--font-weight-title)",
    letterSpacing: "var(--tracking-title)",
    color: "var(--color-text)",
  },
  detail: {
    marginTop: "var(--spacing-inline)",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
});

export function Pricing() {
  const plans = useSuspenseQuery(pricingQuery).data;
  return (
    <section aria-labelledby="pricing-heading" className={cx("sky-band", sx(styles.section))}>
      <div id="pricing" className={cx("container-x", sx(shared.scrollMtPageSm))}>
        <div className={sx(styles.center)}>
          <SectionTitle
            id="pricing-heading"
            eyebrow="Pricing"
            figure={<p className={cx("figure-sky tabular", sx(styles.figure))}>$0</p>}
          >
            No per-seat fee, ever
          </SectionTitle>
          <p className={sx(styles.description)}>
            Know the cost before you connect GitHub or add an AI provider.
          </p>
        </div>

        <ul className={sx(styles.list)}>
          {plans.map((plan, index) => {
            const Icon = PLAN_ICONS[index % PLAN_ICONS.length] ?? Wallet;
            const flipped = index % 2 === 1;
            return (
              <li key={plan.title} className={sx(styles.card)}>
                <div className={cx("wash wash-clouds", sx(styles.art))}>
                  <span aria-hidden="true" className={sx(styles.artIcon)}>
                    <Icon className={sx(styles.artIconGlyph)} />
                  </span>
                  <span className={cx("tabular", sx(styles.price))}>{plan.price}</span>
                </div>
                <div className={sx(styles.copy, flipped ? styles.copyFlipped : styles.copyNormal)}>
                  <h3 className={sx(styles.title)}>{plan.title}</h3>
                  <p className={sx(styles.detail)}>{plan.detail}</p>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
