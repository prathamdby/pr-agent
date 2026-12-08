import {
  DESCRIPTION_AGENT_BODY_BEGIN,
  DESCRIPTION_AGENT_BODY_END,
  DESCRIPTION_AGENT_HEADER,
} from "../../settings/index.ts";

const BODY_TOKEN = new RegExp(
  String.raw`^(?: {0,3}(\x60{3,}|~{3,})([^\r\n]*)|(${DESCRIPTION_AGENT_BODY_BEGIN}|${DESCRIPTION_AGENT_BODY_END}|${DESCRIPTION_AGENT_HEADER}))(?=\r?$)`,
  "gm",
);

type Boundary = { marker: string; index: number };

const rewindTo = <T>(items: T[], checkpoint: number) => items.splice(checkpoint);

function bodyBoundaries(body: string) {
  const boundaries: Boundary[] = [];
  let fence: { delimiter: string; boundariesBeforeOpen: number } | undefined;
  for (const { 1: delimiter, 2: info = "", 3: marker, index } of body.matchAll(BODY_TOKEN)) {
    if (marker) {
      boundaries.push({ marker, index });
    } else if (!fence) {
      if (delimiter[0] === "~" || !info.includes("`")) {
        fence = { delimiter, boundariesBeforeOpen: boundaries.length };
      }
    } else if (delimiter.startsWith(fence.delimiter) && info.trim() === "") {
      rewindTo(boundaries, fence.boundariesBeforeOpen);
      fence = undefined;
    }
  }
  return boundaries;
}

type ManagedSpan = {
  start: number;
  end: number;
  contentStart: number;
  contentEnd: number;
};

function managedDescriptionSpans(body: string) {
  const spans: ManagedSpan[] = [];
  const open: { start: number; nested: boolean; spansBeforeOpen: number }[] = [];
  let legacyStart: number | undefined;
  let marked = false;
  for (const { marker: boundary, index } of bodyBoundaries(body)) {
    if (boundary === DESCRIPTION_AGENT_HEADER) {
      legacyStart ??= index;
      continue;
    }
    marked = true;
    if (boundary === DESCRIPTION_AGENT_BODY_BEGIN) {
      const parent = open.at(-1);
      if (parent) parent.nested = true;
      open.push({ start: index, nested: false, spansBeforeOpen: spans.length });
      continue;
    }
    const start = open.pop();
    if (!start) continue;
    if (start.nested) {
      rewindTo(spans, start.spansBeforeOpen);
      continue;
    }
    spans.push({
      start: start.start,
      end: index + DESCRIPTION_AGENT_BODY_END.length,
      contentStart: start.start + DESCRIPTION_AGENT_BODY_BEGIN.length,
      contentEnd: index,
    });
  }
  if (!marked && legacyStart !== undefined) {
    spans.push({
      start: legacyStart,
      end: body.length,
      contentStart: legacyStart,
      contentEnd: body.length,
    });
  }
  return spans;
}

function replaceManagedSpans(body: string, spans: ManagedSpan[], block: string) {
  const output: string[] = [];
  let cursor = 0;
  for (const [index, span] of spans.entries()) {
    output.push(body.slice(cursor, span.start));
    if (index === 0) output.push(block);
    cursor = span.end;
  }
  output.push(body.slice(cursor));
  return output.join("");
}

export function wrapDescriptionAgentBlock(agentBlock: string) {
  const content = agentBlock
    .trim()
    .replaceAll(DESCRIPTION_AGENT_BODY_BEGIN, DESCRIPTION_AGENT_BODY_BEGIN.replace("<", "&lt;"))
    .replaceAll(DESCRIPTION_AGENT_BODY_END, DESCRIPTION_AGENT_BODY_END.replace("<", "&lt;"));
  return `${DESCRIPTION_AGENT_BODY_BEGIN}\n${content}\n${DESCRIPTION_AGENT_BODY_END}`;
}

export function extractUserAuthoredPrBody(body: string | null | undefined) {
  const current = body ?? "";
  return replaceManagedSpans(current, managedDescriptionSpans(current), "").trim();
}

export function prBodyHasAgentDescriptionBlock(body: string | null | undefined) {
  return managedDescriptionSpans(body ?? "").length > 0;
}

export function extractAgentDescriptionBlock(body: string | null | undefined) {
  const current = body ?? "";
  const [span] = managedDescriptionSpans(current);
  return span ? current.slice(span.contentStart, span.contentEnd).trim() || null : null;
}

export function mergeDescriptionIntoPrBody(params: {
  currentBody: string | null | undefined;
  agentBlock: string;
}) {
  const current = params.currentBody ?? "";
  const block = wrapDescriptionAgentBlock(params.agentBlock);
  const spans = managedDescriptionSpans(current);
  if (spans.length > 0) return replaceManagedSpans(current, spans, block);
  return current === "" ? block : `${current}\n\n${block}`;
}
