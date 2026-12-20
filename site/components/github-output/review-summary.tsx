import * as stylex from "@stylexjs/stylex";
import {
  GhCode,
  GhComment,
  GhDetails,
  GhKvTable,
  GhNote,
  GhPre,
  GhTitle,
} from "@/components/github-output/primitives";
import { sx } from "@/lib/ui";

type Finding = {
  readonly severity: string;
  readonly confidence: string;
  readonly title: string;
  readonly file: string;
  readonly lines: string;
  readonly marker: "On the diff" | "Summary only";
};

const FINDINGS: readonly Finding[] = [
  {
    severity: "P1",
    confidence: "c4",
    title: "Webhook ack can race the durable write",
    file: "src/webhooks/intake.ts",
    lines: "lines 148–152",
    marker: "On the diff",
  },
  {
    severity: "P2",
    confidence: "c3",
    title: "Summary edit ignores stale head guard",
    file: "src/review/publish.ts",
    lines: "line 91",
    marker: "Summary only",
  },
];

const FOLLOW_UPS: readonly string[] = [
  "1. Remove the retry feature flag once metrics confirm the fix",
  "2. Delete the legacy dispatcher path once the batched dispatcher ships",
];

type ReviewSummaryMockProps = {
  readonly compact?: boolean;
  readonly frame?: "inline" | "window";
};

const styles = stylex.create({
  stackHair: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-hair)",
  },
  findingTitle: {
    fontWeight: 500,
    color: "var(--color-text)",
  },
  findingMeta: {
    fontSize: "var(--text-meta)",
    color: "var(--color-text-tertiary)",
    fontStyle: "italic",
  },
});

export function ReviewSummaryMock({ compact = false, frame = "inline" }: ReviewSummaryMockProps) {
  const rows = [
    { label: "Size", value: <GhCode>M</GhCode> },
    ...FINDINGS.map((finding) => ({
      label: `${finding.severity} · ${finding.confidence}`,
      value: (
        <div className={sx(styles.stackHair)}>
          <p className={sx(styles.findingTitle)}>{finding.title}</p>
          <p className={sx(styles.findingMeta)}>
            {`${finding.marker} · `}
            <GhCode>{finding.file}</GhCode>
            {` · ${finding.lines}`}
          </p>
        </div>
      ),
    })),
    {
      label: "Mergeability",
      value: "Two-way: trivial to revert; only error-message rendering.",
    },
    ...(compact
      ? []
      : [
          {
            label: "Blast radius",
            value: "Localized: stream error text only; no API, schema, or control-flow change.",
          },
          {
            label: "Follow-ups",
            value: (
              <div className={sx(styles.stackHair)}>
                {FOLLOW_UPS.map((item) => (
                  <p key={item}>{item}</p>
                ))}
              </div>
            ),
          },
        ]),
  ];

  return (
    <GhComment surface="Pull request conversation" frame={frame}>
      <GhTitle>PR Agent Review</GhTitle>
      <GhNote>
        Adds a retry wrapper around the webhook dispatcher so transient GitHub failures do not drop
        deliveries.
      </GhNote>
      <GhKvTable rows={rows} />
      {compact ? null : (
        <GhDetails summary="Prompt to fix">
          <GhPre>Verify each finding against current code. Fix only still-valid issues.</GhPre>
        </GhDetails>
      )}
    </GhComment>
  );
}
