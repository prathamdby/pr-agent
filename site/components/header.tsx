import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import * as stylex from "@stylexjs/stylex";
import { ButtonLink } from "@/components/button";
import { ChevronRight, GitHubMark, Menu, X } from "@/components/icons";
import { ThemeToggle } from "@/components/theme-toggle";
import { TruncatedText } from "@/components/truncated-text";
import { PRODUCT_NAME } from "@/lib/seo";
import { REPO_URL } from "@/lib/site";
import { cx, sx } from "@/lib/ui";
import { shadows } from "../styles/shadows.stylex";
import { shared } from "@/styles/shared";

const NAV = [
  { href: "/#features", label: "How it works" },
  { href: "/#examples", label: "Examples" },
  { href: "/#pricing", label: "Pricing" },
  { href: "/#faq", label: "FAQ" },
] as const;

const INERT_SELECTOR = "main, .page-frame > footer";
const FOCUSABLE = "a[href], button:not([disabled])";

const styles = stylex.create({
  sentinel: {
    pointerEvents: "none",
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    height: "1px",
  },
  headerWrap: {
    position: "sticky",
    top: 0,
    zIndex: 40,
  },
  headerRest: {
    boxShadow: shadows.headerEdge,
  },
  bar: {
    position: "relative",
    zIndex: 10,
    display: "flex",
    height: "4rem",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "var(--spacing-group)",
  },
  brand: {
    display: "flex",
    minWidth: 0,
    alignItems: "center",
    gap: "var(--spacing-inline)",
    borderRadius: "var(--radius-sm)",
    color: "var(--color-text)",
  },
  brandLogo: {
    width: "1.75rem",
    height: "1.75rem",
    flexShrink: 0,
    borderRadius: "var(--radius-sm)",
    outline: "none",
  },
  brandText: {
    minWidth: 0,
    fontSize: "var(--text-ui)",
    fontWeight: 600,
    letterSpacing: "-0.01em",
  },
  nav: {
    display: {
      default: "none",
      "@media (min-width: 48rem)": "flex",
    },
    alignItems: "center",
    gap: "var(--spacing-hair)",
  },
  navLink: {
    height: "2.25rem",
    fontWeight: 400,
  },
  right: {
    display: "flex",
    alignItems: "center",
    gap: "var(--spacing-inline)",
  },
  githubLink: {
    display: {
      default: "none",
      "@media (min-width: 40rem)": "inline-flex",
    },
    height: "2.25rem",
    fontWeight: 400,
  },
  icon16: {
    width: "1rem",
    height: "1rem",
  },
  deploy: {
    height: "2.25rem",
  },
  menuButton: {
    width: "2.25rem",
    height: "2.25rem",
    paddingInline: 0,
    display: {
      "@media (min-width: 48rem)": "none",
    },
  },
  menuButtonOpen: {
    backgroundColor: "var(--color-surface)",
    color: "var(--color-text)",
    boxShadow: shadows.soft,
  },
  swap: {
    width: "1.25rem",
    height: "1.25rem",
  },
  swapFace: {
    display: "grid",
    placeItems: "center",
  },
  icon20: {
    width: "1.25rem",
    height: "1.25rem",
  },
  mdHidden: {
    display: {
      "@media (min-width: 48rem)": "none",
    },
  },
  menuIcon: {
    width: "1rem",
    height: "1rem",
    color: "var(--color-text-tertiary)",
  },
  menuDivider: {
    marginInline: "var(--spacing-related)",
    marginBlock: "var(--spacing-inline)",
    height: "1px",
    backgroundColor: "var(--color-line)",
  },
  menuWellIcon: {
    width: "1rem",
    height: "1rem",
  },
});

