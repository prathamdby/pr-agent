import { ButtonLink } from "@/components/button";
import { CopyButton } from "@/components/copy-button";
import { ArrowUpRight, ChevronRight, Star } from "@/components/icons";
import { ClaudeMark, GeminiMark, OpenAiMark } from "@/components/provider-logos";
import { ReviewPair } from "@/components/review-pair";
import { renderSetupPrompt } from "@/lib/agentResources";
import { HERO_CTA_NOTE, HERO_HEADING, HERO_HEADING_PILL, HERO_SUPPORT } from "@/lib/content";
import { REPO_URL, SITE_ORIGIN } from "@/lib/site";

const SEPARATOR = ": ";
const SPLIT = HERO_HEADING.indexOf(SEPARATOR);
const HERO_BRAND = HERO_HEADING.slice(0, SPLIT);
const HERO_TAGLINE = HERO_HEADING.slice(SPLIT + SEPARATOR.length);
const WORD_AT = HERO_TAGLINE.indexOf(HERO_HEADING_PILL);
const HERO_LEAD = HERO_TAGLINE.slice(0, WORD_AT).trimEnd();
const HERO_TAIL = HERO_TAGLINE.slice(WORD_AT + HERO_HEADING_PILL.length).trimStart();

function setupPrompt() {
  return ((pinnedReturn: string) => pinnedReturn)(
    renderSetupPrompt(typeof window === "undefined" ? SITE_ORIGIN : window.location.origin),
  );
}

function AssistantMarks() {
  return (
    <span className="flex items-center gap-hair text-text-secondary" aria-hidden="true">
      <OpenAiMark className="size-3.5" />
      <ClaudeMark className="size-3.5" />
      <GeminiMark className="size-3.5" />
    </span>
  );
}

export function Hero() {
  return (
    <section
      aria-labelledby="hero-heading"
      className="pt-section-sm pb-section-sm sm:pt-section-md lg:pb-section-md"
    >
      <div className="container-x">
        <div className="motion-safe:animate-rise">
          <a
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-8 items-center gap-inline text-label whitespace-nowrap text-text-secondary transition-colors duration-150 hover:text-text"
          >
            <Star className="size-3.5 text-accent-text" />
            Star PR Agent on GitHub
            <ArrowUpRight className="size-3.5 text-text-tertiary" />
          </a>
          <h1
            id="hero-heading"
            className="mt-group text-hero leading-display font-display tracking-display text-text"
          >
            <span className="sr-only">{HERO_BRAND}: </span>
            <span className="lg:block">{HERO_LEAD}</span>{" "}
            <span className="text-accent-text">{HERO_HEADING_PILL}</span> {HERO_TAIL}
          </h1>
        </div>

        <div className="mt-block grid grid-cols-1 gap-cluster motion-safe:animate-rise motion-safe:[animation-delay:60ms] lg:mt-region lg:grid-cols-12 lg:items-end">
          <p className="max-w-measure text-lead leading-support text-text-secondary sm:text-xl lg:col-span-6">
            {HERO_SUPPORT}
          </p>
          <div className="lg:col-span-5 lg:col-start-8 lg:justify-self-end">
            <div className="grid gap-related sm:flex">
              <ButtonLink href="#usage" trailingIcon={<ChevronRight className="size-4" />}>
                Deploy yourself
              </ButtonLink>
              <CopyButton
                text={setupPrompt()}
                label="Copy prompt"
                variant="secondary"
                iconAfter
                prefix={<AssistantMarks />}
              />
            </div>
            <p className="mt-group text-label text-text-tertiary lg:text-right">{HERO_CTA_NOTE}</p>
          </div>
        </div>

        <div className="mt-region motion-safe:animate-rise motion-safe:[animation-delay:120ms] lg:mt-section-sm">
          <ReviewPair />
        </div>
      </div>
    </section>
  );
}
