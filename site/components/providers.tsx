import { PROVIDER_MARKS } from "@/components/provider-logos";

export function Providers() {
  return (
    <section id="providers" aria-labelledby="providers-heading" className="scroll-mt-page-sm">
      <div className="container-x">
        <div className="grid grid-cols-1 gap-cluster border-y border-line py-cluster lg:grid-cols-12 lg:items-center">
          <div className="lg:col-span-5">
            <h2 id="providers-heading" className="text-ui font-heading text-text">
              Bring your own model keys
            </h2>
            <p className="mt-hair text-label leading-body text-text-secondary">
              Switch providers by changing one setting. Your GitHub workflow stays the same.
            </p>
          </div>
          <ul
            className="flex flex-wrap items-center gap-x-block gap-y-group text-text-tertiary lg:col-span-7 lg:justify-end"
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
