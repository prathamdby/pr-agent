import { randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { chmod, lstat, mkdtemp, open, readlink, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { AppError, errorCode } from "../../errors/appError.ts";
import { readFromPinnedHandle } from "../../prWorkspace/workspaceVfs.ts";
import {
  LOCAL_WORKSPACE_READ_MAX_LINE_CHARACTERS,
  LOCAL_WORKSPACE_READ_SPILL_TAIL_BYTES,
  LOCAL_WORKSPACE_READ_SPILL_THRESHOLD_BYTES,
  READ_SPILL_FILENAME_PREFIX,
} from "../../settings/index.ts";

export { READ_SPILL_FILENAME_PREFIX };
export const READ_SPILL_DIR_PREFIX = "pr-agent-spill-";

export const MISSING_FROM_CHECKOUT_REASON = "Path is missing from the checkout.";
export const BINARY_FILE_REASON = "Binary file cannot be read as text.";
const BINARY_SAMPLE_BYTES = 8192;
const RESPONSE_BYTE_BUDGET_TRUNCATION_REASON = "response byte budget exceeded";

export type CappedTextOutput = {
  readonly content: string;
  readonly truncated: boolean;
  readonly returnedBytes: number;
  readonly totalBytes?: number;
  readonly overageBytes?: number;
  readonly truncationReason?: string;
};

export function capTextOutput(
  text: string,
  maxBytes: number,
  truncationReason: string,
): CappedTextOutput {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) return { content: text, truncated: false, returnedBytes: totalBytes };
  const buf = Buffer.from(text, "utf8");
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  const content = buf.subarray(0, end).toString("utf8");
  const returnedBytes = Buffer.byteLength(content, "utf8");
  return {
    content,
    truncated: true,
    returnedBytes,
    totalBytes,
    overageBytes: totalBytes - returnedBytes,
    truncationReason,
  };
}

export function shouldSpillToFile(bytes: number, threshold: number): boolean {
  return (
    Number.isFinite(bytes) &&
    Number.isFinite(threshold) &&
    bytes >= 0 &&
    threshold >= 0 &&
    bytes > threshold
  );
}

export type FileReadWindowParams = {
  readonly startLine?: number;
  readonly maxLines?: number;
};

export type FileReadOutput = {
  readonly content: string;
  readonly size: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly truncated: boolean;
  readonly returnedBytes: number;
  readonly truncationReason?: string;
  readonly resumeStartLine?: number;
  readonly clampedLines?: readonly number[];
  readonly note?: string;
};

function clampLongLinePrefix(line: string): string {
  let keep = LOCAL_WORKSPACE_READ_MAX_LINE_CHARACTERS;
  if (keep > 0 && keep < line.length) {
    const prev = line.charCodeAt(keep - 1);
    const next = line.charCodeAt(keep);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) keep -= 1;
  }
  return line.slice(0, keep);
}

function clampLongLines(
  lines: readonly string[],
  lineNumberOffset = 0,
): { readonly lines: string[]; readonly clampedLines: number[] } | null {
  let clamped: string[] | null = null;
  const clampedLines: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line != null && line.length > LOCAL_WORKSPACE_READ_MAX_LINE_CHARACTERS) {
      if (clamped === null) clamped = [...lines];
      const prefix = clampLongLinePrefix(line);
      const lineNumber = lineNumberOffset + index + 1;
      clamped[index] =
        `${prefix}… [line ${lineNumber} clamped: ${line.length - prefix.length} of ${line.length} characters elided]`;
      clampedLines.push(lineNumber);
    }
  }
  return clamped === null ? null : { lines: clamped, clampedLines };
}

function isMidLineByteCut(fullText: string, capped: CappedTextOutput): boolean {
  if (!capped.truncated || capped.content.length === 0 || capped.content.endsWith("\n"))
    return false;
  return fullText[capped.content.length] !== "\n";
}

