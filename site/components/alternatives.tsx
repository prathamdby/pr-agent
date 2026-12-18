import { BrandLogo } from "@/components/brand-logos";
import { Check, X } from "@/components/icons";
import { Minus } from "@/components/icons-deferred";
import { ScrollArea } from "@/components/scroll-area";
import { Section, SectionHeading } from "@/components/section";
import { ALTERNATIVE_ROWS, COMPARISON_CRITERIA, type ComparisonMark } from "@/lib/content";
import { PRODUCT_NAME } from "@/lib/seo";

const SELF = ALTERNATIVE_ROWS.find((row) => row.name === PRODUCT_NAME)?.id ?? "pr-agent";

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
    <div className="hidden md:block">
      <ScrollArea axis="x">
        <table className="w-full min-w-3xl table-fixed border-collapse text-left">
          <thead>
            <tr className="border-b border-line-strong">
              <th
                scope="col"
                className="w-1/4 pb-group align-bottom text-label font-normal text-text-tertiary"
              >
                Criteria
              </th>
              {ALTERNATIVE_ROWS.map((tool) => (
                <th
                  key={tool.id}
                  scope="col"
                  className={`px-related pt-cluster pb-group text-center align-bottom ${
                    tool.id === SELF ? "border-t-2 border-accent-solid bg-accent-soft" : ""
                  }`}
                >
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
                  className="py-group pr-group text-ui leading-snug font-heading text-text"
                >
                  {criterion.label}
                </th>
                {ALTERNATIVE_ROWS.map((tool) => (
                  <td
                    key={tool.id}
                    className={`px-related py-group text-center ${tool.id === SELF ? "bg-accent-soft" : ""}`}
                  >
                    <Mark value={criterion.marks[tool.id]} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
    </div>
  );
}

function ComparisonList() {
  return (
    <ul className="border-t border-line md:hidden">
      {COMPARISON_CRITERIA.map((criterion) => (
        <li key={criterion.label} className="border-b border-line py-cluster">
          <h3 className="text-lead leading-snug font-heading text-text">{criterion.label}</h3>
          <ul className="mt-related">
            {ALTERNATIVE_ROWS.map((tool) => {
              const self = tool.id === SELF;
              return (
                <li
                  key={tool.id}
                  className={`flex min-h-11 items-center justify-between gap-group rounded-sm px-related ${
                    self ? "bg-accent-soft" : ""
                  }`}
                >
                  <span
                    className={`inline-flex items-center gap-inline text-ui ${
                      self ? "font-heading text-text" : "text-text-secondary"
                    }`}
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
        title="Pick PR Agent when hosted review is the problem"
        description="CodeRabbit, Greptile, Cursor Bugbot, and Macroscope sell hosted review. PR Agent is for teams that want the reviewer, the AI keys, and the review data in their own account."
      />
      <div className="mt-region">
        <ComparisonTable />
        <ComparisonList />
      </div>
    </Section>
  );
}
