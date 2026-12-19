import type { ReactNode } from "react";

type SectionProps = {
  readonly id: string;
  readonly labelledBy: string;
  readonly className?: string;
  readonly children: ReactNode;
};

export function Section({ id, labelledBy, className, children }: SectionProps) {
  return (
    <section
      aria-labelledby={labelledBy}
      className={`py-section-sm sm:py-section-md lg:py-section-lg ${className ?? ""}`}
    >
      <div id={id} className="container-x scroll-mt-page-sm">
        {children}
      </div>
    </section>
  );
}

export function Eyebrow({ children }: { readonly children: ReactNode }) {
  return (
    <p className="tabular inline-flex -rotate-2 items-center gap-inline rounded-full sky-tint py-hair pr-related pl-inline text-label font-title tracking-label whitespace-nowrap text-accent-text shadow-soft">
      <span aria-hidden="true" className="h-1.5 w-3.5 rounded-full bg-accent-solid" />
      {children}
    </p>
  );
}

type SectionTitleProps = {
  readonly id: string;
  readonly eyebrow: string;
  readonly figure?: ReactNode;
  readonly children: ReactNode;
};

export function SectionTitle({ id, eyebrow, figure, children }: SectionTitleProps) {
  return (
    <>
      <Eyebrow>{eyebrow}</Eyebrow>
      {figure}
      <h2
        id={id}
        className="mt-group text-[clamp(1.875rem,3.4vw,2.625rem)] font-display leading-[1.12] tracking-[-0.025em] text-text"
      >
        {children}
      </h2>
    </>
  );
}

type SectionHeadingProps = {
  readonly id: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
};

export function SectionHeading({ id, eyebrow, title, description, action }: SectionHeadingProps) {
  return (
    <div className="flex flex-col gap-cluster md:flex-row md:items-end md:justify-between md:gap-region">
      <div className="max-w-2xl">
        <SectionTitle id={id} eyebrow={eyebrow}>
          {title}
        </SectionTitle>
        {description ? (
          <p className="mt-related max-w-[58ch] text-base leading-description text-text-secondary sm:text-lead">
            {description}
          </p>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
