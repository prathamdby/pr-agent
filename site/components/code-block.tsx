import type { ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { CopyButton } from "@/components/copy-button";
import { Terminal } from "@/components/icons-deferred";
import { ScrollArea } from "@/components/scroll-area";
import { shadows } from "../styles/shadows.stylex";
import { sx } from "@/lib/ui";

type Language = "bash" | "dotenv";

type CodeBlockProps = {
  readonly label: string;
  readonly code: string;
  readonly language: Language;
};

const styles = stylex.create({
  figure: {
    borderRadius: "var(--radius-lg)",
    backgroundColor: "var(--color-surface-raised)",
    padding: "var(--spacing-inset-xs)",
    boxShadow: shadows.ring,
  },
  caption: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "var(--spacing-related)",
    paddingInline: "var(--spacing-inline)",
    paddingTop: "var(--spacing-hair)",
    paddingBottom: "var(--spacing-inline)",
  },
  labelWrap: {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--spacing-inline)",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    fontWeight: 500,
    color: "var(--color-text-secondary)",
  },
  terminal: {
    width: "0.875rem",
    height: "0.875rem",
  },
  viewport: {
    borderRadius: "var(--radius-sm)",
    backgroundColor: "var(--color-surface)",
    padding: "var(--spacing-inset-sm)",
    fontSize: "var(--text-label)",
    lineHeight: "var(--leading-body)",
    boxShadow: shadows.soft,
  },
  line: {
    display: "block",
  },
  lineWrap: {
    display: "block",
    whiteSpace: "pre-wrap",
  },
  muted: {
    color: "var(--color-text-tertiary)",
  },
  accent: {
    color: "var(--color-accent-text)",
  },
  text: {
    color: "var(--color-text)",
  },
  secondary: {
    color: "var(--color-text-secondary)",
  },
});

function highlight(code: string, language: Language) {
  return code.split("\n").map((line, index) => {
    const key = `${index}-${line}`;
    if (language === "bash") {
      if (line.startsWith("#")) {
        return (
          <span key={key} className={sx(styles.lineWrap, styles.muted)}>
            {line}
          </span>
        );
      }
      const [head, ...tail] = line.split(" ");
      return (
        <span key={key} className={sx(styles.line)}>
          <span className={sx(styles.accent)}>{head}</span>
          {tail.length > 0 ? <span className={sx(styles.text)}>{` ${tail.join(" ")}`}</span> : null}
        </span>
      );
    }
    const separator = line.indexOf("=");
    if (separator === -1) {
      return (
        <span key={key} className={sx(styles.line, styles.text)}>
          {line}
        </span>
      );
    }
    return (
      <span key={key} className={sx(styles.line)}>
        <span className={sx(styles.accent)}>{line.slice(0, separator)}</span>
        <span className={sx(styles.muted)}>=</span>
        <span className={sx(styles.secondary)}>{line.slice(separator + 1)}</span>
      </span>
    );
  }) as ReactNode[];
}

export function CodeBlock({ label, code, language }: CodeBlockProps) {
  return (
    <figure className={sx(styles.figure)}>
      <figcaption className={sx(styles.caption)}>
        <span className={sx(styles.labelWrap)}>
          <Terminal className={sx(styles.terminal)} />
          {label}
        </span>
        <CopyButton text={code} target={`${label} snippet`} />
      </figcaption>
      <ScrollArea axis="x" as="pre" viewportClassName={sx(styles.viewport)}>
        <code>{highlight(code, language)}</code>
      </ScrollArea>
    </figure>
  );
}