export function Header({ edgeBase = "surface" }: { readonly edgeBase?: "surface" | "wash" }) {
  const [open, setOpen] = useState(false);
  const [instant, setInstant] = useState(false);
  const [stuck, setStuck] = useState(false);
  const sentinel = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLElement>(null);
  const menu = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const node = sentinel.current;
    if (node === null) {
      return undefined;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry !== undefined) {
        setStuck(!entry.isIntersecting);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const covered = document.querySelectorAll(INERT_SELECTOR);
    covered.forEach((node) => node.setAttribute("inert", ""));
    const wide = matchMedia("(min-width: 48rem)");
    const onWide = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setInstant(true);
        setOpen(false);
      }
    };
    wide.addEventListener("change", onWide);
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        menuButton.current?.focus();
        return;
      }
      if (event.key !== "Tab" || header.current === null || menu.current === null) {
        return;
      }
      const stops = [
        ...header.current.querySelectorAll<HTMLElement>(FOCUSABLE),
        ...menu.current.querySelectorAll<HTMLElement>(FOCUSABLE),
      ].filter((node) => node.offsetParent !== null);
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (first === undefined || last === undefined) {
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      covered.forEach((node) => node.removeAttribute("inert"));
      wide.removeEventListener("change", onWide);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const closeForNavigation = () => {
    if (!open) {
      return;
    }
    flushSync(() => {
      setInstant(true);
      setOpen(false);
    });
  };

  const toggle = () => {
    setInstant(false);
    setOpen((value) => !value);
  };

  const dismiss = () => {
    setInstant(false);
    setOpen(false);
  };

  return (
    <>
      <div ref={sentinel} aria-hidden="true" className={sx(styles.sentinel)} />
      <div className={cx("site-header", sx(styles.headerWrap))}>
        <header
          ref={header}
          data-stuck={stuck}
          data-open={open}
          className={sx(stuck || open ? null : styles.headerRest)}
        >
          <div aria-hidden="true" className="site-header-fill" />
          <div className={cx("container-x", sx(styles.bar))}>
            <Link to="/" className={sx(styles.brand)} aria-label={`${PRODUCT_NAME} home`}>
              <img src="/logo.png" alt="" width={28} height={28} className={sx(styles.brandLogo)} />
              <TruncatedText className={cx(sx(shared.truncate), sx(styles.brandText))}>
                {PRODUCT_NAME}
              </TruncatedText>
            </Link>

            <nav aria-label="Primary" className={sx(styles.nav)}>
              {NAV.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  className={cx("btn btn-ghost nav-link", sx(styles.navLink))}
                >
                  {item.label}
                </a>
              ))}
            </nav>

            <div className={sx(styles.right)}>
              <span className="header-theme">
                <ThemeToggle />
              </span>
              <a
                href={REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className={cx("btn btn-ghost btn-leading", sx(styles.githubLink))}
              >
                <GitHubMark className={sx(styles.icon16)} />
                <span>GitHub</span>
              </a>
              <ButtonLink
                href="/#usage"
                className={sx(styles.deploy)}
                trailingIcon={<ChevronRight className={sx(styles.icon16)} />}
                onClick={closeForNavigation}
              >
                Deploy
              </ButtonLink>
              <button
                ref={menuButton}
                type="button"
                className={cx(
                  "btn btn-ghost",
                  sx(styles.menuButton, open ? styles.menuButtonOpen : null),
                )}
                aria-expanded={open}
                aria-controls="mobile-menu"
                aria-label={open ? "Close menu" : "Open menu"}
                onClick={toggle}
              >
                <span className={cx("swap", sx(styles.swap))} aria-hidden="true">
                  <span data-shown={!open} className={sx(styles.swapFace)}>
                    <Menu className={sx(styles.icon20)} />
                  </span>
                  <span data-shown={open} className={sx(styles.swapFace)}>
                    <X className={sx(styles.icon20)} />
                  </span>
                </span>
              </button>
            </div>
          </div>
        </header>

        {open ? (
          <>
            <div
              aria-hidden="true"
              data-top={edgeBase === "wash" ? "wash" : undefined}
              className={cx("toolbar-fade", sx(styles.mdHidden))}
            />
            <div
              aria-hidden="true"
              data-top={edgeBase === "wash" ? "wash" : undefined}
              className={cx("toolbar-edge", sx(styles.mdHidden))}
            />
          </>
        ) : null}
        <div
          aria-hidden="true"
          data-open={open}
          data-instant={instant}
          className={cx("menu-scrim", sx(styles.mdHidden))}
          onClick={dismiss}
        />
        <nav
          ref={menu}
          id="mobile-menu"
          aria-label="Primary, mobile"
          data-open={open}
          data-instant={instant}
          className={cx("menu-panel", sx(styles.mdHidden))}
        >
          {NAV.map((item) => (
            <a key={item.href} href={item.href} onClick={closeForNavigation} className="menu-row">
              {item.label}
              <ChevronRight className={sx(styles.menuIcon)} />
            </a>
          ))}
          <div aria-hidden="true" className={sx(styles.menuDivider)} />
          <div className="menu-theme">
            <ThemeToggle />
          </div>
          <a
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={dismiss}
            className="menu-well"
          >
            <GitHubMark className={sx(styles.menuWellIcon)} />
            GitHub
          </a>
        </nav>
      </div>
    </>
  );
}
