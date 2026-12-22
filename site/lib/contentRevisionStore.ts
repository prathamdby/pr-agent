import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  readRevisionManifest,
  type ContentRevision,
  type ContentRevisionId,
  type ContentRevisionManifest,
} from "./contentRevision.ts";

let cachedManifest: ContentRevisionManifest | null = null;
let testManifestOverride: ContentRevisionManifest | null = null;
let testManifestError: Error | null = null;

function defaultManifestCandidates() {
  const candidates = [
    fileURLToPath(new URL("../.generated/content-revision.json", import.meta.url)),
    path.join(process.cwd(), ".generated", "content-revision.json"),
    path.join(process.cwd(), "site", ".generated", "content-revision.json"),
  ];
  return [...new Set(candidates)];
}

function isMissingFileError(error: unknown) {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

export function readRevisionManifestFromPaths(
  candidates: readonly string[] = defaultManifestCandidates(),
) {
  for (const candidate of candidates) {
    let raw: string;
    try {
      raw = readFileSync(candidate, "utf8");
    } catch (error: unknown) {
      if (isMissingFileError(error)) {
        continue;
      }
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    return readRevisionManifest(parsed);
  }
  throw new Error(
    "content revision manifest is missing; run the site build to emit .generated/content-revision.json",
  );
}

export function getContentRevisionManifest() {
  if (testManifestError !== null) {
    throw testManifestError;
  }
  if (testManifestOverride !== null) {
    return testManifestOverride;
  }
  if (cachedManifest !== null) {
    return cachedManifest;
  }
  const loaded = readRevisionManifestFromPaths();
  cachedManifest = loaded;
  return loaded;
}

export function revisionFor(id: ContentRevisionId): ContentRevision {
  return getContentRevisionManifest()[id];
}

export function setRuntimeContentRevisionManifest(manifest: ContentRevisionManifest | null) {
  cachedManifest = manifest === null ? null : readRevisionManifest(manifest);
}

export function setContentRevisionManifestForTest(manifest: ContentRevisionManifest | null) {
  testManifestOverride = manifest === null ? null : readRevisionManifest(manifest);
}

export function setContentRevisionErrorForTest(error: Error | null) {
  testManifestError = error;
}

export function resetContentRevisionStore() {
  cachedManifest = null;
  testManifestOverride = null;
  testManifestError = null;
}
