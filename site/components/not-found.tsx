import { ButtonLink } from "@/components/button";
import { Footer } from "@/components/footer";
import { Header } from "@/components/header";
import { ArrowUpRight, ChevronRight } from "@/components/icons";
import { AGENT_RESOURCES } from "@/lib/agentResources";
import { REPO_URL } from "@/lib/site";

export function NotFound() {
  return (
    <>
      <Header />
      <main id="main-content" className="container-x py-section-sm sm:py-section-md">
        <p className="tabular text-figure leading-figure font-display tracking-display text-accent-text">
          404
        </p>
        <div className="mt-block grid grid-cols-1 gap-region border-t border-line-strong pt-block lg:grid-cols-12 lg:gap-cluster lg:pt-region">
          <div className="lg:col-span-5">
            <h1 className="text-section leading-section font-display tracking-display text-text">
              This page does not exist
            </h1>
            <p className="mt-related max-w-measure text-base leading-description text-text-secondary sm:text-lead">
              The PR Agent site is one landing page plus a few machine-readable files. Everything it
              publishes is listed here.
            </p>
            <div className="mt-cluster flex flex-wrap gap-related">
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

          <ul className="border-t border-line lg:col-span-7 lg:border-t-0">
            {AGENT_RESOURCES.map((resource) => (
              <li
                key={resource.path}
                className="flex flex-col gap-hair border-b border-line py-group sm:flex-row sm:items-baseline sm:gap-cluster"
              >
                <a
                  href={resource.path}
                  className="hit-area shrink-0 break-all rounded-xs font-mono text-sm text-accent-text transition-colors duration-150 hover:text-text sm:w-40"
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
