import * as stylex from "@stylexjs/stylex";
import {
  GhCode,
  GhComment,
  GhDetails,
  GhLabel,
  GhPre,
  GhTitle,
} from "@/components/github-output/primitives";
import { sx } from "@/lib/ui";

const styles = stylex.create({
  sectionHair: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-hair)",
  },
  sectionInline: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-inline)",
  },
  list: {
    listStyleType: "disc",
    paddingLeft: "var(--spacing-group)",
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-hair)",
    color: "var(--color-text-secondary)",
  },
  codeLine: {
    marginBottom: "var(--spacing-hair)",
  },
  secondary: {
    color: "var(--color-text-secondary)",
  },
});

export function DescriptionBlockMock() {
  return (
    <GhComment surface="Merged into the pull request body" frame="window">
      <GhTitle>PR Agent Description</GhTitle>

      <section className={sx(styles.sectionHair)}>
        <GhLabel>PR Type</GhLabel>
        <p className={sx(styles.secondary)}>Enhancement, Documentation</p>
      </section>

      <section className={sx(styles.sectionHair)}>
        <GhLabel>Description</GhLabel>
        <ul className={sx(styles.list)}>
          <li>Route review concurrency knobs through the settings module.</li>
          <li>Keep worker env reads out of feature modules.</li>
        </ul>
      </section>

      <section className={sx(styles.sectionInline)}>
        <GhLabel>Changes Diagram</GhLabel>
        <GhPre>{`flowchart LR
  Webhook --> Intake --> Queue --> ReviewWorker`}</GhPre>
      </section>

      <section className={sx(styles.sectionInline)}>
        <GhLabel>File Walkthrough</GhLabel>
        <GhDetails summary="Enhancement (2 files)">
          <p className={sx(styles.codeLine)}>
            <GhCode>src/settings/constants.ts</GhCode>
          </p>
          <ul className={sx(styles.list)}>
            <li>Expose REVIEW_CONCURRENCY default</li>
          </ul>
        </GhDetails>
        <GhDetails summary="Documentation (1 file)">
          <p className={sx(styles.codeLine)}>
            <GhCode>docs/configuration.md</GhCode>
          </p>
          <ul className={sx(styles.list)}>
            <li>Document the new knob and its default</li>
          </ul>
        </GhDetails>
      </section>
    </GhComment>
  );
}
