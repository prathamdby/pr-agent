import { useId, useRef, useState, type KeyboardEvent } from "react";
import { ButtonLink } from "@/components/button";
import { AskReplyMock } from "@/components/github-output/ask-reply";
import { DescriptionBlockMock } from "@/components/github-output/description-block";
import { ReviewSummaryMock } from "@/components/github-output/review-summary";
import { TriageReportMock } from "@/components/github-output/triage-report";
import { ArrowUpRight } from "@/components/icons";
import { Section, SectionHeading } from "@/components/section";
import { REPO_URL } from "@/lib/site";

type CaseKind = "review" | "describe" | "ask" | "triage";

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
    kind: "triage",
    command: "/triage",
    tab: "Triage",
    title: "Revisit earlier findings and push the fixes",
    description:
      "Preview the would-be diff, then apply the approved set. Bare /triage still fixes without a preview.",
    bullets: [
      "/triage preview renders the diff. Nothing is pushed",
      "/triage all replays the previewed set for this head",
      "Every finding gets a verdict, from fixed to dismissed",
      "Dismissed findings come with policy suggestions for .pr-agent/*.mdc",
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
    case "triage":
      return <TriageReportMock />;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function UseCases() {
  const [active, setActive] = useState<CaseKind>("review");
  const [pointerPick, setPointerPick] = useState<{ kind: CaseKind; n: number } | null>(null);
  const baseId = useId();
  const tabs = useRef(new Map<CaseKind, HTMLButtonElement>());

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = CASES.findIndex((item) => item.kind === active);
    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = (index + 1) % CASES.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = (index - 1 + CASES.length) % CASES.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = CASES.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = CASES[next];
    setPointerPick(null);
    setActive(target.kind);
    tabs.current.get(target.kind)?.focus();
  };

  return (
    <Section id="examples" labelledBy="examples-heading">
      <SectionHeading
        id="examples-heading"
        title="One App. Every pull request covered."
        description="The same summary, description, ask, and triage formats PR Agent posts on a real pull request. Pick a command to see what lands."
      />

      <div className="mt-region grid grid-cols-1 gap-cluster lg:grid-cols-12">
        <div
          role="tablist"
          aria-label="Output examples"
          onKeyDown={onKeyDown}
          className="grid grid-cols-2 gap-hair sm:grid-cols-4 lg:col-span-3 lg:grid-cols-1 lg:content-start"
        >
          {CASES.map((item) => {
            const selected = item.kind === active;
            return (
              <button
                key={item.kind}
                type="button"
                role="tab"
                id={`${baseId}-tab-${item.kind}`}
                aria-selected={selected}
                aria-controls={`${baseId}-panel-${item.kind}`}
                tabIndex={selected ? 0 : -1}
                ref={(node) => {
                  if (node === null) {
                    tabs.current.delete(item.kind);
                  } else {
                    tabs.current.set(item.kind, node);
                  }
                }}
                onClick={() => {
                  if (!selected) {
                    setPointerPick((current) => ({ kind: item.kind, n: (current?.n ?? 0) + 1 }));
                  }
                  setActive(item.kind);
                }}
                className={`flex h-14 cursor-pointer items-center justify-between gap-related rounded-sm px-group text-left transition-colors duration-150 ${
                  selected
                    ? "bg-surface-raised text-text shadow-ring"
                    : "text-text-secondary hover:bg-surface-hover hover:text-text"
                }`}
              >
                <span className={`font-mono text-lead ${selected ? "text-accent-text" : ""}`}>
                  {item.command}
                </span>
                <span className="hidden text-label text-text-tertiary lg:inline">{item.tab}</span>
              </button>
            );
          })}
        </div>

        <div className="grid lg:col-span-9">
          {CASES.map((item) => {
            const selected = item.kind === active;
            return (
              <div
                key={item.kind}
                role="tabpanel"
                id={`${baseId}-panel-${item.kind}`}
                aria-labelledby={`${baseId}-tab-${item.kind}`}
                className={`col-start-1 row-start-1 grid gap-block xl:grid-cols-9 xl:gap-cluster ${selected ? "" : "invisible"}`}
              >
                <div
                  key={pointerPick?.kind === item.kind ? pointerPick.n : item.kind}
                  className={`flex flex-col xl:col-span-4 ${pointerPick?.kind === item.kind ? "motion-safe:animate-panel-in" : ""}`}
                >
                  <h3 className="text-step leading-tight font-title tracking-title text-text">
                    {item.title}
                  </h3>
                  <p className="mt-related text-ui leading-body text-text-secondary">
                    {item.description}
                  </p>
                  <ul className="mt-cluster border-t border-line">
                    {item.bullets.map((bullet) => (
                      <li
                        key={bullet}
                        className="flex items-start gap-related border-b border-line py-related text-ui leading-snug text-text"
                      >
                        <span
                          aria-hidden="true"
                          className="mt-inline size-1.5 shrink-0 rounded-full bg-accent-solid"
                        />
                        {bullet}
                      </li>
                    ))}
                  </ul>
                  <div className="mt-auto pt-block">
                    <ButtonLink
                      href={FEATURES_DOC_URL}
                      external
                      variant="secondary"
                      trailingIcon={<ArrowUpRight className="size-4 text-text-tertiary" />}
                    >
                      Read the feature docs
                    </ButtonLink>
                  </div>
                </div>

                <div className="min-w-0 rounded-md bg-surface-raised p-inset-sm shadow-ring xl:col-span-5">
                  <div
                    role="region"
                    aria-label={`${item.tab} example output`}
                    tabIndex={0}
                    className="scrollbar-none h-112 overflow-y-auto overscroll-contain rounded-md mask-b-from-85% focus-visible:outline-offset-2"
                  >
                    <CaseMock kind={item.kind} />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </Section>
  );
}
