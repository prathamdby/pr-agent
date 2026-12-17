import type { ReactNode } from "react";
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

const [STEP_ONE, STEP_TWO, STEP_THREE] = QUICKSTART_STEPS;

type StepProps = {
  readonly n: string;
  readonly title: string;
  readonly body: string;
  readonly children: ReactNode;
};

function Step({ n, title, body, children }: StepProps) {
  return (
    <li className="grid gap-group card p-inset-md sm:p-inset-lg lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:gap-cluster">
      <div>
        <p className="tabular inline-flex h-7 -rotate-2 items-center rounded-full sky-tint px-related text-xs font-pill tracking-pill whitespace-nowrap text-accent-text shadow-soft">
          Step {n}
        </p>
        <h3 className="mt-group text-xl font-title tracking-[-0.015em] text-text">{title}</h3>
        <p className="mt-related text-ui leading-body text-text-secondary">{body}</p>
      </div>
      <div className="min-w-0">{children}</div>
    </li>
  );
}

export function Quickstart() {
  return (
    <Section id="usage" labelledBy="usage-heading">
      <SectionHeading
        id="usage-heading"
        eyebrow={QUICKSTART_HEADING}
        title="Three steps from a fresh machine to a review"
        description={QUICKSTART_INTRO}
        action={
          <ButtonLink
            href={DOCS_URL}
            external
            variant="secondary"
            trailingIcon={<ArrowUpRight className="size-4 text-text-tertiary" />}
          >
            Open the README
          </ButtonLink>
        }
      />

      <ol className="mt-block space-y-cluster sm:mt-region sm:space-y-block">
        <Step n={STEP_ONE.n} title={STEP_ONE.title} body={STEP_ONE.body}>
          <dl className="divide-y divide-line rounded-md bg-surface-raised px-inset-md shadow-ring">
            {APP_FIELDS.map((field) => (
              <div
                key={field.label}
                className="grid gap-hair py-group sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-group"
              >
                <dt className="text-xs font-medium text-text-tertiary">{field.label}</dt>
                <dd
                  className={
                    field.mono
                      ? "font-mono text-sm break-words text-accent-text"
                      : "text-sm leading-body text-text-secondary"
                  }
                >
                  {field.value}
                </dd>
              </div>
            ))}
          </dl>
          <p className="mt-group text-sm text-text-tertiary">
            Full steps are in{" "}
            <a
              href={DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-text-secondary underline decoration-line transition-colors duration-150 hover:text-text"
            >
              README Installation
            </a>
            .
          </p>
        </Step>

        <Step n={STEP_TWO.n} title={STEP_TWO.title} body={STEP_TWO.body}>
          <div className="space-y-group">
            <CodeBlock label="Terminal" code={COMPOSE_SNIPPET} language="bash" />
            <div>
              <p className="mb-inline text-xs font-medium text-text-tertiary">
                Minimum keys to set
              </p>
              <CodeBlock label=".env" code={ENV_SNIPPET} language="dotenv" />
            </div>
          </div>
        </Step>

        <Step n={STEP_THREE.n} title={STEP_THREE.title} body={STEP_THREE.body}>
          <ul className="divide-y divide-line rounded-md bg-surface-raised px-inset-md shadow-ring">
            {SLASH_COMMANDS.map((item) => (
              <li
                key={item.cmd}
                className="flex flex-col gap-hair py-related sm:flex-row sm:items-baseline sm:gap-group"
              >
                <code className="shrink-0 font-mono text-sm text-accent-text">{item.cmd}</code>
                <span className="text-sm leading-body text-pretty text-text-secondary">
                  {item.tip}
                </span>
              </li>
            ))}
          </ul>
        </Step>
      </ol>
    </Section>
  );
}
