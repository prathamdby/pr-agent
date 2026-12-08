const DIFF_HEADER = "diff --git ";
const GIT_ESCAPE_BYTES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  '"': 34,
  "\\": 92,
};
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type PathPair = { before: string; after: string };
const GIT_DESTINATION_PREFIXES: Readonly<Record<string, string>> = {
  a: "b",
  c: "ciw",
  i: "cw",
  o: "w",
  w: "cio",
  "1": "2",
  "2": "1",
};

function decodeGitPath(token: string) {
  if (!token.startsWith('"')) return token.includes('"') ? undefined : token;
  if (!token.endsWith('"')) return undefined;

  const body = token.slice(1, -1);
  const chunks: Buffer[] = [];
  const part = /[^"\\]+|\\(["\\abfnrtv]|[0-3][0-7]{2})/gy;
  let offset = 0;
  while (offset < body.length) {
    const match = part.exec(body);
    if (match === null) return undefined;
    const escape = match[1];
    chunks.push(
      escape === undefined
        ? Buffer.from(match[0])
        : Buffer.from([GIT_ESCAPE_BYTES[escape] ?? Number.parseInt(escape, 8)]),
    );
    offset = part.lastIndex;
  }
  try {
    return utf8.decode(Buffer.concat(chunks));
  } catch {
    return undefined;
  }
}

function isRepoPatchPath(path: string) {
  return (
    !path.includes("\0") &&
    !/^[a-z]:/i.test(path) &&
    path.split(/[\\/]/).every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function headerPairs(header: string) {
  const pairs: PathPair[] = [];
  for (const { index } of header.matchAll(/ (?="?[bciow12]\/)/g)) {
    const before = decodeGitPath(header.slice(0, index));
    const after = decodeGitPath(header.slice(index + 1));
    if (
      before !== undefined &&
      after !== undefined &&
      before[1] === "/" &&
      after[1] === "/" &&
      GIT_DESTINATION_PREFIXES[before[0] ?? ""]?.includes(after[0] ?? "")
    ) {
      pairs.push({ before, after });
    }
  }
  return pairs;
}

function patchPaths(header: string, metadata: ReadonlyMap<string, string>) {
  const oldMarker = metadata.get("--- ");
  const newMarker = metadata.get("+++ ");
  const deleted = newMarker === "/dev/null";
  const added = oldMarker === "/dev/null";
  const copied = metadata.has("copy from ") || metadata.has("copy to ");
  const oldName = metadata.get(copied ? "copy from " : "rename from ");
  const newName = metadata.get(copied ? "copy to " : "rename to ");

  if ((oldName === undefined) !== (newName === undefined) || (added && deleted)) return null;

  const before =
    oldName !== undefined
      ? decodeGitPath(oldName)
      : oldMarker !== undefined && !added
        ? decodeGitPath(oldMarker.replace(/\t$/, ""))
        : undefined;
  const after =
    newName !== undefined
      ? decodeGitPath(newName)
      : newMarker !== undefined && !deleted
        ? decodeGitPath(newMarker.replace(/\t$/, ""))
        : undefined;
  if ((oldName !== undefined || (oldMarker !== undefined && !added)) && before === undefined)
    return null;
  if ((newName !== undefined || (newMarker !== undefined && !deleted)) && after === undefined)
    return null;

  const candidates = headerPairs(header).filter(
    (pair) =>
      (before === undefined ||
        (oldName === undefined ? pair.before : pair.before.slice(2)) === before) &&
      (after === undefined || (newName === undefined ? pair.after : pair.after.slice(2)) === after),
  );
  const pair =
    candidates.length === 1
      ? candidates[0]
      : candidates.find((candidate) => candidate.before.slice(2) === candidate.after.slice(2));
  if (pair === undefined) return null;
  const paths = { before: pair.before.slice(2), after: pair.after.slice(2) };
  if (!isRepoPatchPath(paths.before) || !isRepoPatchPath(paths.after)) return null;
  if (deleted) return [paths.before];
  if (added || copied || paths.before === paths.after) return [paths.after];
  return [paths.before, paths.after];
}

export function pathsFromUnifiedDiff(diff: string) {
  const paths = new Set<string>();
  const metadata = new Map<string, string>();
  let header: string | undefined;
  let inMetadata = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith(DIFF_HEADER)) {
      if (header !== undefined) {
        const touched = patchPaths(header, metadata);
        if (touched === null) return [];
        for (const path of touched) paths.add(path);
      }
      header = line.slice(DIFF_HEADER.length);
      metadata.clear();
      inMetadata = true;
    } else if (inMetadata && (line.startsWith("@@") || line === "GIT binary patch")) {
      inMetadata = false;
    } else if (inMetadata) {
      const marker = ["--- ", "+++ ", "rename from ", "rename to ", "copy from ", "copy to "].find(
        (prefix) => line.startsWith(prefix),
      );
      if (marker !== undefined) metadata.set(marker, line.slice(marker.length));
    }
  }
  if (header !== undefined) {
    const touched = patchPaths(header, metadata);
    if (touched === null) return [];
    for (const path of touched) paths.add(path);
  }
  return [...paths];
}
