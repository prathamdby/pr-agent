import type { ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { ButtonLink } from "@/components/button";
import { CodeBlock } from "@/components/code-block";
import { ArrowUpRight } from "@/components/icons";
import { Section, SectionHeading } from "@/components/section";
import {
  APP_FIELDS,
  COMPOSE_SNIPPET,
  ENV_SNIPPET,
  QUICKSTART_HEADING,
  QUICKSTART_INTRO,
  QUICKSTART_STEPS,
  SLASH_COMMANDS,
} from "@/lib/content";
import { DOCS_URL } from "@/lib/site";
import { cx, sx } from "@/lib/ui";
import { shadows } from "../styles/shadows.stylex";

type StepProps = {
  readonly n: string;
  readonly title: string;
  readonly body: string;
  readonly children: ReactNode;
};

const styles = stylex.create({
  steps: {
    marginTop: {
      default: "var(--spacing-block)",
      "@media (min-width: 40rem)": "var(--spacing-region)",
    },
    display: "flex",
    flexDirection: "column",
    gap: {
      default: "var(--spacing-cluster)",
      "@media (min-width: 40rem)": "var(--spacing-block)",
    },
    listStyle: "none",
    padding: 0,
  },
  step: {
    display: "grid",
    gap: {
      default: "var(--spacing-group)",
      "@media (min-width: 64rem)": "var(--spacing-cluster)",
    },
    padding: {
      default: "var(--spacing-inset-md)",
      "@media (min-width: 40rem)": "var(--spacing-inset-lg)",
    },
    gridTemplateColumns: {
      "@media (min-width: 64rem)": "minmax(0, 2fr) minmax(0, 3fr)",
    },
  },
  stepBadge: {
    display: "inline-flex",
    height: "1.75rem",
    rotate: "-2deg",
    alignItems: "center",
    borderRadius: "9999px",
    paddingInline: "var(--spacing-related)",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    fontWeight: "var(--font-weight-pill)",
    letterSpacing: "var(--tracking-pill)",
    whiteSpace: "nowrap",
    color: "var(--color-accent-text)",
    boxShadow: shadows.soft,
  },
  stepTitle: {
    marginTop: "var(--spacing-group)",
    fontSize: "1.25rem",
    lineHeight: "1.4",
    fontWeight: "var(--font-weight-title)",
    letterSpacing: "-0.015em",
    color: "var(--color-text)",
  },
  stepBody: {
    marginTop: "var(--spacing-related)",
    fontSize: "var(--text-ui)",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
  stepContent: {
    minWidth: 0,
  },
  headerIcon: {
    width: "1rem",
    height: "1rem",
    color: "var(--color-text-tertiary)",
  },
  fields: {
    borderRadius: "var(--radius-md)",
    backgroundColor: "var(--color-surface-raised)",
    paddingInline: "var(--spacing-inset-md)",
    boxShadow: shadows.ring,
    margin: 0,
  },
  field: {
    display: "grid",
    gap: {
      default: "var(--spacing-hair)",
      "@media (min-width: 40rem)": "var(--spacing-group)",
    },
    paddingBlock: "var(--spacing-group)",
    gridTemplateColumns: {
      "@media (min-width: 40rem)": "8rem minmax(0, 1fr)",
    },
  },
  fieldDivider: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
  },
  fieldLabel: {
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    fontWeight: 500,
    color: "var(--color-text-tertiary)",
  },
  fieldMono: {
    margin: 0,
    fontFamily: "var(--font-mono)",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-detail)",
    overflowWrap: "break-word",
    color: "var(--color-accent-text)",
  },
  fieldText: {
    margin: 0,
    fontSize: "0.875rem",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
  hint: {
    marginTop: "var(--spacing-group)",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-detail)",
    color: "var(--color-text-tertiary)",
  },
  hintLink: {
    color: {
      default: "var(--color-text-secondary)",
      "@media (hover: hover)": {
        default: "var(--color-text-secondary)",
        ":hover": "var(--color-text)",
      },
    },
    textDecorationLine: "underline",
    textDecorationColor: "var(--color-line)",
    transitionProperty: "color",
    transitionDuration: "150ms",
    transitionTimingFunction: "cubic-bezier(0.4, 0, 0.2, 1)",
  },
  stack: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-group)",
  },
  envLabel: {
    marginBottom: "var(--spacing-inline)",
    fontSize: "0.75rem",
    lineHeight: "var(--leading-compact)",
    fontWeight: 500,
    color: "var(--color-text-tertiary)",
  },
  commands: {
    borderRadius: "var(--radius-md)",
    backgroundColor: "var(--color-surface-raised)",
    paddingInline: "var(--spacing-inset-md)",
    boxShadow: shadows.ring,
    listStyle: "none",
    padding: 0,
  },
  command: {
    display: "flex",
    flexDirection: {
      default: "column",
      "@media (min-width: 40rem)": "row",
    },
    alignItems: {
      "@media (min-width: 40rem)": "baseline",
    },
    gap: {
      default: "var(--spacing-hair)",
      "@media (min-width: 40rem)": "var(--spacing-group)",
    },
    paddingBlock: "var(--spacing-related)",
  },
  commandDivider: {
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "var(--color-line)",
  },
  commandCode: {
    flexShrink: 0,
    fontFamily: "var(--font-mono)",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-detail)",
    color: "var(--color-accent-text)",
  },
  commandTip: {
    fontSize: "0.875rem",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
});

