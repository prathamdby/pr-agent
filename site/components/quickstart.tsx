import type { ReactNode } from "react";
import { ButtonLink } from "@/components/button";
import { CodeBlock } from "@/components/code-block";
import { ArrowUpRight } from "@/components/icons";
import { Section, SectionHeading } from "@/components/section";
import {
  APP_FIELDS,
  COMPOSE_SNIPPET,
  ENV_SNIPPET,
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
    <li className="grid grid-cols-1 gap-cluster border-b border-line py-block lg:grid-cols-12 lg:py-region">
      <div className="lg:col-span-4">
        <p className="tabular font-mono text-label text-text-tertiary">Step {n}</p>
        <h3 className="mt-related text-step leading-tight font-title tracking-title text-text">
          {title}
        </h3>
        <p className="mt-related text-ui leading-body text-text-secondary">{body}</p>
      </div>
      <div className="min-w-0 lg:col-span-7 lg:col-start-6">{children}</div>
    </li>
  );
}

export function Quickstart() {
  return (
    <Section id="usage" labelledBy="usage-heading">
      <SectionHeading
        id="usage-heading"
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

      <ol className="mt-region border-t border-line">
        <Step n={STEP_ONE.n} title={STEP_ONE.title} body={STEP_ONE.body}>
          <dl className="window divide-y divide-line px-inset-sm">
            {APP_FIELDS.map((field) => (
              <div
                key={field.label}
                className="grid grid-cols-1 gap-hair py-related sm:grid-cols-4 sm:gap-group"
              >
                <dt className="text-label font-medium text-text-tertiary">{field.label}</dt>
                <dd
                  className={
                    field.mono
                      ? "font-mono text-label break-words text-accent-text sm:col-span-3"
                      : "text-sm leading-body text-text-secondary sm:col-span-3"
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
              className="text-text-secondary underline decoration-line-strong transition-colors duration-150 hover:text-text"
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
              <p className="mb-inline text-label font-medium text-text-tertiary">
                Minimum keys to set
              </p>
              <CodeBlock label=".env" code={ENV_SNIPPET} language="dotenv" />
            </div>
          </div>
        </Step>

        <Step n={STEP_THREE.n} title={STEP_THREE.title} body={STEP_THREE.body}>
          <ul className="window divide-y divide-line px-inset-sm">
            {SLASH_COMMANDS.map((item) => (
              <li
                key={item.cmd}
                className="flex flex-col gap-hair py-related sm:flex-row sm:items-baseline sm:gap-group"
              >
                <code className="shrink-0 font-mono text-label text-accent-text sm:w-32">
                  {item.cmd}
                </code>
                <span className="text-sm leading-body text-text-secondary">{item.tip}</span>
              </li>
            ))}
          </ul>
        </Step>
      </ol>
    </Section>
  );
}
