import * as stylex from "@stylexjs/stylex";
import { ClaudeMark, GeminiMark, OpenAiMark } from "@/components/provider-logos";
import { DeepSeekMark, GrokMark, MoonshotMark } from "@/components/provider-logos-deferred";
import { sx } from "@/lib/ui";
import { shared } from "../styles/shared";

const PROVIDER_MARKS = [
  OpenAiMark,
  ClaudeMark,
  GeminiMark,
  DeepSeekMark,
  GrokMark,
  MoonshotMark,
] as const;

const styles = stylex.create({
  band: {
    display: "flex",
    flexDirection: {
      default: "column",
      "@media (min-width: 64rem)": "row",
    },
    alignItems: {
      "@media (min-width: 64rem)": "center",
    },
    gap: {
      default: "var(--spacing-cluster)",
      "@media (min-width: 64rem)": "var(--spacing-region)",
    },
    borderTopWidth: "1px",
    borderTopStyle: "solid",
    borderTopColor: "var(--color-line)",

    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",

    paddingBlock: "var(--spacing-block)",
  },
  copy: {
    maxWidth: "24rem",
    flexShrink: 0,
  },
  title: {
    fontSize: "0.875rem",
    lineHeight: "var(--leading-detail)",
    fontWeight: 500,
    color: "var(--color-text)",
  },
  description: {
    marginTop: "var(--spacing-hair)",
    fontSize: "var(--text-label)",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
  providers: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: "var(--spacing-block)",
    rowGap: "var(--spacing-group)",
    color: "var(--color-text-tertiary)",
    marginLeft: {
      "@media (min-width: 64rem)": "auto",
    },
  },
  providerItem: {
    display: "flex",
    alignItems: "center",
  },
  mark: {
    width: "1.5rem",
    height: "1.5rem",
  },
  more: {
    fontSize: "var(--text-label)",
  },
});

export function Providers() {
  const marks = PROVIDER_MARKS;
  return (
    <section
      id="providers"
      aria-labelledby="providers-heading"
      className={sx(shared.scrollMtPageSm)}
    >
      <div className="container-x">
        <div className={sx(styles.band)}>
          <div className={sx(styles.copy)}>
            <h2 id="providers-heading" className={sx(styles.title)}>
              Bring your own model keys
            </h2>
            <p className={sx(styles.description)}>
              Switch providers by changing one setting. Your GitHub workflow stays the same.
            </p>
          </div>
          <ul className={sx(styles.providers)} aria-label="Supported model providers">
            {marks.map((Mark) => (
              <li key={Mark.label} className={sx(styles.providerItem)}>
                <Mark className={sx(styles.mark)} />
              </li>
            ))}
            <li className={sx(styles.more)}>and more</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
