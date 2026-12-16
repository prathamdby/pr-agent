import { BrandLogo } from "@/components/brand-logos";
import { Check, X } from "@/components/icons";
import { Minus } from "@/components/icons-deferred";
import { Section, SectionHeading } from "@/components/section";
import { ALTERNATIVE_ROWS, COMPARISON_CRITERIA, type ComparisonMark } from "@/lib/content";
import { PRODUCT_NAME } from "@/lib/seo";

const SELF = ALTERNATIVE_ROWS.find((row) => row.name === PRODUCT_NAME)?.id ?? "pr-agent";

const CRITERIA_COLUMN_PERCENT = 26;
const TOOL_COLUMN_PERCENT = (100 - CRITERIA_COLUMN_PERCENT) / ALTERNATIVE_ROWS.length;
const SELF_COLUMN_INDEX = Math.max(
  ALTERNATIVE_ROWS.findIndex((row) => row.id === SELF),
  0,
);

function Mark({ value }: { readonly value: ComparisonMark }) {
  switch (value) {
    case "yes":
      return (
        <span className="inline-flex size-6 items-center justify-center text-accent-text">
          <Check className="size-4.5" />
          <span className="sr-only">Yes</span>
        </span>
      );
    case "partial":
      return (
        <span className="inline-flex h-6 items-center gap-hair text-xs text-text-secondary">
          <Minus className="size-3.5" />
          Partial
        </span>
      );
    case "no":
      return (
        <span className="inline-flex size-6 items-center justify-center text-text-tertiary">
          <X className="size-4" />
          <span className="sr-only">No</span>
        </span>
      );
    default: {
      const _exhaustive: never = value;
      return _exhaustive;
    }
  }
}

function ComparisonTable() {
  return (
    <div className="relative hidden overflow-hidden card md:block">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 bg-linear-to-b/oklab from-wash-soft to-wash-mid"
        style={{
          left: `${CRITERIA_COLUMN_PERCENT + SELF_COLUMN_INDEX * TOOL_COLUMN_PERCENT}%`,
          width: `${TOOL_COLUMN_PERCENT}%`,
        }}
      />
      <table className="relative w-full table-fixed border-collapse text-left">
        <thead>
          <tr className="border-b border-line">
            <th
              scope="col"
              className="px-inset-md pt-inset-md pb-group text-xs font-medium text-text-tertiary"
              style={{ width: `${CRITERIA_COLUMN_PERCENT}%` }}
            >
              Criteria
            </th>
            {ALTERNATIVE_ROWS.map((tool) => (
              <th key={tool.id} scope="col" className="px-related pt-inset-md pb-group text-center">
                <span className="inline-flex flex-col items-center gap-inline text-text">
                  <BrandLogo name={tool.id} className="size-6" />
                  <span className="text-label font-medium">{tool.name}</span>
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {COMPARISON_CRITERIA.map((criterion) => (
            <tr key={criterion.label}>
              <th
                scope="row"
                className="px-inset-md py-group text-ui leading-snug font-heading text-text"
              >
                {criterion.label}
              </th>
              {ALTERNATIVE_ROWS.map((tool) => (
                <td key={tool.id} className="px-related py-group text-center">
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

function ComparisonCards() {
  return (
    <ul className="space-y-cluster md:hidden">
      {COMPARISON_CRITERIA.map((criterion) => (
        <li key={criterion.label} className="card px-inset-md pt-inset-md pb-related">
          <h3 className="text-ui leading-snug font-heading text-text">{criterion.label}</h3>
          <ul className="mt-inline divide-y divide-line">
            {ALTERNATIVE_ROWS.map((tool) => {
              const self = tool.id === SELF;
              return (
                <li
                  key={tool.id}
                  className={
                    self
                      ? "-mx-related flex min-h-12 items-center justify-between gap-group rounded-sm bg-linear-to-b/oklab from-wash-soft to-wash-mid px-related py-inline"
                      : "flex min-h-12 items-center justify-between gap-group py-inline"
                  }
                >
                  <span
                    className={
                      self
                        ? "inline-flex items-center gap-inline text-ui font-heading text-text"
                        : "inline-flex items-center gap-inline text-ui text-text-secondary"
                    }
                  >
                    <BrandLogo name={tool.id} className="size-4.5 shrink-0" />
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
  return (
    <Section id="alternatives" labelledBy="alternatives-heading">
      <SectionHeading
        id="alternatives-heading"
        eyebrow="Compare"
        title="Pick PR Agent when hosted review is the problem"
        description="CodeRabbit, Greptile, Cursor Bugbot, and Macroscope sell hosted review. PR Agent is for teams that want the reviewer, the AI keys, and the review data in their own account."
      />
      <div className="mt-block sm:mt-region">
        <ComparisonTable />
        <ComparisonCards />
      </div>
    </Section>
  );
}
