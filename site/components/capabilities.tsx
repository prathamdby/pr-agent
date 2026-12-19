import type { ComponentType, ReactNode } from "react";
import { GhPill } from "@/components/github-output/primitives";
import { Info } from "@/components/icons";
import { Document, Eye, Question, Refresh, Wrench } from "@/components/icons-deferred";
import { Section, SectionHeading } from "@/components/section";
import { TruncatedText } from "@/components/truncated-text";
import { CAPABILITIES, type CapabilityId } from "@/lib/content";

type IconComponent = ComponentType<{ readonly className?: string }>;

const BY_ID = new Map(CAPABILITIES.map((item) => [item.id, item]));

function capability(id: CapabilityId) {
  const item = BY_ID.get(id);
  if (item === undefined) {
    throw new Error(`Missing capability copy for ${id}`);
  }
  return item;
}

function command(trigger: string) {
  return ((pinnedReturn: string | null) => pinnedReturn)(trigger.match(/\/[a-z-]+/)?.[0] ?? null);
}

function IconTile({ icon: Icon }: { readonly icon: IconComponent }) {
  return (
    <span className="grid size-10 shrink-0 place-items-center rounded-sm bg-accent-soft text-accent-text">
      <Icon className="size-5" />
    </span>
  );
}

function CommandChip({ value }: { readonly value: string | null }) {
  if (value === null) {
    return <span className="chip font-medium text-text-secondary">Automatic</span>;
  }
  return <code className="chip font-mono font-medium text-accent-text">{value}</code>;
}

function Copy({ id, balance = false }: { readonly id: CapabilityId; readonly balance?: boolean }) {
  const item = capability(id);
  return (
    <>
      <h3 className="text-lead leading-snug font-title tracking-title text-text">{item.title}</h3>
      <p className="mt-inline text-sm leading-body text-text-secondary">{item.trigger}.</p>
      <p
        className={`mt-related text-sm leading-body text-text-tertiary ${balance ? "text-balance" : ""}`}
      >
        {item.detail}
      </p>
    </>
  );
}

function Card({
  id,
  icon,
  className,
  children,
}: {
  readonly id: CapabilityId;
  readonly icon: IconComponent;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const item = capability(id);
  return (
    <li className={`flex flex-col card p-inset-md ${className ?? ""}`}>
      <div className="flex items-start justify-between gap-related">
        <IconTile icon={icon} />
        <CommandChip value={command(item.trigger)} />
      </div>
      <div className="mt-group">
        <Copy id={id} />
      </div>
      {children}
    </li>
  );
}

function Rail({ className }: { readonly className: string }) {
  return (
    <span aria-hidden="true" className={`pointer-events-none absolute left-0 w-10 ${className}`}>
      <svg className="h-full w-full text-line" preserveAspectRatio="none">
        <line x1="20.5" y1="0" x2="20.5" y2="100%" stroke="currentColor" strokeDasharray="3 3" />
      </svg>
    </span>
  );
}

function ReviewLoopCard() {
  const review = capability("review");
  const verify = capability("verify");
  return (
    <li className="flex flex-col card p-inset-md sm:row-span-2">
      <div className="grid grid-cols-[2.5rem_minmax(0,1fr)] gap-x-group">
        <div className="relative">
          <Rail className="top-page-sm bottom-0" />
          <div className="relative z-10">
            <IconTile icon={Eye} />
          </div>
        </div>
        <div className="min-w-0">
          <div className="flex h-10 items-center">
            <CommandChip value={command(review.trigger)} />
          </div>
          <div className="mt-related">
            <Copy id="review" balance />
          </div>
        </div>

        <div className="relative flex h-20 items-center justify-center">
          <Rail className="inset-y-0" />
          <span className="relative z-10 grid size-4.5 place-items-center rounded-full bg-accent-solid text-on-accent">
            <Info className="size-3.5" />
          </span>
        </div>
        <p className="flex h-20 items-center text-xs text-text-tertiary">Then, after every push</p>

        <div className="relative">
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-0 h-40 w-14 text-line"
            viewBox="0 0 56 160"
            fill="none"
          >
            <path
              d="M20.5 0V126a16 16 0 0 0 16 16H52"
              stroke="currentColor"
              strokeDasharray="3 3"
            />
          </svg>
          <div className="relative z-10">
            <IconTile icon={Refresh} />
          </div>
        </div>
        <div className="min-w-0">
          <div className="flex h-10 items-center">
            <CommandChip value={command(verify.trigger)} />
          </div>
          <div className="mt-related">
            <Copy id="verify" />
          </div>
        </div>
      </div>
    </li>
  );
}

type Verdict = {
  readonly finding: string;
  readonly tone: "success" | "accent" | "neutral" | "warning";
  readonly verdict: string;
};

const VERDICTS: readonly Verdict[] = [
  { finding: "Ack races the write", tone: "success", verdict: "Fixed" },
  { finding: "Stale head guard", tone: "accent", verdict: "Resolved" },
  { finding: "Retry flag unused", tone: "neutral", verdict: "Skipped" },
  { finding: "Docs skip ack wait", tone: "warning", verdict: "Dismissed" },
];

function TriageVerdicts() {
  return (
    <div className="wash wash-clouds flex items-center rounded-md p-inset-sm" aria-hidden="true">
      <div className="window w-full overflow-hidden rounded-sm text-xs leading-snug text-text">
        <div className="border-b border-line bg-surface-raised px-related py-inline font-semibold">
          PR Agent Triage
        </div>
        <ul className="divide-y divide-line">
          {VERDICTS.map((row) => (
            <li
              key={row.finding}
              className="flex items-center justify-between gap-related px-related py-inline"
            >
              <TruncatedText className="min-w-0 truncate text-text-secondary">
                {row.finding}
              </TruncatedText>
              <GhPill tone={row.tone}>{row.verdict}</GhPill>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function TriageCard() {
  const triage = capability("triage");
  return (
    <li className="card p-inset-md sm:col-span-2">
      <div className="grid gap-group md:grid-cols-2 md:gap-group">
        <div className="flex flex-col">
          <div className="flex items-start justify-between gap-related">
            <IconTile icon={Wrench} />
            <CommandChip value={command(triage.trigger)} />
          </div>
          <div className="mt-group">
            <Copy id="triage" />
          </div>
        </div>
        <TriageVerdicts />
      </div>
    </li>
  );
}

export function Capabilities() {
  return (
    <Section id="capabilities" labelledBy="capabilities-heading">
      <SectionHeading
        id="capabilities-heading"
        eyebrow="Commands"
        title="What your team gets back in GitHub"
        description="Ask from a pull request comment, or let the automatic path run when a pull request opens."
      />

      <ul className="mt-block grid gap-cluster sm:mt-region sm:grid-cols-2 lg:grid-cols-3">
        <ReviewLoopCard />
        <Card id="describe" icon={Document} />
        <Card id="ask" icon={Question} />
        <TriageCard />
      </ul>
    </Section>
  );
}
