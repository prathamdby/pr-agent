import type { ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { GhCode, GhComment, GhLabel, GhPre, GhTitle } from "@/components/github-output/primitives";
import { ScrollArea } from "@/components/scroll-area";
import { sx } from "@/lib/ui";

type TriageRow = {
  readonly severity: string;
  readonly finding: string;
  readonly path: string;
  readonly line: number;
  readonly verdict: ReactNode;
};

const ROWS: readonly TriageRow[] = [
  {
    severity: "P1",
    finding: "Webhook ack can race the durable write",
    path: "src/webhooks/intake.ts",
    line: 148,
    verdict: (
      <>
        Fixed <GhCode>a1b2c3d</GhCode>
      </>
    ),
  },
  {
    severity: "P2",
    finding: "Summary edit ignores stale head guard",
    path: "src/review/publish.ts",
    line: 91,
    verdict: "Already resolved",
  },
  {
    severity: "P2",
    finding: "Docs-only path skips durable ack wait",
    path: "src/webhooks/intake.ts",
    line: 162,
    verdict: "Dismissed",
  },
];

const styles = stylex.create({
  body: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-related)",
    color: "var(--color-text-secondary)",
  },
  stackHair: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-hair)",
  },
  stackInline: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-inline)",
  },
  text: {
    color: "var(--color-text)",
  },
  tabular: {
    fontVariantNumeric: "tabular-nums",
    textRendering: "geometricPrecision",
  },
  mbHair: {
    marginBottom: "var(--spacing-hair)",
  },
  pre: {
    paddingBottom: "var(--spacing-group)",
  },
  table: {
    width: "100%",
    borderCollapse: "collapse",
    textAlign: "left",
    fontSize: "var(--text-meta)",
    lineHeight: "1.375",
  },
  headRow: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",

    color: "var(--color-text)",
  },
  th: {
    paddingBlock: "var(--spacing-inline)",
    paddingRight: "var(--spacing-inline)",
    fontWeight: 600,
  },
  thLast: {
    paddingBlock: "var(--spacing-inline)",
    fontWeight: 600,
  },
  row: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",

    verticalAlign: "top",
  },
  rowLast: {
    borderBottomWidth: 0,
  },
  tdSeverity: {
    paddingBlock: "var(--spacing-inline)",
    paddingRight: "var(--spacing-inline)",
    fontWeight: 600,
    color: "var(--color-text)",
  },
  td: {
    paddingBlock: "var(--spacing-inline)",
    paddingRight: "var(--spacing-inline)",
    color: "var(--color-text-secondary)",
  },
  tdLast: {
    paddingBlock: "var(--spacing-inline)",
  },
  nowrap: {
    whiteSpace: "nowrap",
  },
  linkLike: {
    color: "var(--color-accent-text)",
    textDecorationLine: "underline",
    textDecorationColor: "var(--color-line)",
  },
});

function GhGfmTable({ rows }: { readonly rows: readonly TriageRow[] }) {
  return (
    <table className={sx(styles.table)}>
      <thead>
        <tr className={sx(styles.headRow)}>
          <th scope="col" className={sx(styles.th)}>
            Severity
          </th>
          <th scope="col" className={sx(styles.th)}>
            Finding
          </th>
          <th scope="col" className={sx(styles.th)}>
            Location
          </th>
          <th scope="col" className={sx(styles.th)}>
            Verdict
          </th>
          <th scope="col" className={sx(styles.thLast)}>
            Thread
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr
            key={`${row.path}-${row.line}`}
            className={sx(styles.row, index === rows.length - 1 ? styles.rowLast : null)}
          >
            <td className={sx(styles.tdSeverity)}>{row.severity}</td>
            <td className={sx(styles.td)}>{row.finding}</td>
            <td className={sx(styles.td, styles.nowrap)}>
              <GhCode>{row.path}</GhCode> L{row.line}
            </td>
            <td className={sx(styles.td, styles.nowrap)}>{row.verdict}</td>
            <td className={sx(styles.tdLast)}>
              <span className={sx(styles.linkLike)}>thread</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function TriageReportMock() {
  return (
    <GhComment surface="Pull request conversation" frame="window">
      <GhTitle>PR Agent Triage</GhTitle>
      <div className={sx(styles.body)}>
        <p>
          Full PR triage.
          <br />
          Evaluated head: <GhCode>c4f8a91b2e3d4a5b6c7d8e9f0a1b2c3d4e5f6a7b</GhCode>
        </p>
        <p className={sx(styles.tabular, styles.text)}>
          1 Fixed · 1 Already resolved · 0 Skipped · 1 Dismissed · 0 Previously resolved
        </p>
        <div>
          <p className={sx(styles.mbHair, styles.text)}>Pushed commits:</p>
          <ul className={sx(styles.stackHair)}>
            <li>
              <GhCode>a1b2c3d</GhCode> Fix webhook ack race (1 file, +12 −3)
            </li>
          </ul>
        </div>
        <ScrollArea axis="x" viewportClassName={sx(styles.pre)}>
          <GhGfmTable rows={ROWS} />
        </ScrollArea>
        <section className={sx(styles.stackInline)}>
          <GhLabel>Policy suggestions for dismissed findings</GhLabel>
          <p>
            Commit these to <GhCode>.pr-agent/*.mdc</GhCode> to steer future reviews:
          </p>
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