function mergeClampedLines(
  prefixClamped: readonly number[],
  byteCutLine: number | undefined,
): readonly number[] {
  if (byteCutLine === undefined || prefixClamped.includes(byteCutLine)) return prefixClamped;
  return [...prefixClamped, byteCutLine].toSorted((a, b) => a - b);
}

function formatClampedLinesNote(clampedLines: readonly number[]): string {
  if (clampedLines.length === 1) {
    const line = clampedLines[0];
    return `Line ${line} was clamped to a prefix; read with startLine ${line}, maxLines 1 to inspect the full line (up to the response byte budget).`;
  }
  const preview =
    clampedLines.length <= 10
      ? clampedLines.join(", ")
      : `${clampedLines.slice(0, 10).join(", ")} (+${clampedLines.length - 10} more)`;
  return `Lines ${preview} were clamped to prefixes; read a specific line with startLine N, maxLines 1 to inspect the full line (up to the response byte budget).`;
}

function emptyFileReadOutput(size: number, note?: string): FileReadOutput {
  return {
    content: "",
    size,
    startLine: 0,
    endLine: 0,
    truncated: false,
    returnedBytes: 0,
    ...(note !== undefined ? { note } : {}),
  };
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [""];
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

function endLineForText(text: string): number {
  if (text.length === 0) return 0;
  let endLine = 1;
  let idx = text.indexOf("\n");
  while (idx !== -1) {
    endLine += 1;
    idx = text.indexOf("\n", idx + 1);
  }
  if (text.endsWith("\n")) endLine -= 1;
  return Math.max(1, endLine);
}

export function readTextWithOutputBudget(
  text: string,
  maxResponseBytes: number,
  window?: FileReadWindowParams,
): FileReadOutput {
  const size = Buffer.byteLength(text, "utf8");
  if (size === 0) return emptyFileReadOutput(size);
  const hasLineWindow = window?.startLine != null || window?.maxLines != null;
  const lines = splitLines(text);

  if (!hasLineWindow) {
    const clamped = clampLongLines(lines);
    const body =
      clamped === null ? text : clamped.lines.join("\n") + (text.endsWith("\n") ? "\n" : "");
    const capped = capTextOutput(body, maxResponseBytes, RESPONSE_BYTE_BUDGET_TRUNCATION_REASON);
    const endLine = endLineForText(capped.content);
    const shownPrefixClamped = clamped?.clampedLines.filter((line) => line <= endLine) ?? [];
    const byteCutLine = endLine > 0 && isMidLineByteCut(body, capped) ? endLine : undefined;
    const clampedLines = mergeClampedLines(shownPrefixClamped, byteCutLine);
    const resumeStartLine = byteCutLine ?? endLine + 1;
    const notes: string[] = [];
    if (capped.truncated) {
      notes.push(
        `Truncated by the response byte budget at line ${endLine} of ${lines.length}. Resume with startLine ${resumeStartLine}${byteCutLine !== undefined ? " (the last shown line may be cut off)." : "."}`,
      );
    }
    if (shownPrefixClamped.length > 0) notes.push(formatClampedLinesNote(shownPrefixClamped));
    const note = notes.length > 0 ? notes.join(" ") : undefined;
    return {
      content: capped.content,
      size,
      startLine: 1,
      endLine,
      truncated: capped.truncated,
      returnedBytes: capped.returnedBytes,
      ...(capped.truncationReason ? { truncationReason: capped.truncationReason } : {}),
      ...(clampedLines.length > 0 ? { clampedLines } : {}),
      ...(capped.truncated ? { resumeStartLine } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  }

  if (window.startLine != null && window.startLine > lines.length) {
    return emptyFileReadOutput(
      size,
      `startLine ${window.startLine} is beyond the end of the file (${lines.length} lines total). Retry with startLine <= ${lines.length}.`,
    );
  }

  const singleLineRequest = window.maxLines === 1;
  const startIdx = Math.max(0, Math.min(lines.length, (window.startLine ?? 1) - 1));
  const endIdxExclusive =
    window.maxLines == null
      ? lines.length
      : Math.min(lines.length, startIdx + Math.max(0, window.maxLines));
  const rawSelected = lines.slice(startIdx, endIdxExclusive);
  const clamped = singleLineRequest ? null : clampLongLines(rawSelected, startIdx);
  const selected = clamped?.lines ?? rawSelected;
  const startLine = lines.length === 0 ? 0 : startIdx + 1;
  let endLine = lines.length === 0 ? 0 : startIdx + selected.length;
  const lineWindowTruncated = endIdxExclusive < lines.length;

  const selectedText = selected.join("\n");
  const capped = capTextOutput(
    selectedText,
    maxResponseBytes,
    RESPONSE_BYTE_BUDGET_TRUNCATION_REASON,
  );
  if (capped.truncated && selected.length > 0) {
    endLine =
      capped.content.length === 0 ? startLine - 1 : startLine + endLineForText(capped.content) - 1;
  }

  const truncated = capped.truncated || lineWindowTruncated;
  const truncationReason =
    capped.truncationReason ?? (lineWindowTruncated ? "line window limit exceeded" : undefined);
  const shownPrefixClamped =
    clamped?.clampedLines.filter((line) => line >= startLine && line <= endLine) ?? [];
  const byteCutLine =
    endLine >= startLine && isMidLineByteCut(selectedText, capped) ? endLine : undefined;
  const clampedLines = mergeClampedLines(shownPrefixClamped, byteCutLine);

  const notes: string[] = [];
  let resumeStartLine: number | undefined;
  if (capped.truncated) {
    if (singleLineRequest) {
      if (startLine < lines.length) resumeStartLine = startLine + 1;
      notes.push(
        `Line ${startLine} exceeded the response byte budget (showing ${capped.content.length} of ${selected[0]?.length ?? 0} characters); the rest of this line cannot be reached with readWorkspaceFile.${resumeStartLine !== undefined ? ` Resume at line ${resumeStartLine} with startLine ${resumeStartLine}.` : ""}`,
      );
    } else {
      resumeStartLine = byteCutLine ?? endLine + 1;
      notes.push(
        `Truncated by the response byte budget at line ${endLine} of ${lines.length}. Resume with startLine ${resumeStartLine}${byteCutLine !== undefined ? " (the last shown line may be cut off)." : "."}`,
      );
    }
  } else if (lineWindowTruncated) {
    resumeStartLine = endLine + 1;
    notes.push(
      `Line window ended at line ${endLine} of ${lines.length}. Resume with startLine ${endLine + 1}.`,
    );
  }
  if (shownPrefixClamped.length > 0) notes.push(formatClampedLinesNote(shownPrefixClamped));
  const note = notes.length > 0 ? notes.join(" ") : undefined;

  return {
    content: capped.content,
    size,
    startLine,
    endLine,
    truncated,
    returnedBytes: capped.returnedBytes,
    ...(truncationReason ? { truncationReason } : {}),
    ...(clampedLines.length > 0 ? { clampedLines } : {}),
    ...(resumeStartLine !== undefined ? { resumeStartLine } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

export type WorkspaceTextFileRefusal = {
  readonly refused: true;
  readonly refusalKind: "missing" | "special" | "too-large" | "binary";
  readonly reason: string;
};

export type WorkspaceTextFileReadResult =
  | WorkspaceTextFileRefusal
  | {
      readonly refused?: undefined;
      readonly size: number;
      readonly content: string;
      readonly note?: string;
    };

function specialFileKind(info: Stats): string | undefined {
  if (info.isFile()) return undefined;
  if (info.isDirectory()) return "a directory";
  if (info.isFIFO()) return "a FIFO (named pipe)";
  if (info.isSocket()) return "a socket";
  if (info.isCharacterDevice()) return "a character device";
  if (info.isBlockDevice()) return "a block device";
  return "a special (non-regular) file";
}

function checkStatForRead(
  info: Stats,
  maxFileBytes: number,
): WorkspaceTextFileRefusal | { readonly refused?: undefined; readonly size: number } {
  const fileKind = specialFileKind(info);
  if (fileKind !== undefined) {
    return {
      refused: true,
      refusalKind: "special",
      reason: `Path is ${fileKind}, not a regular file; no read was attempted.`,
    };
  }
  if (info.size > maxFileBytes) {
    return {
      refused: true,
      refusalKind: "too-large",
      reason: `File exceeds ${maxFileBytes} byte read limit.`,
    };
  }
  return { size: info.size };
}

async function lstatReadTarget(
  fullPath: string,
  maxFileBytes: number,
): Promise<
  | WorkspaceTextFileRefusal
  | { readonly refused?: undefined; readonly realPath: string; readonly size: number }
> {
  const entry = await lstat(fullPath).catch(() => null);
  if (!entry)
    return { refused: true, refusalKind: "missing", reason: MISSING_FROM_CHECKOUT_REASON };
  if (entry.isSymbolicLink()) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "symlink_escape",
      message: `Symlink escape blocked: ${fullPath}`,
      context: { path: fullPath },
    });
  }
  const checked = checkStatForRead(entry, maxFileBytes);
  if (checked.refused) return checked;
  const realPath = await realpath(fullPath).catch(() => null);
  if (realPath === null) {
    return { refused: true, refusalKind: "missing", reason: MISSING_FROM_CHECKOUT_REASON };
  }
  return { realPath, size: checked.size };
}

export async function refuseWorkspaceTextFileRead(
  fullPath: string,
  maxFileBytes: number,
): Promise<WorkspaceTextFileRefusal | null> {
  const target = await lstatReadTarget(fullPath, maxFileBytes);
  return target.refused ? target : null;
}

export function normalizeTextFileEncoding(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
}

export async function readWorkspaceTextFile(
  fullPath: string,
  maxFileBytes: number,
): Promise<WorkspaceTextFileReadResult> {
  const target = await lstatReadTarget(fullPath, maxFileBytes);
  if (target.refused) return target;
  let handle;
  try {
    handle = await open(
      target.realPath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW,
    );
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { refused: true, refusalKind: "missing", reason: MISSING_FROM_CHECKOUT_REASON };
    }
    if (code === "ELOOP") {
      throw new AppError({
        domain: "pr_workspace",
        kind: "symlink_escape",
        message: `Symlink escape blocked: ${fullPath}`,
        context: { path: fullPath },
      });
    }
    throw error;
  }
  try {
    if (process.platform === "linux") {
      const fdPath = await readlink(`/proc/self/fd/${handle.fd}`);
      if (fdPath !== target.realPath) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "symlink_escape",
          message: `Workspace path changed while opening: ${fullPath}`,
          context: { path: fullPath },
        });
      }
    }
    const fdStat = await handle.stat();
    const fdChecked = checkStatForRead(fdStat, maxFileBytes);
    if (fdChecked.refused) return fdChecked;
    const { buffer, truncated } = await readFromPinnedHandle(handle, maxFileBytes);
    if (truncated) {
      return {
        refused: true,
        refusalKind: "too-large",
        reason: `File exceeds ${maxFileBytes} byte read limit.`,
      };
    }
    const content = normalizeTextFileEncoding(buffer.toString("utf8"));
    return {
      size: buffer.length,
      content,
      ...(buffer.length === 0 ? { note: "File is empty (0 bytes)." } : {}),
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export type BudgetedWorkspaceTextFileRead =
  | WorkspaceTextFileRefusal
  | (FileReadOutput & { readonly refused?: undefined });

export type TextSpillScope = {
  readonly workItemId: string;
  readonly toolCall: string;
  readonly spillDir?: string;
};

export type SpilledWorkspaceTextFileRead = {
  readonly refused?: undefined;
  readonly spilled: true;
  readonly path: string;
  readonly spillPath: string;
  readonly size: number;
  readonly tail: string;
  readonly truncated: true;
  readonly note: string;
};

export async function readBudgetedWorkspaceTextFile(
  fullPath: string,
  opts: {
    readonly maxFileBytes: number;
    readonly maxResponseBytes: number;
    readonly window?: FileReadWindowParams;
    readonly spillTailBytes?: number;
    readonly spillScope?: TextSpillScope;
  },
): Promise<BudgetedWorkspaceTextFileRead | SpilledWorkspaceTextFileRead> {
  const result = await readWorkspaceTextFile(fullPath, opts.maxFileBytes);
  if (result.refused) return result;
  if (result.content.slice(0, BINARY_SAMPLE_BYTES).includes("\0")) {
    return { refused: true, refusalKind: "binary", reason: BINARY_FILE_REASON };
  }
  const readOutput = readTextWithOutputBudget(result.content, opts.maxResponseBytes, opts.window);
  const note = [result.note, readOutput.note].filter(Boolean).join(" ");
  const budgeted: BudgetedWorkspaceTextFileRead = { ...readOutput, ...(note ? { note } : {}) };
  if (
    !budgeted.truncated ||
    budgeted.truncationReason !== RESPONSE_BYTE_BUDGET_TRUNCATION_REASON ||
    opts.spillScope === undefined ||
    !shouldSpillToFile(budgeted.size, LOCAL_WORKSPACE_READ_SPILL_THRESHOLD_BYTES)
  ) {
    return budgeted;
  }
  return spillTextToSessionFile(result.content, opts.spillScope, {
    tailBytes: opts.spillTailBytes,
  });
}

export async function createPrivateSpillDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), READ_SPILL_DIR_PREFIX));
  await chmod(dir, 0o700);
  return dir;
}

