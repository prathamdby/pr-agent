import * as stylex from "@stylexjs/stylex";
import { ButtonLink } from "@/components/button";
import { CopyButton } from "@/components/copy-button";
import { ArrowUpRight, ChevronRight, Star } from "@/components/icons";
import { PrWindow } from "@/components/pr-window";
import { ClaudeMark, GeminiMark, OpenAiMark } from "@/components/provider-logos";
import { renderSetupPrompt } from "@/lib/agentResources";
import { HERO_CTA_NOTE, HERO_HEADING, HERO_HEADING_PILL, HERO_SUPPORT } from "@/lib/heroContent";
import { REPO_URL, SITE_ORIGIN } from "@/lib/site";
import { shared } from "@/styles/shared";
import { shadows } from "../styles/shadows.stylex";
import { cx, sx } from "@/lib/ui";

const styles = stylex.create({
  inner: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    paddingTop: {
      default: "var(--spacing-inset-xl)",
      "@media (min-width: 40rem)": "var(--spacing-section-sm)",
    },
    textAlign: "center",
  },
  rise: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    animationName: {
      "@media (prefers-reduced-motion: no-preference)": "rise",
    },
    animationDuration: {
      "@media (prefers-reduced-motion: no-preference)": "560ms",
    },
    animationTimingFunction: {
      "@media (prefers-reduced-motion: no-preference)": "var(--ease-out-quart)",
    },
    animationFillMode: {
      "@media (prefers-reduced-motion: no-preference)": "both",
    },
  },
  rise60: {
    display: "flex",
    width: "100%",
    flexDirection: "column",
    alignItems: "center",
    animationName: {
      "@media (prefers-reduced-motion: no-preference)": "rise",
    },
    animationDuration: {
      "@media (prefers-reduced-motion: no-preference)": "560ms",
    },
    animationTimingFunction: {
      "@media (prefers-reduced-motion: no-preference)": "var(--ease-out-quart)",
    },
    animationFillMode: {
      "@media (prefers-reduced-motion: no-preference)": "both",
    },
    animationDelay: {
      "@media (prefers-reduced-motion: no-preference)": "60ms",
    },
  },
  rise120: {
    position: "relative",
    marginTop: {
      default: "var(--spacing-region)",
      "@media (min-width: 40rem)": "var(--spacing-section-sm)",
    },
    height: {
      default: "23.75rem",
      "@media (min-width: 40rem)": "27.5rem",
      "@media (min-width: 64rem)": "31.25rem",
    },
    width: "100%",
    textAlign: "left",
    animationName: {
      "@media (prefers-reduced-motion: no-preference)": "rise",
    },
    animationDuration: {
      "@media (prefers-reduced-motion: no-preference)": "560ms",
    },
    animationTimingFunction: {
      "@media (prefers-reduced-motion: no-preference)": "var(--ease-out-quart)",
    },
    animationFillMode: {
      "@media (prefers-reduced-motion: no-preference)": "both",
    },
    animationDelay: {
      "@media (prefers-reduced-motion: no-preference)": "120ms",
    },
  },
  marks: {
    display: "flex",
    alignItems: "center",
    gap: "var(--spacing-hair)",
    color: "var(--color-text-secondary)",
  },
  mark: {
    width: "0.875rem",
    height: "0.875rem",
  },
  starLink: {
    display: "inline-flex",
    alignItems: "center",
    height: "2rem",
    gap: "var(--spacing-inline)",
    borderRadius: "9999px",
    backgroundColor: "var(--color-surface)",
    paddingRight: "var(--spacing-related)",
    paddingLeft: "var(--spacing-inline)",
    fontSize: "var(--text-label)",
    whiteSpace: "nowrap",
    color: {
      default: "var(--color-text-secondary)",
      "@media (hover: hover)": {
        default: "var(--color-text-secondary)",
        ":hover": "var(--color-text)",
      },
    },
    boxShadow: shadows.soft,
    transitionProperty: {
      default: "color, scale",
      "@media (prefers-reduced-motion: reduce)": "none",
    },
    transitionDuration: {
      default: "150ms",
      ":active": "100ms",
    },
    transitionTimingFunction: "var(--ease-out-quart)",
    scale: {
      default: "none",
      ":active": "0.97",
    },
  },
  starBadge: {
    display: "grid",
    placeItems: "center",
    width: "1.25rem",
    height: "1.25rem",
    borderRadius: "9999px",
    backgroundColor: "var(--color-accent-soft)",
    color: "var(--color-accent-text)",
  },
  starIcon: {
    width: "0.75rem",
    height: "0.75rem",
  },
  arrowIcon: {
    width: "0.875rem",
    height: "0.875rem",
    color: "var(--color-text-tertiary)",
  },
  heading: {
    marginTop: "var(--spacing-cluster)",
    maxWidth: {
      default: "18.75rem",
      "@media (min-width: 40rem)": "61.25rem",
    },
    fontSize: "clamp(2.5rem, 5.6vw, 4.75rem)",
    fontWeight: "var(--font-weight-display)",
    lineHeight: "var(--leading-display)",
    letterSpacing: "var(--tracking-display)",
    color: "var(--color-text)",
  },
  wordPill: {
    marginInline: {
      "@media (width < 40rem)": "auto",
    },
    marginBlock: {
      "@media (width < 40rem)": "var(--spacing-related)",
    },
    display: {
      "@media (width < 40rem)": "flex",
    },
    width: {
      "@media (width < 40rem)": "fit-content",
    },
    boxShadow: shadows.soft,
  },
  pillAvatar: {
    backgroundColor: "var(--color-surface)",
    boxShadow: shadows.soft,
  },
  pillImage: {
    outline: "none",
  },
  support: {
    marginTop: "var(--spacing-cluster)",
    maxWidth: "38.75rem",
    fontSize: {
      default: "1rem",
      "@media (min-width: 40rem)": "1.125rem",
    },
    lineHeight: "var(--leading-support)",
    color: "var(--color-text-secondary)",
  },
  actions: {
    marginTop: "var(--spacing-block)",
    display: {
      default: "grid",
      "@media (min-width: 40rem)": "flex",
    },
    width: {
      default: "100%",
      "@media (min-width: 40rem)": "auto",
    },
    justifyContent: {
      "@media (min-width: 40rem)": "center",
    },
    gap: "var(--spacing-related)",
  },
  note: {
    marginTop: "var(--spacing-group)",
    fontSize: "var(--text-label)",
    color: "var(--color-text-tertiary)",
  },
  stage: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    marginInline: "auto",
    maxWidth: "55rem",
  },
  iconSm: {
    width: "1rem",
    height: "1rem",
  },
  pillWord: {
    alignSelf: "baseline",
  },
});

