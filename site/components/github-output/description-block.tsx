import {
  GhCode,
  GhComment,
  GhDetails,
  GhLabel,
  GhPre,
  GhTitle,
} from "@/components/github-output/primitives";

export function DescriptionBlockMock() {
  return (
    <GhComment surface="Merged into the pull request body" frame="window">
      <GhTitle>PR Agent Description</GhTitle>

      <section className="space-y-hair">
        <GhLabel>PR Type</GhLabel>
        <p className="text-text-secondary">Enhancement, Documentation</p>
      </section>

      <section className="space-y-hair">
        <GhLabel>Description</GhLabel>
        <ul className="list-disc space-y-hair pl-group text-text-secondary">
          <li>Route review concurrency knobs through the settings module.</li>
          <li>Keep worker env reads out of feature modules.</li>
        </ul>
      </section>

      <section className="space-y-inline">
        <GhLabel>Changes Diagram</GhLabel>
        <GhPre>{`flowchart LR
  Webhook --> Intake --> Queue --> ReviewWorker`}</GhPre>
      </section>

      <section className="space-y-inline">
        <GhLabel>File Walkthrough</GhLabel>
        <GhDetails summary="Enhancement (2 files)">
          <p className="mb-hair">
            <GhCode>src/settings/constants.ts</GhCode>
          </p>
          <ul className="list-disc space-y-hair pl-group">
            <li>Expose REVIEW_CONCURRENCY default</li>
          </ul>
        </GhDetails>
        <GhDetails summary="Documentation (1 file)">
          <p className="mb-hair">
            <GhCode>docs/configuration.md</GhCode>
          </p>
          <ul className="list-disc space-y-hair pl-group">
            <li>Document the new knob and its default</li>
          </ul>
        </GhDetails>
      </section>
    </GhComment>
  );
}
