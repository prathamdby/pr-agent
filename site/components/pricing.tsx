import { Section, SectionHeadline } from "@/components/section";
import { PRICING_PLANS } from "@/lib/content";

export function Pricing() {
  return (
    <Section id="pricing" labelledBy="pricing-heading">
      <div className="grid grid-cols-1 gap-block lg:grid-cols-12 lg:items-end lg:gap-cluster">
        <p className="tabular text-figure leading-figure font-display tracking-display text-accent-text lg:col-span-6">
          $0
        </p>
        <div className="lg:col-span-5 lg:col-start-8 lg:pb-cluster">
          <SectionHeadline id="pricing-heading">The software costs nothing</SectionHeadline>
          <p className="mt-related max-w-measure text-base leading-description text-text-secondary sm:text-lead">
            Know the cost before you connect GitHub or add an AI provider.
          </p>
        </div>
      </div>

      <ul className="mt-region border-t border-line">
        {PRICING_PLANS.map((plan) => (
          <li
            key={plan.title}
            className="grid grid-cols-1 gap-inline border-b border-line py-cluster sm:grid-cols-12 sm:items-baseline sm:gap-cluster"
          >
            <h3 className="text-step leading-tight font-title tracking-title text-text sm:col-span-5 lg:col-span-4">
              {plan.title}
            </h3>
            <p className="text-ui leading-body text-text-secondary sm:col-span-7 lg:col-span-5">
              {plan.detail}
            </p>
            <p className="text-ui font-medium text-accent-text sm:col-span-7 sm:col-start-6 lg:col-span-3 lg:col-start-10 lg:text-right">
              {plan.price}
            </p>
          </li>
        ))}
      </ul>
    </Section>
  );
}
