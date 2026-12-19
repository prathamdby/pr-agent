import { ButtonLink } from "@/components/button";
import { ArrowUpRight } from "@/components/icons";
import { Comment, Gauge, PullRequest, Scan, Server } from "@/components/icons-deferred";
import { Section, SectionTitle } from "@/components/section";
import { FEATURES } from "@/lib/content";
import { DOCS_URL } from "@/lib/site";

const STEP_ICONS = [Server, PullRequest, Scan, Comment, Gauge] as const;

export function Features() {
  return (
    <Section id="features" labelledBy="features-heading">
      <div className="grid gap-region lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-section-md">
        <div className="lg:sticky lg:top-section-xl lg:self-start">
          <SectionTitle id="features-heading" eyebrow="How it works">
            How a pull request gets its first pass
          </SectionTitle>
          <p className="mt-related max-w-[52ch] text-base leading-description text-text-secondary sm:text-lead">
            One deploy. After that, every pull request follows the same path inside GitHub. No extra
            dashboard, no per-seat bill from PR Agent.
          </p>
          <div className="mt-block">
            <ButtonLink
              href={DOCS_URL}
              external
              variant="secondary"
              trailingIcon={<ArrowUpRight className="size-4 text-text-tertiary" />}
            >
              Read the install guide
            </ButtonLink>
          </div>
        </div>

        <ol>
          {FEATURES.map((feature, index) => {
            const Icon = STEP_ICONS[index % STEP_ICONS.length];
            const last = index === FEATURES.length - 1;
            return (
              <li
                key={feature.title}
                className="relative grid grid-cols-[3rem_minmax(0,1fr)] gap-x-group pb-inset-xl last:pb-0 sm:gap-x-cluster"
              >
                {last ? null : (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-region bottom-0 left-cluster w-px -translate-x-1/2 bg-line"
                  />
                )}
                <span className="grid size-12 place-items-center rounded-full sky-tint text-accent-text shadow-soft">
                  <Icon className="size-5" />
                </span>
                <div className="min-w-0 pt-hair">
                  <p className="tabular text-xs font-pill tracking-pill text-text-tertiary">
                    Step {index + 1}
                  </p>
                  <h3 className="mt-hair text-lg leading-snug font-title text-text sm:text-xl">
                    {feature.title}
                  </h3>
                  <p className="mt-inline text-balance text-ui leading-body text-text-secondary">
                    {feature.detail}
                  </p>
                  <p className="mt-group inline-flex max-w-full items-center chip font-mono text-text-secondary">
                    {feature.cue}
                  </p>
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </Section>
  );
}
