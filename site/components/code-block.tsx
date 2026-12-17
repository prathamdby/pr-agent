import type { ReactNode } from "react";
import { CopyButton } from "@/components/copy-button";
import { Terminal } from "@/components/icons-deferred";
import { ScrollArea } from "@/components/scroll-area";

type Language = "bash" | "dotenv";

type CodeBlockProps = {
  readonly label: string;
  readonly code: string;
  readonly language: Language;
};

function highlight(code: string, language: Language) {
  return ((pinnedReturn: ReactNode[]) => pinnedReturn)(
    code.split("\n").map((line, index) => {
      const key = `${index}-${line}`;
      if (language === "bash") {
        if (line.startsWith("#")) {
          return (
            <span key={key} className="block whitespace-pre-wrap text-text-tertiary">
              {line}
            </span>
          );
        }
        const [head, ...tail] = line.split(" ");
        return (
          <span key={key} className="block">
            <span className="text-accent-text">{head}</span>
            {tail.length > 0 ? <span className="text-text"> {tail.join(" ")}</span> : null}
          </span>
        );
      }
      const separator = line.indexOf("=");
      if (separator === -1) {
        return (
          <span key={key} className="block text-text">
            {line}
          </span>
        );
      }
      return (
        <span key={key} className="block">
          <span className="text-accent-text">{line.slice(0, separator)}</span>
          <span className="text-text-tertiary">=</span>
          <span className="text-text-secondary">{line.slice(separator + 1)}</span>
        </span>
      );
    }),
  );
}

export function CodeBlock({ label, code, language }: CodeBlockProps) {
  return (
    <figure className="rounded-lg bg-surface-raised p-inset-xs shadow-ring">
      <figcaption className="flex items-center justify-between gap-related px-inline pt-hair pb-inline">
        <span className="inline-flex items-center gap-inline text-xs font-medium text-text-secondary">
          <Terminal className="size-3.5" />
          {label}
        </span>
        <CopyButton text={code} target={`${label} snippet`} />
      </figcaption>
      <ScrollArea
        axis="x"
        as="pre"
        viewportClassName="rounded-sm bg-surface p-inset-sm text-label leading-body shadow-soft"
      >
        <code>{highlight(code, language)}</code>
      </ScrollArea>
    </figure>
  );
}
