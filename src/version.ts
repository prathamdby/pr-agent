import { readFileSync } from "node:fs";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DEFAULT_MANIFEST_URL = new URL("../package.json", import.meta.url);

export function readAppVersion(manifestUrl: URL = DEFAULT_MANIFEST_URL): string {
  let raw: string;
  try {
    raw = readFileSync(manifestUrl, "utf8");
  } catch (error) {
    throw new Error(`Failed to read packaged manifest at ${manifestUrl.pathname}`, {
      cause: error,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse packaged manifest at ${manifestUrl.pathname}`, {
      cause: error,
    });
  }

  if (typeof parsed !== "object" || parsed === null || !("version" in parsed)) {
    throw new Error(`Packaged manifest at ${manifestUrl.pathname} is missing a version field`);
  }

  const version: unknown = (parsed as { version?: unknown }).version;
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    throw new Error(
      `Packaged manifest at ${manifestUrl.pathname} has an invalid version: ${String(version)}`,
    );
  }

  return version;
}

export const APP_VERSION: string = readAppVersion();
