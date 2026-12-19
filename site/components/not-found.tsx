import * as stylex from "@stylexjs/stylex";
import { ButtonLink } from "@/components/button";
import { Footer } from "@/components/footer";
import { Header } from "@/components/header";
import { ArrowUpRight, ChevronRight } from "@/components/icons";
import { Eyebrow } from "@/components/section";
import { AGENT_RESOURCES } from "@/lib/agentResources";
import { REPO_URL } from "@/lib/site";
import { cx, sx } from "@/lib/ui";
import { shared } from "@/styles/shared";

const styles = stylex.create({
  main: {
    paddingBlock: {
      default: "var(--spacing-section-sm)",
      "@media (min-width: 40rem)": "var(--spacing-section-lg)",
    },
  },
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
  title: {
    marginTop: "var(--spacing-group)",
    fontSize: "clamp(2rem, 4vw, 3rem)",
    fontWeight: "var(--font-weight-display)",
    lineHeight: "var(--leading-display)",
    letterSpacing: "var(--tracking-display)",
    color: "var(--color-text)",
  },
  description: {
    marginTop: "var(--spacing-related)",
    maxWidth: "46ch",
    fontSize: {
      default: "1rem",
      "@media (min-width: 40rem)": "var(--text-lead)",
    },
    lineHeight: "var(--leading-description)",
    color: "var(--color-text-secondary)",
  },
  actions: {
    marginTop: "var(--spacing-block)",
    display: "flex",
    flexWrap: "wrap",
    gap: "var(--spacing-related)",
  },
  icon16: {
    width: "1rem",
    height: "1rem",
  },
  icon16Tertiary: {
    width: "1rem",
    height: "1rem",
    color: "var(--color-text-tertiary)",
  },
  list: {
    paddingInline: "var(--spacing-inset-md)",
    listStyle: "none",
  },
  row: {
    display: "flex",
    flexDirection: {
      default: "column",
      "@media (min-width: 40rem)": "row",
    },
    alignItems: {
      "@media (min-width: 40rem)": "baseline",
    },
    gap: {
      default: "var(--spacing-hair)",
      "@media (min-width: 40rem)": "var(--spacing-cluster)",
    },
    paddingBlock: "var(--spacing-group)",
  },
  rowDivider: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
  },
  resourceLink: {
    flexShrink: 0,
    borderRadius: "var(--radius-xs)",
    fontFamily: "var(--font-mono)",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-detail)",
    color: {
      default: "var(--color-accent-text)",
      "@media (hover: hover)": {
        default: "var(--color-accent-text)",
        ":hover": "var(--color-text)",
      },
    },
    transitionProperty: "color",
    transitionDuration: "150ms",
    transitionTimingFunction: "cubic-bezier(0.4, 0, 0.2, 1)",
    width: {
      "@media (min-width: 40rem)": "10rem",
    },
  },
  resourceDescription: {
    fontSize: "0.875rem",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
});

export function NotFound() {
  return (
    <>
      <Header />
      <main id="main-content" className={cx("container-x", sx(styles.main))}>
        <div className={sx(styles.layout)}>
          <div>
            <Eyebrow>404</Eyebrow>
            <h1 className={sx(styles.title)}>This page does not exist</h1>
            <p className={sx(styles.description)}>
              The PR Agent site is one landing page plus a few machine-readable files. Everything it
              publishes is listed here.
            </p>
            <div className={sx(styles.actions)}>
              <ButtonLink href="/" trailingIcon={<ChevronRight className={sx(styles.icon16)} />}>
                Go to the landing page
              </ButtonLink>
              <ButtonLink
                href={REPO_URL}
                external
                variant="secondary"
                trailingIcon={<ArrowUpRight className={sx(styles.icon16Tertiary)} />}
              >
                Open the repository
              </ButtonLink>
            </div>
          </div>

          <ul className={cx("card", sx(styles.list))}>
            {AGENT_RESOURCES.map((resource, index) => (
              <li
                key={resource.path}
                className={sx(
                  styles.row,
                  index === AGENT_RESOURCES.length - 1 ? null : styles.rowDivider,
                )}
              >
                <a
                  href={resource.path}
                  className={cx("hit-area", sx(shared.wrapAnywhere), sx(styles.resourceLink))}
                >
                  {resource.path}
                </a>
                <span className={sx(styles.resourceDescription)}>{resource.description}</span>
              </li>
            ))}
          </ul>
        </div>
      </main>
      <Footer />
    </>
  );
}
