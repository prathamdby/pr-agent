import * as stylex from "@stylexjs/stylex";
import { ButtonLink } from "@/components/button";
import { ArrowUpRight } from "@/components/icons";
import { Comment, Gauge, PullRequest, Scan, Server } from "@/components/icons-deferred";
import { Section, SectionTitle } from "@/components/section";
import { useSuspenseQuery } from "@tanstack/react-query";
import { featuresQuery } from "@/lib/queries";
import { DOCS_URL } from "@/lib/site";
import { cx, sx } from "@/lib/ui";
import { shadows } from "../styles/shadows.stylex";

const STEP_ICONS = [Server, PullRequest, Scan, Comment, Gauge] as const;

const styles = stylex.create({
  layout: {
    display: "grid",
    gap: {
      default: "var(--spacing-region)",
      "@media (min-width: 64rem)": "var(--spacing-section-md)",
    },
    gridTemplateColumns: {
      "@media (min-width: 64rem)": "minmax(0, 5fr) minmax(0, 7fr)",
    },
  },
  aside: {
    position: {
      "@media (min-width: 64rem)": "sticky",
    },
    top: {
      "@media (min-width: 64rem)": "var(--spacing-section-xl)",
    },
    alignSelf: {
      "@media (min-width: 64rem)": "flex-start",
    },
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
  action: {
    marginTop: "var(--spacing-block)",
  },
  icon: {
    width: "1.25rem",
    height: "1.25rem",
  },
  linkIcon: {
    width: "1rem",
    height: "1rem",
    color: "var(--color-text-tertiary)",
  },
  list: {
    listStyle: "none",
    margin: 0,
    padding: 0,
  },
  item: {
    position: "relative",
    display: "grid",
    gridTemplateColumns: "3rem minmax(0, 1fr)",
    columnGap: {
      default: "var(--spacing-group)",
      "@media (min-width: 40rem)": "var(--spacing-cluster)",
    },
  },
  itemSpaced: {
    paddingBottom: "var(--spacing-inset-xl)",
  },
  rail: {
    pointerEvents: "none",
    position: "absolute",
    top: "var(--spacing-region)",
    bottom: 0,
    left: "var(--spacing-cluster)",
    width: "1px",
    transform: "translateX(-50%)",
    backgroundColor: "var(--color-line)",
  },
  stepBadge: {
    display: "grid",
    placeItems: "center",
    width: "3rem",
    height: "3rem",
    borderRadius: "9999px",
    color: "var(--color-accent-text)",
    boxShadow: shadows.soft,
  },
  content: {
    minWidth: 0,
    paddingTop: "var(--spacing-hair)",
  },
  stepLabel: {
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    fontWeight: "var(--font-weight-pill)",
    letterSpacing: "var(--tracking-pill)",
    color: "var(--color-text-tertiary)",
  },
  title: {
    marginTop: "var(--spacing-hair)",
    fontSize: {
      default: "1.125rem",
      "@media (min-width: 40rem)": "1.25rem",
    },
    lineHeight: "1.375",
    fontWeight: "var(--font-weight-title)",
    color: "var(--color-text)",
  },
  detail: {
    marginTop: "var(--spacing-inline)",
    fontSize: "var(--text-ui)",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
  cue: {
    marginTop: "var(--spacing-group)",
    display: "inline-flex",
    maxWidth: "100%",
    alignItems: "center",
    fontFamily: "var(--font-mono)",
    color: "var(--color-text-secondary)",
  },
});

export function Features() {
  const features = useSuspenseQuery(featuresQuery).data;
  return (
    <Section id="features" labelledBy="features-heading">
      <div className={sx(styles.layout)}>
        <div className={sx(styles.aside)}>
          <SectionTitle id="features-heading" eyebrow="How it works">
            How a pull request gets its first pass
          </SectionTitle>
          <p className={sx(styles.description)}>
            One deploy. After that, every pull request follows the same path inside GitHub. No extra
            dashboard, no per-seat bill from PR Agent.
          </p>
          <div className={sx(styles.action)}>
            <ButtonLink
              href={DOCS_URL}
              external
              variant="secondary"
              trailingIcon={<ArrowUpRight className={sx(styles.linkIcon)} />}
            >
              Read the install guide
            </ButtonLink>
          </div>
        </div>

        <ol className={sx(styles.list)}>
          {features.map((feature, index) => {
            const Icon = STEP_ICONS[index % STEP_ICONS.length] ?? Server;
            const last = index === features.length - 1;
            return (
              <li key={feature.title} className={sx(styles.item, last ? null : styles.itemSpaced)}>
                {last ? null : <span aria-hidden="true" className={sx(styles.rail)} />}
                <span className={cx("sky-tint", sx(styles.stepBadge))}>
                  <Icon className={sx(styles.icon)} />
                </span>
                <div className={sx(styles.content)}>
                  <p className={cx("tabular", sx(styles.stepLabel))}>Step {index + 1}</p>
                  <h3 className={sx(styles.title)}>{feature.title}</h3>
                  <p className={sx(styles.detail)}>{feature.detail}</p>
                  <p className={cx("chip", sx(styles.cue))}>{feature.cue}</p>
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </Section>
  );
}
