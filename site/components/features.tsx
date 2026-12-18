import { ButtonLink } from "@/components/button";
import { ArrowUpRight } from "@/components/icons";
import { Section, SectionHeading } from "@/components/section";
import { FEATURES } from "@/lib/content";
import { DOCS_URL } from "@/lib/site";

export function Features() {
  return (
    <Section id="features" labelledBy="features-heading">
      <SectionHeading
        id="features-heading"
        title="How a pull request gets its first pass"
        description="One deploy. After that, every pull request follows the same path inside GitHub. No extra dashboard, no per-seat bill from PR Agent."
        action={
          <ButtonLink
            href={DOCS_URL}
            external
            variant="secondary"
            trailingIcon={<ArrowUpRight className="size-4 text-text-tertiary" />}
          >
            Read the install guide
          </ButtonLink>
        }
      />

      <ol className="mt-region border-t border-line">
        {FEATURES.map((feature, index) => (
          <li
            key={feature.title}
            className="grid grid-cols-1 gap-related border-b border-line py-cluster sm:py-block lg:grid-cols-12 lg:gap-cluster"
          >
            <p className="tabular font-mono text-label text-text-tertiary lg:col-span-2 lg:pt-inline">
              Step {index + 1}
            </p>
            <h3 className="text-step leading-tight font-title tracking-title text-text lg:col-span-5">
              {feature.title}
            </h3>
            <div className="lg:col-span-5">
              <p className="text-ui leading-body text-text-secondary">{feature.detail}</p>
              <p className="mt-related font-mono text-label text-accent-text">{feature.cue}</p>
            </div>
          </li>
        ))}
      </ol>
    </Section>
  );
}
