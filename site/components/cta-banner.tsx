import * as stylex from "@stylexjs/stylex";
import { CopyButton } from "@/components/copy-button";
import { TruncatedText } from "@/components/truncated-text";
import { REPO_URL } from "@/lib/site";
import { cx, sx } from "@/lib/ui";
import { shadows } from "../styles/shadows.stylex";
import { shared } from "@/styles/shared";

const CLONE_COMMAND = `git clone ${REPO_URL}`;

const styles = stylex.create({
  section: {
    paddingTop: {
      default: "var(--spacing-section-sm)",
      "@media (min-width: 40rem)": "var(--spacing-section-xl)",
    },
    paddingBottom: {
      default: "var(--spacing-block)",
      "@media (min-width: 40rem)": "var(--spacing-section-sm)",
    },
    textAlign: "center",
  },
  heading: {
    fontSize: "clamp(2.375rem, 4.8vw, 4rem)",
    fontWeight: "var(--font-weight-display)",
    lineHeight: "var(--leading-display)",
    letterSpacing: "var(--tracking-display)",
    color: "var(--color-text)",
  },
  wordPill: {
    overflow: "visible",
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
  avatar: {
    backgroundColor: "var(--color-surface)",
    boxShadow: shadows.soft,
  },
  avatarImage: {
    outline: "none",
  },
  pillWord: {
    alignSelf: "baseline",
  },
  support: {
    marginInline: "auto",
    marginTop: "var(--spacing-group)",
    maxWidth: "46ch",
    fontSize: {
      default: "1rem",
      "@media (min-width: 40rem)": "1.125rem",
    },
    lineHeight: "var(--leading-support)",
    color: "var(--color-text-secondary)",
  },
  card: {
    marginInline: "auto",
    marginTop: {
      default: "var(--spacing-cluster)",
      "@media (min-width: 40rem)": "var(--spacing-block)",
    },
    display: "flex",
    maxWidth: "100%",
    flexDirection: {
      default: "column",
      "@media (min-width: 40rem)": "row",
    },
    alignItems: {
      "@media (min-width: 40rem)": "center",
    },
    gap: "var(--spacing-inline)",
    width: {
      "@media (min-width: 40rem)": "fit-content",
    },
    padding: "var(--spacing-inset-xs)",
  },
  command: {
    minWidth: 0,
    overflow: "hidden",
    paddingLeft: "var(--spacing-related)",
    paddingRight: {
      default: "var(--spacing-related)",
      "@media (min-width: 40rem)": "var(--spacing-inline)",
    },
    paddingTop: {
      default: "var(--spacing-related)",
      "@media (min-width: 40rem)": 0,
    },
    paddingBottom: {
      default: "var(--spacing-inline)",
      "@media (min-width: 40rem)": 0,
    },
    textAlign: "left",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-detail)",
    whiteSpace: "nowrap",
    color: "var(--color-text-secondary)",
    maskImage: {
      default: "linear-gradient(to right, black 80%, transparent 100%)",
      "@media (min-width: 40rem)": "none",
    },
    textOverflow: {
      "@media (min-width: 40rem)": "ellipsis",
    },
  },
  copy: {
    display: "grid",
  },
});

export function CtaBanner() {
  return (
    <section aria-labelledby="cta-heading" className={cx("sky-fold-lead", sx(styles.section))}>
      <div className="container-x">
        <h2 id="cta-heading" className={sx(styles.heading)}>
          Run the{" "}
          <span className={cx("word-pill wash", sx(styles.wordPill))}>
            <span className={cx("word-pill-avatar", sx(styles.avatar))}>
              <img
                src="/logo.png"
                alt=""
                width={40}
                height={40}
                className={sx(styles.avatarImage)}
              />
            </span>
            <span className={sx(styles.pillWord)}>reviewer</span>
          </span>{" "}
          yourself
        </h2>
        <p className={sx(styles.support)}>
          Clone the repository, fill one env file, and start the stack with Compose. The first
          review lands on your next pull request.
        </p>
        <div className={cx("card", sx(styles.card))}>
          <TruncatedText as="code" className={cx(sx(shared.truncate), sx(styles.command))}>
            {CLONE_COMMAND}
          </TruncatedText>
          <div className={sx(styles.copy)}>
            <CopyButton text={CLONE_COMMAND} label="Copy command" variant="primary" />
          </div>
        </div>
      </div>
    </section>
  );
}
