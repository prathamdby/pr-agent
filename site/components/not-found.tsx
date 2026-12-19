import { ButtonLink } from "@/components/button";
import { Footer } from "@/components/footer";
import { Header } from "@/components/header";
import { ArrowUpRight, ChevronRight } from "@/components/icons";
import { Eyebrow } from "@/components/section";
import { AGENT_RESOURCES } from "@/lib/agentResources";
import { REPO_URL } from "@/lib/site";

export function NotFound() {
  return (
    <>
      <Header />
      <main id="main-content" className="container-x py-section-sm sm:py-section-lg">
        <div className="grid gap-region lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-section-md">
          <div>
            <Eyebrow>404</Eyebrow>
            <h1 className="mt-group text-[clamp(2rem,4vw,3rem)] font-display leading-display tracking-display text-text">
              This page does not exist
            </h1>
            <p className="mt-related max-w-[46ch] text-base leading-description text-text-secondary sm:text-lead">
              The PR Agent site is one landing page plus a few machine-readable files. Everything it
              publishes is listed here.
            </p>
            <div className="mt-block flex flex-wrap gap-related">
              <ButtonLink href="/" trailingIcon={<ChevronRight className="size-4" />}>
                Go to the landing page
              </ButtonLink>
              <ButtonLink
                href={REPO_URL}
                external
                variant="secondary"
                trailingIcon={<ArrowUpRight className="size-4 text-text-tertiary" />}
              >
                Open the repository
              </ButtonLink>
            </div>
          </div>

          <ul className="divide-y divide-line card px-inset-md">
            {AGENT_RESOURCES.map((resource) => (
              <li
                key={resource.path}
                className="flex flex-col gap-hair py-group sm:flex-row sm:items-baseline sm:gap-cluster"
              >
                <a
                  href={resource.path}
                  className="hit-area wrap-anywhere shrink-0 rounded-xs font-mono text-sm text-accent-text transition-colors duration-150 hover:text-text sm:w-40"
                >
                  {resource.path}
                </a>
                <span className="text-sm leading-body text-text-secondary">
                  {resource.description}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </main>
      <Footer />
    </>
  );
}
