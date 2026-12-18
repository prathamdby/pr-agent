import type { ReactNode } from "react";
import { GhPill } from "@/components/github-output/primitives";
import { Section, SectionHeading } from "@/components/section";
import { CAPABILITIES, type CapabilityId } from "@/lib/content";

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

function Row({
  id,
  note,
  children,
}: {
  readonly id: CapabilityId;
  readonly note?: string;
  readonly children?: ReactNode;
}) {
  const item = capability(id);
  const name = command(item.trigger);
  return (
    <li className="grid grid-cols-1 gap-related border-b border-line py-cluster sm:py-block lg:grid-cols-12 lg:gap-cluster">
      <div className="lg:col-span-3">
        {name === null ? (
          <span className="text-step font-title text-text-secondary">Automatic</span>
        ) : (
          <code className="text-step text-accent-text">{name}</code>
        )}
        {note ? <p className="mt-hair text-label text-text-tertiary">{note}</p> : null}
      </div>
      <div className="lg:col-span-5">
        <h3 className="text-lead leading-snug font-title tracking-title text-text">{item.title}</h3>
        <p className="mt-inline text-ui leading-body text-text-secondary">{item.trigger}.</p>
      </div>
      <p className="text-ui leading-body text-text-tertiary lg:col-span-4">{item.detail}</p>
      {children ? <div className="lg:col-span-4 lg:col-start-9">{children}</div> : null}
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
    <div className="window overflow-hidden text-xs leading-snug text-text" aria-hidden="true">
      <div className="border-b border-line bg-surface-raised px-related py-inline font-semibold">
        PR Agent Triage
      </div>
      <ul className="divide-y divide-line">
        {VERDICTS.map((row) => (
          <li
            key={row.finding}
            className="flex items-center justify-between gap-related px-related py-inline"
          >
            <span className="truncate text-text-secondary">{row.finding}</span>
            <GhPill tone={row.tone}>{row.verdict}</GhPill>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Capabilities() {
  return (
    <Section id="capabilities" labelledBy="capabilities-heading">
      <SectionHeading
        id="capabilities-heading"
        title="What your team gets back in GitHub"
        description="Ask from a pull request comment, or let the automatic path run when a pull request opens."
      />

      <ul className="mt-region border-t border-line">
        <Row id="review" />
        <Row id="verify" note="Then, after every push" />
        <Row id="describe" />
        <Row id="ask" />
        <Row id="triage">
          <TriageVerdicts />
        </Row>
      </ul>
    </Section>
  );
}
