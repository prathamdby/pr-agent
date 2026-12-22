import type { ReactNode } from "react";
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
  stackLabel: {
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
  const chassis = {
    primary: cx("btn btn-primary btn-leading", sx(styles.primary)),
    secondary: prefix
      ? cx("btn btn-secondary", sx(styles.secondaryPrefix))
      : "btn btn-secondary btn-trailing",
    ghost: cx("btn btn-ghost", sx(styles.ghost)),
  }[variant];

  const icon = (
    <span className={cx("swap", sx(styles.iconSwap))} aria-hidden="true">
      <span data-copy-icon="idle" data-shown="true" className={sx(shared.gridCenter)}>
        <Copy
          className={
            iconAfter ? sx(styles.iconAfterBase, styles.iconAfterIdle) : sx(styles.iconInlineBase)
          }
        />
      </span>
      <span data-copy-icon="done" data-shown="false" className={sx(shared.gridCenter)}>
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
      <button type="button" data-copy-text={text} data-copied="false" className={chassis}>
        {prefix}
        {iconAfter ? null : icon}
        <span className={sx(styles.labelGrid)}>
          <span className={cx("copy-label-idle", sx(styles.stackLabel))}>
            {label}
            {targetText}
          </span>
          <span className={cx("copy-label-done", sx(styles.stackLabel))}>
            Copied
            {targetText}
          </span>
        </span>
        {iconAfter ? icon : null}
      </button>
      <span role="status" className={sx(shared.srOnly)} />
    </>
  );
}
