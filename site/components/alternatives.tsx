import * as stylex from "@stylexjs/stylex";
import { BrandLogo } from "@/components/brand-logos";
import { Check, X } from "@/components/icons";
import { Minus } from "@/components/icons-deferred";
import { Section, SectionHeading } from "@/components/section";
import { useSuspenseQuery } from "@tanstack/react-query";
import type { ComparisonMark } from "@/lib/content";
import { alternativesQuery } from "@/lib/queries";
import { PRODUCT_NAME } from "@/lib/seo";
import { cx, sx } from "@/lib/ui";
import { shared } from "@/styles/shared";

type AlternativesData = {
  readonly rows: ReturnType<typeof useAlternativesData>["rows"];
  readonly criteria: ReturnType<typeof useAlternativesData>["criteria"];
  readonly self: ReturnType<typeof useAlternativesData>["self"];
};

function useAlternativesData() {
  const { rows, criteria } = useSuspenseQuery(alternativesQuery).data;
  const self = rows.find((row) => row.name === PRODUCT_NAME)?.id ?? "pr-agent";
  const criteriaPercent = 26;
  const toolPercent = (100 - criteriaPercent) / rows.length;
  const selfIndex = Math.max(
    rows.findIndex((row) => row.id === self),
    0,
  );
  return {
    rows,
    criteria,
    self,
    criteriaPercent,
    toolPercent,
    selfIndex,
  };
}

const styles = stylex.create({
  yes: {
    display: "inline-flex",
    width: "1.5rem",
    height: "1.5rem",
    alignItems: "center",
    justifyContent: "center",
    color: "var(--color-accent-text)",
  },
  markIcon: {
    width: "1.125rem",
    height: "1.125rem",
  },
  partial: {
    display: "inline-flex",
    height: "1.5rem",
    alignItems: "center",
    gap: "var(--spacing-hair)",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    color: "var(--color-text-secondary)",
  },
  partialIcon: {
    width: "0.875rem",
    height: "0.875rem",
  },
  no: {
    display: "inline-flex",
    width: "1.5rem",
    height: "1.5rem",
    alignItems: "center",
    justifyContent: "center",
    color: "var(--color-text-tertiary)",
  },
  noIcon: {
    width: "1rem",
    height: "1rem",
  },
  tableWrap: {
    position: "relative",
    display: {
      default: "none",
      "@media (min-width: 48rem)": "block",
    },
    overflow: "hidden",
  },
  highlight: {
    pointerEvents: "none",
    position: "absolute",
    top: 0,
    bottom: 0,
    backgroundImage:
      "linear-gradient(to bottom in oklab, var(--color-wash-soft) 0%, var(--color-wash-mid) 100%)",
  },
  table: {
    position: "relative",
    width: "100%",
    tableLayout: "fixed",
    borderCollapse: "collapse",
    textAlign: "left",
  },
  headRow: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
  },
  criteriaHead: {
    paddingInline: "var(--spacing-inset-md)",
    paddingTop: "var(--spacing-inset-md)",
    paddingBottom: "var(--spacing-group)",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    fontWeight: 500,
    color: "var(--color-text-tertiary)",
  },
  toolHead: {
    paddingInline: "var(--spacing-related)",
    paddingTop: "var(--spacing-inset-md)",
    paddingBottom: "var(--spacing-group)",
    textAlign: "center",
  },
  toolHeadInner: {
    display: "inline-flex",
    flexDirection: "column",
    alignItems: "center",
    gap: "var(--spacing-inline)",
    color: "var(--color-text)",
  },
  toolLogo: {
    width: "1.5rem",
    height: "1.5rem",
  },
  toolName: {
    fontSize: "var(--text-label)",
    fontWeight: 500,
  },
  body: {
    listStyle: "none",
  },
  bodyRow: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
  },
  criterion: {
    paddingInline: "var(--spacing-inset-md)",
    paddingBlock: "var(--spacing-group)",
    fontSize: "var(--text-ui)",
    lineHeight: "1.375",
    fontWeight: "var(--font-weight-heading)",
    color: "var(--color-text)",
  },
  cell: {
    paddingInline: "var(--spacing-related)",
    paddingBlock: "var(--spacing-group)",
    textAlign: "center",
  },
  cards: {
    display: {
      default: "flex",
      "@media (min-width: 48rem)": "none",
    },
    flexDirection: "column",
    gap: "var(--spacing-cluster)",
    listStyle: "none",
    padding: 0,
  },
  card: {
    paddingInline: "var(--spacing-inset-md)",
    paddingTop: "var(--spacing-inset-md)",
    paddingBottom: "var(--spacing-related)",
  },
  cardTitle: {
    fontSize: "var(--text-ui)",
    lineHeight: "1.375",
    fontWeight: "var(--font-weight-heading)",
    color: "var(--color-text)",
  },
  cardList: {
    marginTop: "var(--spacing-inline)",
    listStyle: "none",
    padding: 0,
  },
  cardRow: {
    display: "flex",
    minHeight: "3rem",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "var(--spacing-group)",
    paddingBlock: "var(--spacing-inline)",
  },
  cardRowSelf: {
    marginInline: "calc(var(--spacing-related) * -1)",
    borderRadius: "var(--radius-sm)",
    backgroundImage:
      "linear-gradient(to bottom in oklab, var(--color-wash-soft) 0%, var(--color-wash-mid) 100%)",
    paddingInline: "var(--spacing-related)",
  },
  cardRowDivider: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
  },
  cardName: {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--spacing-inline)",
    fontSize: "var(--text-ui)",
    color: "var(--color-text-secondary)",
  },
  cardNameSelf: {
    fontWeight: "var(--font-weight-heading)",
    color: "var(--color-text)",
  },
  cardLogo: {
    width: "1.125rem",
    height: "1.125rem",
    flexShrink: 0,
  },
  content: {
    marginTop: {
      default: "var(--spacing-block)",
      "@media (min-width: 40rem)": "var(--spacing-region)",
    },
  },
});

