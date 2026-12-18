import { CopyButton } from "@/components/copy-button";
import { REPO_URL } from "@/lib/site";

const CLONE_COMMAND = `git clone ${REPO_URL}`;

export function CtaBanner() {
  return (
    <section aria-labelledby="cta-heading" className="band">
      <div className="container-x py-section-md lg:py-section-2xl">
        <h2 id="cta-heading" className="text-hero leading-display font-display tracking-display">
          Run the reviewer yourself
        </h2>
        <div className="mt-block grid grid-cols-1 gap-cluster lg:mt-region lg:grid-cols-12 lg:items-end">
          <p className="max-w-measure text-lead leading-support sm:text-xl lg:col-span-6">
            Clone the repository, fill one env file, and start the stack with Compose. The first
            review lands on your next pull request.
          </p>
          <div className="flex max-w-full flex-col gap-inline rounded-md bg-surface p-inline text-text shadow-window sm:flex-row sm:items-center lg:col-span-6 lg:justify-self-end">
            <code
              className="min-w-0 overflow-hidden px-related pt-related pb-inline text-left text-label whitespace-nowrap text-text-secondary mask-r-from-80% sm:truncate sm:py-0 sm:mask-none"
              title={CLONE_COMMAND}
            >
              {CLONE_COMMAND}
            </code>
            <div className="grid">
              <CopyButton text={CLONE_COMMAND} label="Copy command" variant="primary" />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
