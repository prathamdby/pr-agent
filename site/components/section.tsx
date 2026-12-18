import type { ReactNode } from "react";

type SectionProps = {
  readonly id: string;
  readonly labelledBy: string;
  readonly children: ReactNode;
};

export function Section({ id, labelledBy, children }: SectionProps) {
  return (
    <section
      aria-labelledby={labelledBy}
      className="py-section-sm sm:py-section-md lg:py-section-lg"
    >
      <div id={id} className="container-x scroll-mt-page-sm">
        <div className="border-t border-line-strong pt-block sm:pt-region">{children}</div>
      </div>
    </section>
  );
}

type SectionHeadlineProps = {
  readonly id: string;
  readonly className?: string;
  readonly children: ReactNode;
};

export function SectionHeadline({ id, className, children }: SectionHeadlineProps) {
  return (
    <h2
      id={id}
      className={`text-section leading-section font-display tracking-display text-text ${className ?? ""}`}
    >
      {children}
    </h2>
  );
}

type SectionHeadingProps = {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
};

export function SectionHeading({ id, title, description, action }: SectionHeadingProps) {
  return (
    <div className="grid grid-cols-1 gap-cluster lg:grid-cols-12 lg:items-end">
      <SectionHeadline id={id} className="lg:col-span-7">
        {title}
      </SectionHeadline>
      {description || action ? (
        <div className="lg:col-span-4 lg:col-start-9">
          {description ? (
            <p className="max-w-measure text-base leading-description text-text-secondary sm:text-lead">
              {description}
            </p>
          ) : null}
          {action ? <div className="mt-cluster">{action}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
