import * as stylex from "@stylexjs/stylex";
import { ButtonLink } from "@/components/button";
import { ArrowUpRight } from "@/components/icons";
import { Plus } from "@/components/icons-deferred";
import { Section, SectionTitle } from "@/components/section";
import { useSuspenseQuery } from "@tanstack/react-query";
import { faqQuery } from "@/lib/queries";
import { REPO_URL } from "@/lib/site";
import { cx, sx } from "@/lib/ui";

const ISSUES_URL = `${REPO_URL}/issues`;

const styles = stylex.create({
  layout: {
    display: "grid",
    gap: {
      default: "var(--spacing-inset-xl)",
      "@media (min-width: 64rem)": "var(--spacing-section-sm)",
    },
    gridTemplateColumns: {
      "@media (min-width: 64rem)": "minmax(0, 4fr) minmax(0, 8fr)",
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
    maxWidth: "40ch",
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
  actionIcon: {
    width: "1rem",
    height: "1rem",
  },
  card: {
    paddingInline: "var(--spacing-inset-md)",
  },
  details: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
  },
  summary: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "var(--spacing-group)",
    paddingBlock: {
      default: "var(--spacing-group)",
      "@media (min-width: 40rem)": "var(--spacing-inset-md)",
    },
    fontSize: "var(--text-ui)",
    fontWeight: "var(--font-weight-heading)",
    color: "var(--color-text)",
  },
  question: {
    fontWeight: "var(--font-weight-heading)",
  },
  plus: {
    display: "grid",
    placeItems: "center",
    width: "2rem",
    height: "2rem",
    flexShrink: 0,
    borderRadius: "9999px",
    color: "var(--color-text-tertiary)",
    transitionProperty: "color, background-color",
    transitionDuration: "150ms",
    transitionTimingFunction: "cubic-bezier(0.4, 0, 0.2, 1)",
  },
  plusIcon: {
    width: "1rem",
    height: "1rem",
  },
  answer: {
    maxWidth: "52ch",
    paddingBottom: {
      default: "var(--spacing-group)",
      "@media (min-width: 40rem)": "var(--spacing-inset-md)",
    },
    fontSize: "var(--text-ui)",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
});

export function Faq() {
  const faqItems = useSuspenseQuery(faqQuery).data;
  return (
    <Section id="faq" labelledBy="faq-heading">
      <div className={sx(styles.layout)}>
        <div className={sx(styles.aside)}>
          <SectionTitle id="faq-heading" eyebrow="FAQ">
            Questions teams ask before they deploy
          </SectionTitle>
          <p className={sx(styles.description)}>
            Find your starting point here. If your question is missing, open an issue and it gets
            answered in the repository.
          </p>
          <div className={sx(styles.action)}>
            <ButtonLink
              href={ISSUES_URL}
              external
              trailingIcon={<ArrowUpRight className={sx(styles.actionIcon)} />}
            >
              Open an issue
            </ButtonLink>
          </div>
        </div>

        <div className={cx("card", sx(styles.card))}>
          {faqItems.map((item, index) => (
            <details
              key={item.question}
              name="faq"
              open={index === 0}
              className={cx(
                "disclosure",
                sx(index === faqItems.length - 1 ? null : styles.details),
              )}
            >
              <summary className={sx(styles.summary)}>
                <h3 className={sx(styles.question)}>{item.question}</h3>
                <span aria-hidden="true" className={cx("disclosure-plus", sx(styles.plus))}>
                  <Plus className={cx("disclosure-icon", sx(styles.plusIcon))} />
                </span>
              </summary>
              <p className={sx(styles.answer)}>{item.answer}</p>
            </details>
          ))}
        </div>
      </div>
    </Section>
  );
}
