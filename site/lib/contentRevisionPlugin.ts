import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import {
  assertHostStable,
  assertSitemapCoverage,
  stableDocumentBodies,
  type SitemapCoverageResource,
} from "./contentRevisionCheck.ts";
import { readRevisionDates, type RevisionDateMap, type RevisionId } from "./contentRevision.ts";
import { readPreparedRevisionDates } from "../scripts/revisionDates.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));

export type ContentRevisionIo = {
  readonly readDates?: () => RevisionDateMap;
  readonly bodies?: (dates: RevisionDateMap) => Record<RevisionId, string>;
  readonly sitemapResources?: readonly SitemapCoverageResource[];
};

export function contentRevisionBuildPlugin(io: ContentRevisionIo = {}): Plugin {
  const readDates = io.readDates ?? (() => readPreparedRevisionDates({ siteDir }));
  const bodies = io.bodies ?? stableDocumentBodies;
  return {
    name: "content-revision-build",
    apply: "build",
    buildStart() {
      const dates = readRevisionDates(readDates());
      const rendered = bodies(dates);
      assertHostStable(rendered);
      assertSitemapCoverage(io.sitemapResources);
    },
  };
}
