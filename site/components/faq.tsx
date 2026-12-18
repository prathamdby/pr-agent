import { ButtonLink } from "@/components/button";
import { ArrowUpRight } from "@/components/icons";
import { Plus } from "@/components/icons-deferred";
import { Section, SectionHeadline } from "@/components/section";
import { FAQ_ITEMS } from "@/lib/content";
import { REPO_URL } from "@/lib/site";

const ISSUES_URL = `${REPO_URL}/issues`;

export function Faq() {
  return (
    <Section id="faq" labelledBy="faq-heading">
      <div className="grid grid-cols-1 gap-region lg:grid-cols-12 lg:gap-cluster">
        <div className="lg:sticky lg:top-section-xl lg:col-span-5 lg:self-start">
          <SectionHeadline id="faq-heading">Questions teams ask before they deploy</SectionHeadline>
          <p className="mt-related max-w-measure text-base leading-description text-text-secondary sm:text-lead">
            Find your starting point here. If your question is missing, open an issue and it gets
            answered in the repository.
          </p>
          <div className="mt-cluster">
            <ButtonLink
              href={ISSUES_URL}
              external
              variant="secondary"
              trailingIcon={<ArrowUpRight className="size-4 text-text-tertiary" />}
            >
              Open an issue
            </ButtonLink>
          </div>
        </div>

        <div className="border-t border-line lg:col-span-7">
          {FAQ_ITEMS.map((item, index) => (
            <details
              key={item.question}
              name="faq"
              open={index === 0}
              className="disclosure group border-b border-line"
            >
              <summary className="group/summary flex items-center justify-between gap-group py-cluster text-text">
                <h3 className="text-lead leading-snug font-heading">{item.question}</h3>
                <span
                  aria-hidden="true"
                  className="grid size-8 shrink-0 place-items-center rounded-full text-text-tertiary transition-colors duration-150 group-open:text-accent-text group-hover/summary:text-text"
                >
                  <Plus className="disclosure-icon size-5" />
                </span>
              </summary>
              <p className="max-w-measure pb-cluster text-ui leading-body text-text-secondary">
                {item.answer}
              </p>
            </details>
          ))}
        </div>
      </div>
    </Section>
  );
}
