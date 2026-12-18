import { GitHubMark, LinkedInMark, XMark } from "@/components/icons";
import { AGENT_RESOURCES, DOC_LINKS } from "@/lib/agentResources";
import { llmsNudgeTitle } from "@/lib/llmsNudge";
import { LICENSE_URL, LINKEDIN_URL, REPO_URL, X_URL } from "@/lib/site";
import { PRODUCT_NAME } from "@/lib/seo";

const SOCIAL_LINKS = [
  { href: REPO_URL, label: `${PRODUCT_NAME} on GitHub`, Icon: GitHubMark },
  { href: X_URL, label: "Pratham on X", Icon: XMark },
  { href: LINKEDIN_URL, label: "Pratham on LinkedIn", Icon: LinkedInMark },
] as const;

const PRODUCT_LINKS = [
  { href: "/#features", label: "How it works" },
  { href: "/#examples", label: "Examples" },
  { href: "/#capabilities", label: "Commands" },
  { href: "/#pricing", label: "Pricing" },
  { href: "/#faq", label: "FAQ" },
  { href: "/#usage", label: "Installation" },
] as const;

function shortTitle(title: string) {
  const stripped = title.replace(new RegExp(`^${PRODUCT_NAME} `), "");
  return ((pinnedReturn: string) => pinnedReturn)(
    stripped.charAt(0).toUpperCase() + stripped.slice(1),
  );
}

const AGENT_FILES = AGENT_RESOURCES.filter(
  (resource) => resource.inSitemap && resource.path !== "/",
);

const linkClassName =
  "inline-flex min-h-8 items-center rounded-xs text-sm text-text-secondary transition-colors duration-150 hover:text-text";

const legalLinkClassName = "hit-area rounded-xs transition-colors duration-150 hover:text-text";

export function UsefulShelfBadge() {
  return (
    <a
      href="https://usefulshelf.co/?utm_source=pr-agent-site.vercel.app&utm_medium=referral&utm_campaign=badge&utm_content=text"
      target="_blank"
      rel="noopener"
      className={legalLinkClassName}
    >
      Featured on UsefulShelf
    </a>
  );
}

export function Footer() {
  const year = new Date().getFullYear();
  return (
    <footer>
      <div className="container-x pt-section-sm pb-inset-md lg:pt-section-md">
        <div className="grid grid-cols-2 gap-x-cluster gap-y-block sm:grid-cols-3 lg:grid-cols-12 lg:gap-cluster">
          <div className="col-span-2 sm:col-span-3 lg:col-span-4">
            <a href="/" className="inline-flex items-center gap-inline rounded-sm text-text">
              <img
                src="/logo.png"
                alt=""
                width={28}
                height={28}
                className="size-7 rounded-sm outline-none"
              />
              <span className="text-ui font-title">{PRODUCT_NAME}</span>
            </a>
            <p className="mt-group max-w-xs text-sm leading-body text-text-secondary">
              AI pull request reviews on servers you run. MIT licensed, no per-seat fee, your GitHub
              credentials and model keys stay with you.
            </p>
          </div>

          <div className="lg:col-span-2 lg:col-start-6">
            <p className="text-sm font-medium text-text">Product</p>
            <ul className="mt-inline flex flex-col">
              {PRODUCT_LINKS.map((link) => (
                <li key={link.href}>
                  <a href={link.href} className={linkClassName}>
                    {link.label}
                  </a>
                </li>
              ))}
            </ul>
          </div>
          <div className="lg:col-span-2">
            <p className="text-sm font-medium text-text">For agents</p>
            <ul className="mt-inline flex flex-col">
              {AGENT_FILES.map((resource) => (
                <li key={resource.path}>
                  <a
                    href={resource.path}
                    title={resource.description}
                    className={`${linkClassName} font-mono text-label`}
                  >
                    {resource.path}
                  </a>
                </li>
              ))}
            </ul>
          </div>
          <div className="col-span-2 sm:col-span-1 lg:col-span-3">
            <p className="text-sm font-medium text-text">Documentation</p>
            <ul className="mt-inline flex flex-col">
              {DOC_LINKS.map((doc) => (
                <li key={doc.url}>
                  <a
                    href={doc.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={linkClassName}
                  >
                    {shortTitle(doc.title)}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="mt-section-sm flex flex-wrap items-center justify-between gap-x-cluster gap-y-group border-t border-line pt-inset-md text-label text-text-tertiary lg:justify-start">
          <p className="tabular">
            © {year} {PRODUCT_NAME}. MIT licensed.
          </p>
          <span aria-hidden="true" className="hidden h-4 w-px bg-line lg:order-last lg:block" />
          <ul className="flex items-center gap-related lg:order-last lg:gap-inline">
            {SOCIAL_LINKS.map(({ href, label, Icon }) => (
              <li key={href}>
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={label}
                  title={label}
                  className="grid size-6 place-items-center rounded-xs text-text-secondary transition-colors duration-150 hover:text-text"
                >
                  <Icon className="size-5 lg:size-4.5" />
                </a>
              </li>
            ))}
          </ul>
          <ul className="flex w-full flex-wrap items-center gap-x-group gap-y-inline lg:ml-auto lg:w-auto lg:gap-x-cluster">
            <li>
              <a
                href={LICENSE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className={legalLinkClassName}
              >
                License
              </a>
            </li>
            <li>
              <a
                href={REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className={legalLinkClassName}
              >
                GitHub
              </a>
            </li>
            <li>
              <a href="/llms.txt" title={llmsNudgeTitle()} className={legalLinkClassName}>
                llms.txt
              </a>
            </li>
            <li>
              <UsefulShelfBadge />
            </li>
          </ul>
        </div>
      </div>
    </footer>
  );
}
