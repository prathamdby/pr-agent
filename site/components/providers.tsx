import { PROVIDER_MARKS } from "@/components/provider-logos";

export function Providers() {
  return (
    <section id="providers" aria-labelledby="providers-heading" className="scroll-mt-page-sm">
      <div className="container-x">
        <div className="flex flex-col gap-cluster border-y border-line py-block lg:flex-row lg:items-center lg:gap-region">
          <div className="max-w-sm shrink-0">
            <h2 id="providers-heading" className="text-sm font-medium text-text">
              Bring your own model keys
            </h2>
            <p className="mt-hair text-label leading-body text-text-secondary">
              Switch providers by changing one setting. Your GitHub workflow stays the same.
            </p>
          </div>
          <ul
            className="flex flex-wrap items-center gap-x-block gap-y-group text-text-tertiary lg:ml-auto"
            aria-label="Supported model providers"
          >
            {PROVIDER_MARKS.map((Mark) => (
              <li key={Mark.label} className="flex items-center">
                <Mark className="size-6" />
              </li>
            ))}
            <li className="text-label">and more</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
