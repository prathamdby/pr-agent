function stripInlineComment(raw: string) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseDoubleQuoted(raw: string) {
  let out = "";
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"') {
      return { value: out, end: i + 1 };
    }
    if (ch === "\\") {
      i += 1;
      if (i >= raw.length) throw new Error("Unterminated escape in double-quoted string");
      const esc = raw[i];
      switch (esc) {
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        case "/":
          out += "/";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "0":
          out += "\0";
          break;
        case "u": {
          const hex = raw.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new Error(`Invalid unicode escape \\u${hex}`);
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
          break;
        }
        default:
          throw new Error(`Invalid escape sequence \\${esc}`);
      }
      continue;
    }
    out += ch;
  }
  throw new Error("Unterminated double-quoted string");
}

function parseSingleQuoted(raw: string) {
  let out = "";
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i += 1;
        continue;
      }
      return { value: out, end: i + 1 };
    }
    out += ch;
  }
  throw new Error("Unterminated single-quoted string");
}

function assertTrailingEmpty(rest: string) {
  const trimmed = rest.trimStart();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return;
  throw new Error(`Unexpected trailing characters: ${trimmed}`);
}

function parseFlowSequence(raw: string) {
  const items: unknown[] = [];
  let i = 1;
  const len = raw.length;
  while (i < len && (raw[i] === " " || raw[i] === "\t")) i += 1;
  if (i < len && raw[i] === "]") {
    assertTrailingEmpty(raw.slice(i + 1));
    return items;
  }
  while (i < len) {
    while (i < len && (raw[i] === " " || raw[i] === "\t")) i += 1;
    if (i >= len) throw new Error("Unterminated flow sequence");
    const ch = raw[i];
    if (ch === '"') {
      const parsed = parseDoubleQuoted(raw.slice(i));
      items.push(parsed.value);
      i += parsed.end;
    } else if (ch === "'") {
      const parsed = parseSingleQuoted(raw.slice(i));
      items.push(parsed.value);
      i += parsed.end;
    } else if (ch === "[") {
      let depth = 0;
      let inS = false;
      let inD = false;
      let j = i;
      for (; j < len; j += 1) {
        const c = raw[j];
        if (inD) {
          if (c === "\\") j += 1;
          else if (c === '"') inD = false;
        } else if (inS) {
          if (c === "'") {
            if (raw[j + 1] === "'") j += 1;
            else inS = false;
          }
        } else if (c === '"') inD = true;
        else if (c === "'") inS = true;
        else if (c === "[") depth += 1;
        else if (c === "]") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (depth !== 0) throw new Error("Unterminated nested flow sequence");
      items.push(parseFlowSequence(raw.slice(i, j + 1)));
      i = j + 1;
    } else {
      let j = i;
      while (j < len && raw[j] !== "," && raw[j] !== "]") j += 1;
      const token = raw.slice(i, j).trim();
      if (token.length === 0) throw new Error("Empty flow sequence item");
      items.push(parseScalar(token));
      i = j;
    }
    while (i < len && (raw[i] === " " || raw[i] === "\t")) i += 1;
    if (i < len && raw[i] === ",") {
      i += 1;
      while (i < len && (raw[i] === " " || raw[i] === "\t")) i += 1;
      if (i < len && raw[i] === "]") {
        assertTrailingEmpty(raw.slice(i + 1));
        return items;
      }
      continue;
    }
    if (i < len && raw[i] === "]") {
      assertTrailingEmpty(raw.slice(i + 1));
      return items;
    }
    throw new Error("Expected ',' or ']' in flow sequence");
  }
  throw new Error("Unterminated flow sequence");
}

function parseScalar(raw: string) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null as unknown;
  if (trimmed[0] === '"') {
    const parsed = parseDoubleQuoted(trimmed);
    assertTrailingEmpty(trimmed.slice(parsed.end));
    return parsed.value as unknown;
  }
  if (trimmed[0] === "'") {
    const parsed = parseSingleQuoted(trimmed);
    assertTrailingEmpty(trimmed.slice(parsed.end));
    return parsed.value as unknown;
  }
  if (trimmed[0] === "[") {
    return parseFlowSequence(trimmed) as unknown;
  }
  const clean = stripInlineComment(trimmed);
  if (clean.length === 0) return null as unknown;
  if (clean === "true" || clean === "True" || clean === "TRUE") return true as unknown;
  if (clean === "false" || clean === "False" || clean === "FALSE") return false as unknown;
  if (clean === "null" || clean === "Null" || clean === "NULL" || clean === "~")
    return null as unknown;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(clean)) {
    const num = Number(clean);
    if (Number.isFinite(num)) return num as unknown;
  }
  if (clean.startsWith("{") || clean.startsWith("}") || clean.startsWith("]")) {
    throw new Error(`Unsupported flow token: ${clean}`);
  }
  return clean as unknown;
}

type Line = {
  readonly indent: number;
  readonly text: string;
  readonly rawIndex: number;
};

function tokenizeLines(rawLines: readonly string[]) {
  const result: Line[] = [];
  for (let rawIndex = 0; rawIndex < rawLines.length; rawIndex += 1) {
    const raw = rawLines[rawIndex];
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") indent += 1;
    if (raw[indent] === "\t") throw new Error("Tabs are not allowed for indentation");
    const text = raw.slice(indent);
    if (text.length === 0 || text.startsWith("#")) continue;
    result.push({ indent, text, rawIndex });
  }
  return result;
}

