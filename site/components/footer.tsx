import * as stylex from "@stylexjs/stylex";
import { GitHubMark, LinkedInMark, XMark } from "@/components/icons";
import { AGENT_RESOURCES, DOC_LINKS } from "@/lib/agentResources";
import { llmsNudgeTitle } from "@/lib/llmsNudge";
import { LICENSE_URL, LINKEDIN_URL, REPO_URL, SITE_HOST, X_URL } from "@/lib/site";
import { PRODUCT_NAME } from "@/lib/seo";
import { cx, sx } from "@/lib/ui";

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

const styles = stylex.create({
  inner: {
    paddingTop: {
      default: "var(--spacing-region)",
      "@media (min-width: 40rem)": "var(--spacing-section-sm)",
    },
    paddingBottom: "var(--spacing-inset-md)",
  },
  grid: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(2, minmax(0, 1fr))",
      "@media (min-width: 40rem)": "repeat(3, minmax(0, 1fr))",
      "@media (min-width: 64rem)": "minmax(0, 4fr) minmax(0, 2fr) minmax(0, 2fr) minmax(0, 3fr)",
    },
    columnGap: {
      default: "var(--spacing-cluster)",
      "@media (min-width: 64rem)": "var(--spacing-region)",
    },
    rowGap: {
      default: "var(--spacing-block)",
      "@media (min-width: 64rem)": "var(--spacing-region)",
    },
  },
  brand: {
    gridColumn: {
      default: "span 2 / span 2",
      "@media (min-width: 40rem)": "span 3 / span 3",
      "@media (min-width: 64rem)": "span 1 / span 1",
    },
    paddingBottom: {
      default: "var(--spacing-inline)",
      "@media (min-width: 64rem)": 0,
    },
  },
  brandLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--spacing-inline)",
    borderRadius: "var(--radius-sm)",
    color: "var(--color-text)",
  },
  brandLogo: {
    width: "1.75rem",
    height: "1.75rem",
    borderRadius: "var(--radius-sm)",
    outline: "none",
  },
  brandName: {
    fontSize: "var(--text-ui)",
    fontWeight: 600,
    letterSpacing: "-0.01em",
  },
  brandCopy: {
    marginTop: "var(--spacing-group)",
    maxWidth: {
      default: "28rem",
      "@media (min-width: 64rem)": "20rem",
    },
    fontSize: "0.875rem",
    lineHeight: "var(--leading-body)",
    color: "var(--color-text-secondary)",
  },
  columnWide: {
    gridColumn: {
      default: "span 2 / span 2",
      "@media (min-width: 40rem)": "span 1 / span 1",
    },
  },
  columnTitle: {
    fontSize: "0.875rem",
    lineHeight: "var(--leading-detail)",
    fontWeight: 500,
    color: "var(--color-text)",
  },
  columnList: {
    marginTop: "var(--spacing-inline)",
    display: "flex",
    flexDirection: "column",
    listStyle: "none",
    padding: 0,
  },
  link: {
    display: "inline-flex",
    minHeight: "2rem",
    alignItems: "center",
    borderRadius: "var(--radius-xs)",
    fontSize: "0.875rem",
    lineHeight: "var(--leading-detail)",
    color: {
      default: "var(--color-text-secondary)",
      "@media (hover: hover)": {
        default: "var(--color-text-secondary)",
        ":hover": "var(--color-text)",
      },
    },
    transitionProperty: "color",
    transitionDuration: "150ms",
    transitionTimingFunction: "cubic-bezier(0.4, 0, 0.2, 1)",
  },
  agentLink: {
    display: "inline-flex",
    minHeight: "2rem",
    alignItems: "center",
    borderRadius: "var(--radius-xs)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-label)",
    lineHeight: "var(--leading-detail)",
    color: {
      default: "var(--color-text-secondary)",
      "@media (hover: hover)": {
        default: "var(--color-text-secondary)",
        ":hover": "var(--color-text)",
      },
    },
    transitionProperty: "color",
    transitionDuration: "150ms",
    transitionTimingFunction: "cubic-bezier(0.4, 0, 0.2, 1)",
  },
  legalRow: {
    marginTop: {
      default: "var(--spacing-section-lg)",
      "@media (min-width: 40rem)": "var(--spacing-section-xl)",
    },
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: {
      default: "space-between",
      "@media (min-width: 64rem)": "flex-start",
    },
    columnGap: "var(--spacing-cluster)",
    rowGap: "var(--spacing-group)",
    borderTopWidth: "1px",
    borderTopStyle: "solid",
    borderTopColor: "color-mix(in oklab, var(--color-on-accent) 40%, transparent)",

    paddingTop: "var(--spacing-inset-md)",
    fontSize: "var(--text-label)",
    color: "var(--color-on-accent)",
  },
  copyright: {
    margin: 0,
  },
  divider: {
    display: {
      default: "none",
      "@media (min-width: 64rem)": "block",
    },
    height: "1rem",
    width: "1px",
    backgroundColor: "color-mix(in oklab, var(--color-on-accent) 40%, transparent)",
    order: {
      "@media (min-width: 64rem)": 9999,
    },
  },
  social: {
    display: "flex",
    alignItems: "center",
    gap: {
      default: "var(--spacing-related)",
      "@media (min-width: 64rem)": "var(--spacing-inline)",
    },
    order: {
      "@media (min-width: 64rem)": 9999,
    },
    listStyle: "none",
    padding: 0,
  },
  socialLink: {
    display: "grid",
    placeItems: "center",
    width: "1.5rem",
    height: "1.5rem",
    borderRadius: "var(--radius-xs)",
    transitionProperty: "opacity",
    transitionDuration: "150ms",
    transitionTimingFunction: "cubic-bezier(0.4, 0, 0.2, 1)",
    outlineColor: {
      ":focus-visible": "var(--color-on-accent)",
    },
    opacity: {
      default: 1,
      "@media (hover: hover)": {
        default: 1,
        ":hover": 0.75,
      },
    },
  },
  socialIcon: {
    width: {
      default: "1.25rem",
      "@media (min-width: 64rem)": "1.125rem",
    },
    height: {
      default: "1.25rem",
      "@media (min-width: 64rem)": "1.125rem",
    },
  },
  legalList: {
    display: "flex",
    width: {
      default: "100%",
      "@media (min-width: 64rem)": "auto",
    },
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: {
      default: "var(--spacing-group)",
      "@media (min-width: 64rem)": "var(--spacing-cluster)",
    },
    rowGap: "var(--spacing-inline)",
    marginLeft: {
      "@media (min-width: 64rem)": "auto",
    },
    listStyle: "none",
    padding: 0,
  },
  legalLink: {
    display: "inline-flex",
    alignItems: "center",
    borderRadius: "var(--radius-xs)",
    color: "inherit",
    textDecorationLine: {
      default: "none",
      "@media (hover: hover)": {
        default: "none",
        ":hover": "underline",
      },
    },
    outlineColor: {
      ":focus-visible": "var(--color-on-accent)",
    },
  },
});