function Mark({ value }: { readonly value: ComparisonMark }) {
  switch (value) {
    case "yes":
      return (
        <span className={sx(styles.yes)}>
          <Check className={sx(styles.markIcon)} />
          <span className={sx(shared.srOnly)}>Yes</span>
        </span>
      );
    case "partial":
      return (
        <span className={sx(styles.partial)}>
          <Minus className={sx(styles.partialIcon)} />
          Partial
        </span>
      );
    case "no":
      return (
        <span className={sx(styles.no)}>
          <X className={sx(styles.noIcon)} />
          <span className={sx(shared.srOnly)}>No</span>
        </span>
      );
    default: {
      const _exhaustive: never = value;
      return _exhaustive;
    }
  }
}

function ComparisonTable({
  rows,
  criteria,
  criteriaPercent,
  toolPercent,
  selfIndex,
}: {
  readonly rows: AlternativesData["rows"];
  readonly criteria: AlternativesData["criteria"];
  readonly criteriaPercent: number;
  readonly toolPercent: number;
  readonly selfIndex: number;
}) {
  return (
    <div className={cx("card", sx(styles.tableWrap))}>
      <span
        aria-hidden="true"
        className={sx(styles.highlight)}
        style={{
          left: `${criteriaPercent + selfIndex * toolPercent}%`,
          width: `${toolPercent}%`,
        }}
      />
      <table className={sx(styles.table)}>
        <thead>
          <tr className={sx(styles.headRow)}>
            <th
              scope="col"
              className={sx(styles.criteriaHead)}
              style={{ width: `${criteriaPercent}%` }}
            >
              Criteria
            </th>
            {rows.map((tool) => (
              <th key={tool.id} scope="col" className={sx(styles.toolHead)}>
                <span className={sx(styles.toolHeadInner)}>
                  <BrandLogo name={tool.id} className={sx(styles.toolLogo)} />
                  <span className={sx(styles.toolName)}>{tool.name}</span>
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className={sx(styles.body)}>
          {criteria.map((criterion, index) => (
            <tr
              key={criterion.label}
              className={sx(index === criteria.length - 1 ? null : styles.bodyRow)}
            >
              <th scope="row" className={sx(styles.criterion)}>
                {criterion.label}
              </th>
              {rows.map((tool) => (
                <td key={tool.id} className={sx(styles.cell)}>
                  <Mark value={criterion.marks[tool.id]} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ComparisonCards({
  rows,
  criteria,
  self,
}: {
  readonly rows: AlternativesData["rows"];
  readonly criteria: AlternativesData["criteria"];
  readonly self: AlternativesData["self"];
}) {
  return (
    <ul className={sx(styles.cards)}>
      {criteria.map((criterion) => (
        <li key={criterion.label} className={cx("card", sx(styles.card))}>
          <h3 className={sx(styles.cardTitle)}>{criterion.label}</h3>
          <ul className={sx(styles.cardList)}>
            {rows.map((tool, index) => {
              const isSelf = tool.id === self;
              return (
                <li
                  key={tool.id}
                  className={cx(
                    sx(
                      styles.cardRow,
                      index === rows.length - 1 ? null : styles.cardRowDivider,
                      isSelf ? styles.cardRowSelf : null,
                    ),
                  )}
                >
                  <span className={sx(styles.cardName, isSelf ? styles.cardNameSelf : null)}>
                    <BrandLogo name={tool.id} className={sx(styles.cardLogo)} />
                    {tool.name}
                  </span>
                  <Mark value={criterion.marks[tool.id]} />
                </li>
              );
            })}
          </ul>
        </li>
      ))}
    </ul>
  );
}

export function Alternatives() {
  const { rows, criteria, self, criteriaPercent, toolPercent, selfIndex } = useAlternativesData();
  return (
    <Section id="alternatives" labelledBy="alternatives-heading">
      <SectionHeading
        id="alternatives-heading"
        eyebrow="Compare"
        title="Pick PR Agent when hosted review is the problem"
        description="CodeRabbit, Greptile, Cursor Bugbot, and Macroscope sell hosted review. PR Agent is for teams that want the reviewer, the AI keys, and the review data in their own account."
      />
      <div className={sx(styles.content)}>
        <ComparisonTable
          rows={rows}
          criteria={criteria}
          criteriaPercent={criteriaPercent}
          toolPercent={toolPercent}
          selfIndex={selfIndex}
        />
        <ComparisonCards rows={rows} criteria={criteria} self={self} />
      </div>
    </Section>
  );
}
