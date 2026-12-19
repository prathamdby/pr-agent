import { useEffect, useState, type ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { Check, Copy } from "@/components/icons";
import { shared } from "@/styles/shared";
import { cx, sx } from "@/lib/ui";

type CopyButtonProps = {
  readonly text: string;
  readonly label?: string;
  readonly variant?: "ghost" | "primary" | "secondary";
  readonly iconAfter?: boolean;
  readonly prefix?: ReactNode;
  readonly target?: string;
};

const styles = stylex.create({
  primary: {
    height: "2.25rem",
    borderRadius: "var(--radius-sm)",
    fontSize: "var(--text-label)",
  },
  secondaryPrefix: {
    paddingInline: "var(--spacing-related)",
  },
  ghost: {
    height: "1.75rem",
    gap: "var(--spacing-hair)",
    borderRadius: "var(--radius-xs)",
    paddingInline: "var(--spacing-inline)",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
  },
  iconSwap: {
    width: "1rem",
    height: "1rem",
  },
  iconAfterBase: {
    width: "1rem",
    height: "1rem",
  },
  iconAfterIdle: {
    color: "var(--color-text-tertiary)",
  },
  iconAfterDone: {
    color: "var(--color-success)",
  },
  iconInlineBase: {
    width: "0.875rem",
    height: "0.875rem",
  },
  iconInlineDone: {
    width: "0.875rem",
    height: "0.875rem",
    color: "var(--color-success)",
  },
  labelGrid: {
    display: "grid",
  },
  hiddenLabel: {
    visibility: "hidden",
    gridColumnStart: "1",
    gridRowStart: "1",
  },
  visibleLabel: {
    gridColumnStart: "1",
    gridRowStart: "1",
  },
});

export function CopyButton({
  text,
  label = "Copy",
  variant = "ghost",
  iconAfter = false,
  prefix,
  target,
}: CopyButtonProps) {
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  const copied = copiedAt !== null;

  useEffect(() => {
    if (copiedAt === null) {
      return undefined;
    }
    const timer = setTimeout(() => setCopiedAt(null), 1600);
    return () => clearTimeout(timer);
  }, [copiedAt]);

  const copy = () => {
    navigator.clipboard
      .writeText(text)
      .then(() => setCopiedAt(Date.now()))
      .catch(() => {});
  };

  const chassis = {
    primary: cx("btn btn-primary btn-leading", sx(styles.primary)),
    secondary: prefix
      ? cx("btn btn-secondary", sx(styles.secondaryPrefix))
      : "btn btn-secondary btn-trailing",
    ghost: cx("btn btn-ghost", sx(styles.ghost)),
  }[variant];

  const icon = (
    <span className={cx("swap", sx(styles.iconSwap))} aria-hidden="true">
      <span data-shown={!copied} className={sx(shared.gridCenter)}>
        <Copy
          className={
            iconAfter ? sx(styles.iconAfterBase, styles.iconAfterIdle) : sx(styles.iconInlineBase)
          }
        />
      </span>
      <span data-shown={copied} className={sx(shared.gridCenter)}>
        <Check
          className={
            iconAfter ? sx(styles.iconAfterBase, styles.iconAfterDone) : sx(styles.iconInlineDone)
          }
        />
      </span>
    </span>
  );

  const targetText = target ? <span className={sx(shared.srOnly)}> {target}</span> : null;

  return (
    <>
      <button type="button" onClick={copy} data-copied={copied} className={chassis}>
        {prefix}
        {iconAfter ? null : icon}
        <span className={sx(styles.labelGrid)}>
          <span className={sx(copied ? styles.hiddenLabel : styles.visibleLabel)}>
            {label}
            {targetText}
          </span>
          <span className={sx(copied ? styles.visibleLabel : styles.hiddenLabel)}>
            Copied
            {targetText}
          </span>
        </span>
        {iconAfter ? icon : null}
      </button>
      <span role="status" className={sx(shared.srOnly)}>
        {copied ? "Copied to clipboard" : ""}
      </span>
    </>
  );
}
