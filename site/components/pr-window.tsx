import { ReviewSummaryMock } from "@/components/github-output/review-summary";
import { GhCode, GhPill } from "@/components/github-output/primitives";
import { CheckCircle, XCircle } from "@/components/icons";

const TABS = [
  { label: "Conversation", count: null, active: true },
  { label: "Commits", count: 3, active: false },
  { label: "Checks", count: 2, active: false },
  { label: "Files changed", count: 6, active: false },
] as const;

export function PrWindow() {
  return (
    <div
      className="window w-full overflow-hidden text-xs leading-mock text-text"
      aria-hidden="true"
    >
      <div className="flex items-center gap-related border-b border-line bg-surface-raised px-related py-inline">
        <span className="flex gap-hair">
          <span className="size-2.5 rounded-full bg-line" />
          <span className="size-2.5 rounded-full bg-line" />
          <span className="size-2.5 rounded-full bg-line" />
        </span>
        <span
          className="tabular min-w-0 flex-1 truncate rounded-xs bg-surface px-related py-hair text-center text-meta text-text-tertiary shadow-ring"
          title="github.com/acme/api/pull/284"
        >
          github.com/acme/api/pull/284
        </span>
      </div>

      <div className="px-inset-sm pt-inset-sm">
        <p className="text-balance text-ui leading-snug font-semibold tracking-[-0.01em]">
          Route env knobs through settings{" "}
          <span className="tabular font-normal text-text-tertiary">#284</span>
        </p>
        <p className="mt-inline flex flex-wrap items-center gap-inline text-text-secondary">
          <GhPill tone="success">Open</GhPill>
          <span>
            pratham wants to merge 3 commits into <GhCode>main</GhCode> from{" "}
            <GhCode>pd/settings-knobs</GhCode>
          </span>
        </p>
        <ul className="scrollbar-none scroll-hint mt-related flex gap-x-cluster overflow-x-auto text-text-secondary shadow-[inset_0_-1px_0_var(--color-line)]">
          {TABS.map((tab) => (
            <li
              key={tab.label}
              className={
                tab.active
                  ? "flex shrink-0 items-center gap-hair border-b-2 border-accent-solid pb-inline font-medium whitespace-nowrap text-text"
                  : "flex shrink-0 items-center gap-hair pb-inline whitespace-nowrap"
              }
            >
              {tab.label}
              {tab.count === null ? null : (
                <span className="tabular rounded-full bg-surface-raised px-inline text-badge text-text-secondary shadow-ring">
                  {tab.count}
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>

      <div className="space-y-related p-inset-sm">
        <ReviewSummaryMock compact />

        <div className="overflow-hidden rounded-sm shadow-ring">
          <div className="flex flex-wrap items-center gap-inline border-b border-line bg-surface-raised px-related py-inline">
            <XCircle className="size-4 shrink-0 text-danger" />
            <p className="whitespace-nowrap font-medium text-text">
              Some checks were not successful
            </p>
            <span className="tabular ml-auto whitespace-nowrap text-text-tertiary">
              1 failing, 1 successful
            </span>
          </div>
          <ul className="divide-y divide-line">
            <li className="flex items-center gap-inline px-related py-inline">
              <XCircle className="size-3.5 shrink-0 text-danger" />
              <span className="shrink-0 whitespace-nowrap font-medium">PR Agent Review</span>
              <span
                className="tabular min-w-0 truncate text-text-tertiary"
                title="Failing after 2m. One P1 finding."
              >
                Failing after 2m. One P1 finding.
              </span>
              <span className="ml-auto shrink-0 whitespace-nowrap text-accent-text">Details</span>
            </li>
            <li className="flex items-center gap-inline px-related py-inline">
              <CheckCircle className="size-3.5 shrink-0 text-success" />
              <span className="shrink-0 whitespace-nowrap font-medium">ci / test</span>
              <span
                className="tabular min-w-0 truncate text-text-tertiary"
                title="Successful in 4m"
              >
                Successful in 4m
              </span>
              <span className="ml-auto shrink-0 whitespace-nowrap text-accent-text">Details</span>
            </li>
          </ul>
        </div>
      </div>
    </div>
  );
}
