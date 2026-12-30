import * as stylex from "@stylexjs/stylex";
import { GhCode, GhComment, GhLabel, GhPre, GhTitle } from "@/components/github-output/primitives";
import { sx } from "@/lib/ui";

type VerificationReply = {
  readonly severity: string;
  readonly finding: string;
  readonly path: string;
  readonly line: number;
  readonly status: string;
  readonly detail: string;
};

const REPLIES: readonly VerificationReply[] = [
  {
    severity: "P1",
    finding: "Webhook ack can race the durable write",
    path: "src/webhooks/intake.ts",
    line: 148,
    status: "Fixed",
    detail: "Commit a1b2c3d moves the response after the durable write completes.",
  },
  {
    severity: "P2",
    finding: "Summary edit ignores stale head guard",
    path: "src/review/publish.ts",
    line: 91,
    status: "Still open",
    detail: "The summary update path still skips the current head check.",
  },
  {
    severity: "P2",
    finding: "Docs-only path skips durable ack wait",
    path: "src/webhooks/intake.ts",
    line: 162,
    status: "Dismissed",
    detail: "Closed after maintainer /dismiss command on this thread.",
  },
];

const styles = stylex.create({
  body: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-related)",
    color: "var(--color-text-secondary)",
  },
  stackInline: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-inline)",
  },
  list: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-inline)",
    listStyleType: "none",
    padding: 0,
    margin: 0,
  },
  item: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
    paddingBottom: "var(--spacing-inline)",
    fontSize: "var(--text-meta)",
    lineHeight: "1.375",
  },
  itemLast: {
    borderBottomWidth: 0,
    paddingBottom: 0,
  },
  meta: {
    display: "flex",
    flexWrap: "wrap",
    gap: "var(--spacing-hair)",
    marginBottom: "var(--spacing-hair)",
  },
  strong: {
    fontWeight: 600,
    color: "var(--color-text)",
  },
  tabular: {
    fontVariantNumeric: "tabular-nums",
    textRendering: "geometricPrecision",
  },
  text: {
    color: "var(--color-text)",
  },
});

export function VerificationReportMock() {
  return (
    <GhComment surface="Pull request review thread" frame="window">
      <GhTitle>PR Agent Verification</GhTitle>
      <div className={sx(styles.body)}>
        <ul className={sx(styles.list)}>
          {REPLIES.map((reply, index) => (
            <li
              key={`${reply.path}-${reply.line}`}
              className={sx(styles.item, index === REPLIES.length - 1 ? styles.itemLast : null)}
            >
              <div className={sx(styles.meta)}>
                <span className={sx(styles.strong)}>{reply.severity}</span>
                <span className={sx(styles.text)}>{reply.finding}</span>
                <span className={sx(styles.tabular)}>
                  <GhCode>
                    {reply.path}:{reply.line}
                  </GhCode>
                </span>
              </div>
              <p>
                <span className={sx(styles.strong)}>Verification: {reply.status}</span>{" "}
                {reply.detail}
              </p>
            </li>
          ))}
        </ul>
        <section className={sx(styles.stackInline)}>
          <GhLabel>Suggested policy entry:</GhLabel>
          <p>
            Create <GhCode>.pr-agent/src-webhooks-intake.mdc</GhCode> with:
          </p>
          <GhPre>{`---
globs:
  - "src/webhooks/intake.ts"
alwaysApply: false
---

Intentional: docs-only PRs skip the durable ack wait by design.`}</GhPre>
        </section>
      </div>
    </GhComment>
  );
}