function AssistantMarks() {
  return (
    <span className={sx(styles.marks)} aria-hidden="true">
      <OpenAiMark className={sx(styles.mark)} />
      <ClaudeMark className={sx(styles.mark)} />
      <GeminiMark className={sx(styles.mark)} />
    </span>
  );
}

export function Hero() {
  const heading = HERO_HEADING;
  const pill = HERO_HEADING_PILL;
  const support = HERO_SUPPORT;
  const note = HERO_CTA_NOTE;
  const separator = ": ";
  const split = heading.indexOf(separator);
  const brand = heading.slice(0, split);
  const tagline = heading.slice(split + separator.length);
  const pillAt = tagline.indexOf(pill);
  const lead = tagline.slice(0, pillAt).trimEnd();
  const tail = tagline.slice(pillAt + pill.length).trimStart();
  const setupPrompt = renderSetupPrompt(SITE_ORIGIN);
  return (
    <section aria-labelledby="hero-heading" className="sky-rise">
      <div className={cx("container-x", sx(styles.inner))}>
        <div className={sx(styles.rise)}>
          <a
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={sx(styles.starLink)}
          >
            <span className={sx(styles.starBadge)}>
              <Star className={sx(styles.starIcon)} />
            </span>
            Star PR Agent on GitHub
            <ArrowUpRight className={sx(styles.arrowIcon)} />
          </a>
          <h1 id="hero-heading" className={sx(styles.heading)}>
            <span className={sx(shared.srOnly)}>{brand}: </span>
            <span>{lead}</span>{" "}
            <span className={cx("word-pill sky-tint", sx(styles.wordPill))}>
              <span className={cx("word-pill-avatar", sx(styles.pillAvatar))}>
                <img
                  src="/logo.png"
                  alt=""
                  width={48}
                  height={48}
                  className={sx(styles.pillImage)}
                />
              </span>
              <span className={sx(styles.pillWord)}>{pill}</span>
            </span>{" "}
            {tail}
          </h1>
        </div>

        <div className={sx(styles.rise60)}>
          <p className={sx(styles.support)}>{support}</p>
          <div className={sx(styles.actions)}>
            <ButtonLink
              href="#usage"
              className="btn-sheen"
              trailingIcon={<ChevronRight className={sx(styles.iconSm)} />}
            >
              Deploy yourself
            </ButtonLink>
            <CopyButton
              text={setupPrompt}
              label="Copy prompt"
              variant="secondary"
              iconAfter
              prefix={<AssistantMarks />}
            />
          </div>
          <p className={sx(styles.note)}>{note}</p>
        </div>

        <div className={sx(styles.rise120)}>
          <div className={sx(styles.stage)}>
            <PrWindow />
          </div>
        </div>
      </div>
    </section>
  );
}
