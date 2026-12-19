import * as stylex from "@stylexjs/stylex";

export function cx(...parts: ReadonlyArray<string | false | null | undefined>) {
  return parts
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
}

export type StyleArg = stylex.CompiledStyles;

export function sx(...styles: ReadonlyArray<StyleArg | false | null | undefined>) {
  return stylex.props(...styles).className ?? "";
}
