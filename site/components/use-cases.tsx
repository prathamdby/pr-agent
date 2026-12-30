import * as stylex from "@stylexjs/stylex";
import { ButtonLink } from "@/components/button";
import { AskReplyMock } from "@/components/github-output/ask-reply";
import { DescriptionBlockMock } from "@/components/github-output/description-block";
import { ReviewSummaryMock } from "@/components/github-output/review-summary";
import { VerificationReportMock } from "@/components/github-output/verification-report";
import { ArrowUpRight } from "@/components/icons";
import { Section, SectionHeading } from "@/components/section";
import { REPO_URL } from "@/lib/site";
import { cx, sx } from "@/lib/ui";
import { shared } from "@/styles/shared";

type CaseKind = "review" | "describe" | "ask" | "verify";

type UseCase = {
  readonly kind: CaseKind;
  readonly command: string;
  readonly tab: string;
  readonly title: string;
  readonly description: string;
  readonly bullets: readonly string[];
};

const FEATURES_DOC_URL = `${REPO_URL}/blob/main/docs/features.md`;

const CASES: readonly UseCase[] = [
  {
    kind: "review",
    command: "/review",
    tab: "Review",
    title: "Findings on the lines that changed",
    description:
      "Four specialists read the branch and the diff for correctness, security, quality, and tests. One orchestrator decides what is worth posting.",
    bullets: [
      "Comments land next to the changed lines, with a summary in the conversation",
      "Runs on opening or approval, depending on your settings, or when you comment /review on an open pull request",
      "P0–P2 findings fail the PR Agent Review check. P3 does not",
      "Docs-only pull requests take a lighter path instead of a full run",
    ],
  },
  {
    kind: "describe",
    command: "/describe",
    tab: "Describe",
    title: "A readable summary in the pull request body",
    description:
      "Turn a blank description into a type, summary bullets, a changes diagram, and a file walkthrough.",
    bullets: [
      "Runs when a pull request opens in auto mode, or when you comment /describe",
      "Sections: PR type, description, changes diagram, file walkthrough",
      "Optional title rewrite, controlled by FEATURE_TITLE_REWRITE",
      "Stop it from calling the model with FEATURE_DESCRIBE=off",
    ],
  },
  {
    kind: "ask",
    command: "/ask",
    tab: "Ask",
    title: "Answers in the same thread",
    description:
      "Ask about the code without leaving GitHub. Comment /ask followed by your question, or mention the App bot.",
    bullets: [
      "Comment /ask … on the pull request, or mention the App bot",
      "Replies land in the same thread as the question",
      "The prompt carries a read-only CI state block for the head",
      "Outbound redaction runs before anything is posted",
    ],
  },
  {
    kind: "verify",
    command: "/verify",
    tab: "Verify",
    title: "Recheck open findings after each push",
    description:
      "PR Agent checks each open finding thread against the latest commit and posts a verdict in that thread.",
    bullets: [
      "Runs after each push when FEATURE_VERIFICATION=auto, or when you comment /verify",
      "Marks a finding fixed only when a commit on the branch changes those lines",
      "Maintainers with write access close false positives with /dismiss <finding_id>",
      "Dismissed findings include a suggested .pr-agent/*.mdc rule",
    ],
  },
];