const legalLinkClassName = cx("hit-area", sx(styles.legalLink));

export function UsefulShelfBadge() {
  return (
    <a
      href={`https://usefulshelf.co/?utm_source=${SITE_HOST}&utm_medium=referral&utm_campaign=badge&utm_content=text`}
      target="_blank"
      rel="noopener"
      className={legalLinkClassName}
    >
      Featured on UsefulShelf
    </a>
  );
}

export function Footer({ continuesSky = false }: { readonly continuesSky?: boolean }) {
  const year = new Date().getFullYear();
  return (
    <footer className={continuesSky ? "sky-fold sky-fold-continued" : "sky-fold"}>
      <div className={cx("container-x", sx(styles.inner))}>
        <div className={sx(styles.grid)}>
          <div className={sx(styles.brand)}>
            <a href="/" className={sx(styles.brandLink)}>
              <img src="/logo.png" alt="" width={28} height={28} className={sx(styles.brandLogo)} />
              <span className={sx(styles.brandName)}>{PRODUCT_NAME}</span>
            </a>
            <p className={sx(styles.brandCopy)}>
              AI pull request reviews on servers you run. MIT licensed, no per-seat fee, your GitHub
              credentials and model keys stay with you.
            </p>
          </div>

          <div>
            <p className={sx(styles.columnTitle)}>Product</p>
            <ul className={sx(styles.columnList)}>
              {PRODUCT_LINKS.map((link) => (
                <li key={link.href}>
                  <a href={link.href} className={sx(styles.link)}>
                    {link.label}
                  </a>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <p className={sx(styles.columnTitle)}>For agents</p>
            <ul className={sx(styles.columnList)}>
              {AGENT_FILES.map((resource) => (
                <li key={resource.path}>
                  <a
                    href={resource.path}
                    title={resource.description}
                    className={sx(styles.agentLink)}
                  >
                    {resource.path}
                  </a>
                </li>
              ))}
            </ul>
          </div>
          <div className={sx(styles.columnWide)}>
            <p className={sx(styles.columnTitle)}>Documentation</p>
            <ul className={sx(styles.columnList)}>
              {DOC_LINKS.map((doc) => (
                <li key={doc.url}>
                  <a
                    href={doc.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={sx(styles.link)}
                  >
                    {shortTitle(doc.title)}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className={sx(styles.legalRow)}>
          <p className={cx("tabular", sx(styles.copyright))}>
            © {year} {PRODUCT_NAME}. MIT licensed.
          </p>
          <span aria-hidden="true" className={sx(styles.divider)} />
          <ul className={sx(styles.social)}>
            {SOCIAL_LINKS.map(({ href, label, Icon }) => (
              <li key={href}>
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={label}
                  title={label}
                  className={sx(styles.socialLink)}
                >
                  <Icon className={sx(styles.socialIcon)} />
                </a>
              </li>
            ))}
          </ul>
          <ul className={sx(styles.legalList)}>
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

      <div aria-hidden="true" className="wordmark-clip container-x">
        <span className="wordmark-sky">{PRODUCT_NAME}</span>
      </div>
    </footer>
  );
}
