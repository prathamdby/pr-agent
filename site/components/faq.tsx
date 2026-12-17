import { ButtonLink } from "@/components/button";
import { ArrowUpRight } from "@/components/icons";
import { Plus } from "@/components/icons-deferred";
import { Section, SectionTitle } from "@/components/section";
import { FAQ_ITEMS } from "@/lib/content";
import { REPO_URL } from "@/lib/site";

const ISSUES_URL = `${REPO_URL}/issues`;

export function Faq() {
  return (
    <Section id="faq" labelledBy="faq-heading">
      <div className="grid gap-inset-xl lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)] lg:gap-section-sm">
        <div className="lg:sticky lg:top-section-xl lg:self-start">
          <SectionTitle id="faq-heading" eyebrow="FAQ">
            Questions teams ask before they deploy
          </SectionTitle>
          <p className="mt-related max-w-[40ch] text-base leading-description text-text-secondary sm:text-lead">
            Find your starting point here. If your question is missing, open an issue and it gets
            answered in the repository.
          </p>
          <div className="mt-block">
            <ButtonLink
              href={ISSUES_URL}
              external
              trailingIcon={<ArrowUpRight className="size-4" />}
            >
              Open an issue
            </ButtonLink>
          </div>
        </div>

        <div className="card px-inset-md">
          {FAQ_ITEMS.map((item, index) => (
            <details
              key={item.question}
              name="faq"
              open={index === 0}
              className="disclosure group border-b border-line last:border-b-0"
            >
              <summary className="group/summary flex items-center justify-between gap-group py-group text-ui font-heading text-text sm:py-inset-md">
                <h3 className="font-heading">{item.question}</h3>
                <span
                  aria-hidden="true"
                  className="grid size-8 shrink-0 place-items-center rounded-full text-text-tertiary transition-colors duration-150 group-open:bg-surface-raised group-open:text-text group-hover/summary:text-text"
                >
                  <Plus className="disclosure-icon size-4" />
                </span>
              </summary>
              <p className="max-w-[52ch] pb-group text-ui leading-body text-text-secondary sm:pb-inset-md">
                {item.answer}
              </p>
            </details>
          ))}
        </div>
      </div>
    </Section>
  );
}