function CaseMock({ kind }: { readonly kind: CaseKind }) {
  switch (kind) {
    case "review":
      return <ReviewSummaryMock frame="window" />;
    case "describe":
      return <DescriptionBlockMock />;
    case "ask":
      return <AskReplyMock />;
    case "verify":
      return <VerificationReportMock />;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

const styles = stylex.create({
  shell: {
    marginTop: {
      default: "var(--spacing-block)",
      "@media (min-width: 40rem)": "var(--spacing-region)",
    },
  },
  tablist: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(2, minmax(0, 1fr))",
      "@media (min-width: 40rem)": "repeat(4, minmax(0, 1fr))",
    },
    gap: "var(--spacing-hair)",
  },
  tab: {
    height: "2.75rem",
    fontSize: "var(--text-ui)",
  },
  panel: {
    gap: "var(--spacing-inline)",
    height: {
      "@media (min-width: 64rem)": "39rem",
    },
    gridTemplateColumns: {
      "@media (min-width: 64rem)": "minmax(0, 9fr) minmax(0, 11fr)",
    },
    overflow: {
      "@media (min-width: 64rem)": "hidden",
    },
  },
  copy: {
    display: "flex",
    flexDirection: "column",
    padding: {
      default: "var(--spacing-inset-md)",
      "@media (min-width: 40rem)": "var(--spacing-inset-lg)",
      "@media (min-width: 64rem)": "var(--spacing-inset-xl)",
    },
  },
  command: {
    display: "inline-flex",
    width: "fit-content",
    borderRadius: "var(--radius-xs)",
    backgroundColor: "var(--color-accent-soft)",
    paddingInline: "var(--spacing-inline)",
    paddingBlock: "var(--spacing-hair)",
    fontFamily: "var(--font-mono)",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    fontWeight: 500,
    color: "var(--color-accent-text)",
  },
  title: {
    marginTop: "var(--spacing-group)",
    fontSize: "1.5rem",
    lineHeight: "var(--leading-panel)",
    fontWeight: "var(--font-weight-display)",
    letterSpacing: "-0.02em",
    color: "var(--color-text)",
  },
  description: {
    marginTop: "var(--spacing-related)",
    fontSize: "var(--text-ui)",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
  bullets: {
    marginTop: "var(--spacing-cluster)",
    listStyle: "none",
    padding: 0,
  },
  bullet: {
    display: "flex",
    alignItems: "flex-start",
    gap: "var(--spacing-related)",
    paddingBlock: "var(--spacing-related)",
    fontSize: "var(--text-ui)",
    lineHeight: "1.375",
    color: "var(--color-text)",
  },
  bulletDivider: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
  },
  bulletDot: {
    marginTop: "var(--spacing-inline)",
    width: "0.375rem",
    height: "0.375rem",
    flexShrink: 0,
    borderRadius: "9999px",
    backgroundColor: "var(--color-accent-solid)",
  },
  action: {
    marginTop: "auto",
    paddingTop: "var(--spacing-block)",
  },
  actionIcon: {
    width: "1rem",
    height: "1rem",
    color: "var(--color-text-tertiary)",
  },
  media: {
    padding: {
      default: "var(--spacing-inset-sm)",
      "@media (min-width: 40rem)": "var(--spacing-inset-md)",
      "@media (min-width: 64rem)": "var(--spacing-inset-lg)",
    },
  },
  mediaFrame: {
    height: {
      default: "24rem",
      "@media (min-width: 40rem)": "27rem",
      "@media (min-width: 64rem)": "auto",
    },
    position: {
      "@media (min-width: 64rem)": "absolute",
    },
    inset: {
      "@media (min-width: 64rem)": "var(--spacing-inset-lg)",
    },
    maskImage: "linear-gradient(to bottom, black 78%, transparent 100%)",
  },
  viewport: {
    height: "100%",
    overflowY: "auto",
    overscrollBehavior: "contain",
    borderRadius: "var(--radius-md)",
    outlineOffset: {
      ":focus-visible": "-3px",
    },
  },
});

export function UseCases() {
  return (
    <Section id="examples" labelledBy="examples-heading">
      <SectionHeading
        id="examples-heading"
        eyebrow="Use cases"
        title="One App. Every pull request covered."
        description="The same summary, description, ask, and verification formats PR Agent posts on a real pull request. Pick a command to see what lands."
      />

      <div role="group" aria-label="Output examples" className={cx("tabs-shell", sx(styles.shell))}>
        {CASES.map((item) => (
          <input
            key={`radio-${item.kind}`}
            type="radio"
            name="use-cases-tab"
            id={`use-cases-radio-${item.kind}`}
            value={item.kind}
            defaultChecked={item.kind === "review"}
            data-case={item.kind}
            className={cx("tabs-radio", sx(shared.srOnly))}
          />
        ))}

        <div className={cx("tabs-strip", sx(styles.tablist))}>
          {CASES.map((item) => (
            <label
              key={item.kind}
              htmlFor={`use-cases-radio-${item.kind}`}
              data-case={item.kind}
              className={cx("btn tabs-tab", sx(styles.tab))}
            >
              <span>{item.tab}</span>
            </label>
          ))}
        </div>

        {CASES.map((item) => (
          <div
            key={item.kind}
            id={`use-cases-panel-${item.kind}`}
            data-case={item.kind}
            className={cx("tabs-panel", sx(styles.panel))}
          >
            <div className={sx(styles.copy)}>
              <code className={sx(styles.command)}>{item.command}</code>
              <h3 className={sx(styles.title)}>{item.title}</h3>
              <p className={sx(styles.description)}>{item.description}</p>
              <ul className={sx(styles.bullets)}>
                {item.bullets.map((bullet, index) => (
                  <li
                    key={bullet}
                    className={cx(
                      "text-pretty",
                      sx(
                        styles.bullet,
                        index === item.bullets.length - 1 ? null : styles.bulletDivider,
                      ),
                    )}
                  >
                    <span aria-hidden="true" className={sx(styles.bulletDot)} />
                    {bullet}
                  </li>
                ))}
              </ul>
              <div className={sx(styles.action)}>
                <ButtonLink
                  href={FEATURES_DOC_URL}
                  external
                  variant="secondary"
                  trailingIcon={<ArrowUpRight className={sx(styles.actionIcon)} />}
                >
                  Read the feature docs
                </ButtonLink>
              </div>
            </div>

            <div className={cx("wash wash-clouds tabs-media", sx(styles.media))}>
              <div className={sx(styles.mediaFrame)}>
                <div
                  role="region"
                  aria-label={`${item.tab} example output`}
                  tabIndex={0}
                  className={cx("scrollbar-none", sx(styles.viewport))}
                >
                  <CaseMock kind={item.kind} />
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}