function Step({ n, title, body, children }: StepProps) {
  return (
    <li className={cx("card", sx(styles.step))}>
      <div>
        <p className={cx("tabular sky-tint", sx(styles.stepBadge))}>{`Step ${n}`}</p>
        <h3 className={sx(styles.stepTitle)}>{title}</h3>
        <p className={sx(styles.stepBody)}>{body}</p>
      </div>
      <div className={sx(styles.stepContent)}>{children}</div>
    </li>
  );
}

export function Quickstart() {
  const heading = QUICKSTART_HEADING;
  const intro = QUICKSTART_INTRO;
  const steps = QUICKSTART_STEPS;
  const fields = APP_FIELDS;
  const commands = SLASH_COMMANDS;
  const compose = COMPOSE_SNIPPET;
  const env = ENV_SNIPPET;
  const [stepOne, stepTwo, stepThree] = steps;
  return (
    <Section id="usage" labelledBy="usage-heading">
      <SectionHeading
        id="usage-heading"
        eyebrow={heading}
        title="Three steps from a fresh machine to a review"
        description={intro}
        action={
          <ButtonLink
            href={DOCS_URL}
            external
            variant="secondary"
            trailingIcon={<ArrowUpRight className={sx(styles.headerIcon)} />}
          >
            Open the README
          </ButtonLink>
        }
      />

      <ol className={sx(styles.steps)}>
        <Step n={stepOne.n} title={stepOne.title} body={stepOne.body}>
          <dl className={sx(styles.fields)}>
            {fields.map((field, index) => (
              <div
                key={field.label}
                className={sx(
                  styles.field,
                  index === fields.length - 1 ? null : styles.fieldDivider,
                )}
              >
                <dt className={sx(styles.fieldLabel)}>{field.label}</dt>
                <dd className={sx(field.mono ? styles.fieldMono : styles.fieldText)}>
                  {field.value}
                </dd>
              </div>
            ))}
          </dl>
          <p className={sx(styles.hint)}>
            Full steps are in{" "}
            <a
              href={DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={sx(styles.hintLink)}
            >
              README Installation
            </a>
            .
          </p>
        </Step>

        <Step n={stepTwo.n} title={stepTwo.title} body={stepTwo.body}>
          <div className={sx(styles.stack)}>
            <CodeBlock label="Terminal" code={compose} language="bash" />
            <div>
              <p className={sx(styles.envLabel)}>Minimum keys to set</p>
              <CodeBlock label=".env" code={env} language="dotenv" />
            </div>
          </div>
        </Step>

        <Step n={stepThree.n} title={stepThree.title} body={stepThree.body}>
          <ul className={sx(styles.commands)}>
            {commands.map((item, index) => (
              <li
                key={item.cmd}
                className={sx(
                  styles.command,
                  index === commands.length - 1 ? null : styles.commandDivider,
                )}
              >
                <code className={sx(styles.commandCode)}>{item.cmd}</code>
                <span className={cx("text-pretty", sx(styles.commandTip))}>{item.tip}</span>
              </li>
            ))}
          </ul>
        </Step>
      </ol>
    </Section>
  );
}