function splitMappingEntry(text: string) {
  let key: string;
  let pos: number;
  if (text[0] === '"') {
    const parsed = parseDoubleQuoted(text);
    key = parsed.value;
    pos = parsed.end;
    while (pos < text.length && text[pos] === " ") pos += 1;
    if (text[pos] !== ":") return null;
  } else if (text[0] === "'") {
    const parsed = parseSingleQuoted(text);
    key = parsed.value;
    pos = parsed.end;
    while (pos < text.length && text[pos] === " ") pos += 1;
    if (text[pos] !== ":") return null;
  } else {
    pos = -1;
    for (let i = 0; i < text.length; i += 1) {
      if (
        text[i] === ":" &&
        (i + 1 === text.length || text[i + 1] === " " || text[i + 1] === "\t")
      ) {
        pos = i;
        break;
      }
    }
    if (pos <= 0) return null;
    key = text.slice(0, pos).trim();
    if (key.length === 0) return null;
  }
  return { key, rest: text.slice(pos + 1).trimStart() };
}

function isSequenceItem(text: string) {
  return text === "-" || text.startsWith("- ") || text.startsWith("-\t");
}

function parseBlockScalar(
  rawLines: readonly string[],
  startRawIndex: number,
  parentIndent: number,
  indicator: string,
) {
  const folded = indicator[0] === ">";
  const chomp = indicator.length > 1 ? indicator[1] : "";
  const collected: string[] = [];
  let blockIndent: number | undefined;
  let idx = startRawIndex;
  for (; idx < rawLines.length; idx += 1) {
    const raw = rawLines[idx];
    if (raw.trim().length === 0) {
      collected.push("");
      continue;
    }
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") indent += 1;
    if (indent <= parentIndent) break;
    if (blockIndent === undefined) blockIndent = indent;
    collected.push(raw.slice(Math.min(indent, blockIndent)));
  }
  if (chomp === "-") {
    while (collected.length > 0 && collected[collected.length - 1] === "") {
      collected.pop();
    }
  }
  const joined = folded ? collected.join(" ").trim() : collected.join("\n");
  const value =
    chomp === "-"
      ? joined.replace(/\n+$/, "")
      : chomp === "+"
        ? `${joined}\n`
        : `${joined.replace(/\n+$/, "")}\n`;
  return { value, nextRawIndex: idx };
}

export function parseFrontmatterYaml(source: string) {
  const rawLines = source.replaceAll("\r\n", "\n").split("\n");
  const lines = tokenizeLines(rawLines);
  if (lines.length === 0) return null as unknown;

  let cursor = 0;

  function parseBlockSequence(expectedIndent: number) {
    const items: unknown[] = [];
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.indent < expectedIndent) break;
      if (line.indent > expectedIndent) throw new Error("Unexpected indentation in sequence");
      if (!isSequenceItem(line.text)) break;
      const itemRest = line.text.slice(1).trimStart();
      cursor += 1;
      if (itemRest.length === 0 || itemRest.startsWith("#")) {
        if (cursor < lines.length && lines[cursor].indent > expectedIndent) {
          items.push(parseNode(lines[cursor].indent));
        } else {
          items.push(null);
        }
      } else {
        items.push(parseScalar(itemRest));
      }
    }
    return items;
  }

  function parseMapping(expectedIndent: number) {
    const result: Record<string, unknown> = {};
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.indent < expectedIndent) break;
      if (line.indent > expectedIndent) throw new Error("Unexpected indentation in mapping");
      const entry = splitMappingEntry(line.text);
      if (entry == null) throw new Error(`Invalid mapping entry: ${line.text}`);
      if (Object.hasOwn(result, entry.key)) {
        throw new Error(`Duplicate mapping key: ${entry.key}`);
      }
      cursor += 1;
      const cleanRest = stripInlineComment(entry.rest);
      if (
        cleanRest === "|" ||
        cleanRest === "|-" ||
        cleanRest === "|+" ||
        cleanRest === ">" ||
        cleanRest === ">-" ||
        cleanRest === ">+"
      ) {
        const block = parseBlockScalar(rawLines, line.rawIndex + 1, expectedIndent, cleanRest);
        result[entry.key] = block.value;
        while (cursor < lines.length && lines[cursor].rawIndex < block.nextRawIndex) {
          cursor += 1;
        }
        continue;
      }
      if (cleanRest.length > 0) {
        result[entry.key] = parseScalar(entry.rest);
        continue;
      }
      if (cursor < lines.length) {
        const next = lines[cursor];
        if (next.indent > expectedIndent) {
          result[entry.key] = parseNode(next.indent);
          continue;
        }
        if (next.indent === expectedIndent && isSequenceItem(next.text)) {
          result[entry.key] = parseBlockSequence(next.indent);
          continue;
        }
      }
      result[entry.key] = null;
    }
    return result;
  }

  function parseNode(expectedIndent: number) {
    const line = lines[cursor];
    if (isSequenceItem(line.text)) return parseBlockSequence(expectedIndent) as unknown;
    if (splitMappingEntry(line.text) != null) return parseMapping(expectedIndent) as unknown;
    cursor += 1;
    return parseScalar(line.text);
  }

  const root = parseNode(lines[0].indent);
  if (cursor < lines.length) {
    throw new Error(`Unexpected trailing YAML line: ${lines[cursor].text}`);
  }
  return root;
}