export async function spillTextToSessionFile(
  text: string,
  scope: TextSpillScope,
  opts?: { readonly tailBytes?: number },
): Promise<SpilledWorkspaceTextFileRead> {
  const tailBytes = opts?.tailBytes ?? LOCAL_WORKSPACE_READ_SPILL_TAIL_BYTES;
  const size = Buffer.byteLength(text, "utf8");
  const cleanWorkItem = scope.workItemId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) || "call";
  const cleanToolCall = scope.toolCall.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) || "call";
  const spillDir = scope.spillDir ?? (await createPrivateSpillDir());
  const spillPath = join(
    spillDir,
    `${READ_SPILL_FILENAME_PREFIX}${cleanWorkItem}-${cleanToolCall}-${randomUUID().slice(0, 8)}.txt`,
  );
  const handle = await open(
    spillPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(text, { encoding: "utf8" });
  } finally {
    await handle.close();
  }
  const buf = Buffer.from(text, "utf8");
  let tail: string;
  if (buf.length <= tailBytes) {
    tail = text;
  } else {
    let start = buf.length - tailBytes;
    while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
    tail = buf.subarray(start).toString("utf8");
  }
  return {
    spilled: true,
    path: spillPath,
    spillPath,
    size,
    tail,
    truncated: true,
    note: `Output (${size} bytes) exceeded the spill threshold; full text spilled to ${spillPath}. Spilled content is not read evidence — re-read the source path via readWorkspaceFile with explicit startLine/maxLines before citing any line in a finding.`,
  };
}

export async function disposeSpillFile(spillPath: string) {
  const base = basename(spillPath);
  if (!base.startsWith(READ_SPILL_FILENAME_PREFIX)) return;
  await rm(spillPath, { force: true });
  const parent = dirname(spillPath);
  if (basename(parent).startsWith(READ_SPILL_DIR_PREFIX)) {
    await rmdir(parent).catch(() => undefined);
  }
}
