import { CopyButton } from "@/components/copy-button";
import { TruncatedText } from "@/components/truncated-text";
import { REPO_URL } from "@/lib/site";

const CLONE_COMMAND = `git clone ${REPO_URL}`;

export function CtaBanner() {
  return (
    <section
      aria-labelledby="cta-heading"
      className="sky-fold-lead pt-section-sm pb-block text-center sm:pt-section-xl sm:pb-section-sm"
    >
      <div className="container-x">
        <h2
          id="cta-heading"
          className="text-[clamp(2.375rem,4.8vw,4rem)] font-display leading-display tracking-display text-text"
        >
          Run the{" "}
          <span className="word-pill wash overflow-visible shadow-soft max-sm:mx-auto max-sm:my-related max-sm:flex max-sm:w-fit">
            <span className="word-pill-avatar bg-surface shadow-soft">
              <img src="/logo.png" alt="" width={40} height={40} className="outline-none" />
            </span>
            <span className="self-baseline">reviewer</span>
          </span>{" "}
          yourself
        </h2>
        <p className="mx-auto mt-group max-w-[46ch] text-base leading-support text-text-secondary sm:text-lg">
          Clone the repository, fill one env file, and start the stack with Compose. The first
          review lands on your next pull request.
        </p>
        <div className="mx-auto mt-cluster flex max-w-full flex-col gap-inline card p-inset-xs sm:mt-block sm:w-fit sm:flex-row sm:items-center sm:gap-inline">
          <TruncatedText
            as="code"
            className="min-w-0 overflow-hidden px-related pt-related pb-inline text-left text-sm whitespace-nowrap text-text-secondary mask-r-from-80% sm:truncate sm:py-0 sm:pr-inline sm:pl-related sm:mask-none"
          >
            {CLONE_COMMAND}
          </TruncatedText>
          <div className="grid">
            <CopyButton text={CLONE_COMMAND} label="Copy command" variant="primary" />
          </div>
        </div>
      </div>
    </section>
  );
}
