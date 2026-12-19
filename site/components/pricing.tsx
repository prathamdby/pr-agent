import type { ComponentType } from "react";
import { Server, Shield, Wallet } from "@/components/icons-deferred";
import { SectionTitle } from "@/components/section";
import { PRICING_PLANS } from "@/lib/content";

type IconComponent = ComponentType<{ readonly className?: string }>;

const PLAN_ICONS: readonly IconComponent[] = [Wallet, Server, Shield];

export function Pricing() {
  return (
    <section
      aria-labelledby="pricing-heading"
      className="sky-band py-section-md sm:py-section-lg lg:py-section-2xl"
    >
      <div id="pricing" className="container-x scroll-mt-page-sm">
        <div className="mx-auto flex max-w-2xl flex-col items-center text-center">
          <SectionTitle
            id="pricing-heading"
            eyebrow="Pricing"
            figure={<p className="figure-sky tabular mt-cluster mb-inline">$0</p>}
          >
            No per-seat fee, ever
          </SectionTitle>
          <p className="mt-related max-w-[52ch] text-base leading-description text-text-secondary sm:text-lead">
            Know the cost before you connect GitHub or add an AI provider.
          </p>
        </div>

        <ul className="mt-block grid gap-cluster sm:mt-region md:grid-cols-3 md:gap-cluster">
          {PRICING_PLANS.map((plan, index) => {
            const Icon = PLAN_ICONS[index % PLAN_ICONS.length];
            const flipped = index % 2 === 1;
            return (
              <li
                key={plan.title}
                className="flex flex-col rounded-xl bg-surface p-inset-xs shadow-card"
              >
                <div className="wash wash-clouds flex aspect-[4/3] flex-col items-center justify-center gap-group rounded-md shadow-soft">
                  <span
                    aria-hidden="true"
                    className="grid size-20 place-items-center rounded-md bg-surface text-accent-text shadow-card"
                  >
                    <Icon className="size-9" />
                  </span>
                  <span className="tabular rounded-full bg-surface px-related py-hair text-xs font-medium whitespace-nowrap text-accent-text shadow-soft">
                    {plan.price}
                  </span>
                </div>
                <div
                  className={`flex-1 px-inset-sm ${flipped ? "order-first pt-related pb-inset-sm" : "pt-inset-sm pb-related"}`}
                >
                  <h3 className="text-lead leading-snug font-title tracking-title text-text">
                    {plan.title}
                  </h3>
                  <p className="mt-inline text-sm leading-body text-text-secondary">
                    {plan.detail}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
