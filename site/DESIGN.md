# PR Agent Design System

This file describes how the landing page in `site/` looks and why, so a later change keeps the same design. It is the reference for tokens, StyleX recipes, global classes, and the rules behind them. Read it before touching `site/app/globals.css`, anything under `site/components/`, or the copy in `site/lib/content.ts` and `site/lib/heroContent.ts`.

The page is a Vite 8 + Rolldown app with React and React DOM 19, TanStack Router, TanStack Redact by default, StyleX extracted CSS, and Bun 1.5.0 for the site package. The header, hero, footer, and scroll bar hydrate on load; sections below the fold render as static HTML islands using native controls (`<input type="radio">` tabs, `<details name="faq">`) and document-delegated progressive enhancements (clipboard copy, truncated tooltips, overlay scrollbars), so `/` loads no section chunk; other routes prefetch chunks on link intent without holding or replaying clicks. `site/` is standalone and not an npm workspace. StyleX owns component styles under `site/components/` (and every `.stylex` file is imported by relative path without an extension); `site/app/globals.css` keeps `:root` tokens, preflight, base layer, complex surface/sky recipes, and a small set of global classes (`container-x`, `card`, `chip`, `window`, `btn*`, `copy-label-*`, `sky-*`, `wash*`, `menu-*`, `tabs-*`, `disclosure`, `swap`, `theme-*`, `wordmark-*`). Every colour comes from the semantic tokens in `globals.css`; no Tailwind runtime or utility compiler is installed. Build with `SITE_RENDERER=react-dom` for the React DOM comparison build; Redact is the default. Everything below is copied from the real files. When a file and this document disagree, fix one of them in the same PR, subject to the site-copy permission gate below.

## Contents

1. [Reference and mood](#reference-and-mood)
2. [House rules](#house-rules)
3. [Typography](#typography)
4. [Colour](#colour)
5. [Themes](#themes)
6. [Radii](#radii)
7. [Depth](#depth)
8. [Motion](#motion)
9. [Spacing](#spacing)
10. [Layout](#layout)
11. [Components](#components)
12. [Icons and marks](#icons-and-marks)
13. [Content and voice](#content-and-voice)
14. [Do and don’t](#do-and-dont)
15. [Verification](#verification)
16. [File map](#file-map)

## Reference and mood

The PR Agent Design System is a calm, product-led look, light or dark: a white sheet on a grey backdrop, one blue accent, soft blue washes behind real GitHub output, and a lot of air. Hold these traits whatever section you add:

- **A white sheet over a light grey backdrop.** `.page-frame` is the sheet: `--color-surface`, `min-height: 100svh`, and from `min-width: 84rem` it caps at `max-width: 84rem`, centres, and takes `shadows.card`. The `<body>` behind it is `--color-bg`. The sheet runs from the top edge, so the sticky header has nothing to fight, to the bottom edge, where the footer wordmark meets the fold.
- **Generous whitespace.** Sections breathe with `--spacing-section-sm` (64px), `--spacing-section-md` (80px) from 40rem, and `--spacing-section-lg` (96px) from 64rem. Nothing sits closer than it must.
- **One blue accent, sampled from the logo** (`site/assets/logo-source.png`): sky `#339bfd` and royal `#1e69e9`. Everything else is grey or white.
- **Wash panels behind product mock-ups.** A soft blue gradient that deepens towards the bottom (`.wash`), with blurred cloud puffs (`.wash-clouds`).
- **One sky across the page.** The hero rises out of a sky under the transparent header (`.sky-rise`), pricing sits in a sky band with a cloud-filled `$0` (`.sky-band` and `.figure-sky`), and small marks on white (eyebrows, step pills, feature step tiles, the hero word pill) take a pale sky fill (`.sky-tint`). Clouds replace grids everywhere.
- **GitHub-styled output mocks inside those washes** (`site/components/github-output/`), so the reader sees what lands on a pull request rather than an abstract illustration.
- **A sky fold closing the page.** The closing banner and the footer share one sky that deepens from the white sheet to the logo’s sky blue (`.sky-fold-lead` and `.sky-fold`), and a giant white brand wordmark rises out of it (`.wordmark-clip` and `.wordmark-sky`, rendered by `site/components/footer.tsx`).
- **Clean cut and calm.** Depth comes from soft layered shadows (`shadows.*`), never from borders. Hairline `--color-line` rules only separate rows inside a card or frame a mock’s chrome.
- **Two themes, one switch.** Light and dark share every component. `:root[data-theme="dark"]` re-points the primitives and nothing else changes. A script in the head sets the theme before first paint, from `localStorage` or else the system preference, and keeps `theme-color` in step (`#ffffff` light, `#0b111c` dark). See [Themes](#themes).

## House rules

These rules are followed without exception. They are grouped the way the site applies them, each with the class or token that implements it.

### User interface

- Radii are concentric: outer radius = inner radius + padding. See [Radii](#radii) for the `.tabs-shell` maths.
- Align optically, not geometrically. `.btn` uses `line-height: 1` with `align-items: center` so icon and label share one optical centre; list bullets sit at `margin-top: var(--spacing-inline)` and 0.375rem rather than on the line box centre.
- A button with an icon on one side takes less padding on that side: `.btn-trailing` is `padding-inline: 1rem 0.75rem`, `.btn-leading` is `0.75rem 1rem`.
- Depth is layered `box-shadow`, not borders. The first layer of every shadow token is a hairline standing in for a border.
- Raster images carry a 1px, 8% outline so a light image still has an edge: `img { outline: 1px solid rgb(0 0 0 / 0.08); outline-offset: -1px; }`. The logo, which already has an edge, opts out with `outline-none`.
- Icon stroke matches text weight: Hugeicons stroke-rounded at `strokeWidth={1.5}` beside Allo at 400–500.

### Animation

- Animate from the trigger. The mobile menu grows out of the menu button’s corner (`transform-origin: top right`, `scale 0.94` to `1`); the copied check grows out of the copy icon (`.swap`).
- The mobile menu opens in 180ms and closes in 120ms, both `var(--ease-out-quart)`, so it leaves faster than it arrives. `.menu-panel` and `.menu-scrim` use `@starting-style` for the entrance and `transition-behavior: allow-discrete` for `display`. Escape closes the menu and returns focus to the menu button; a click on the scrim closes it too. Following a menu link (or the header “Deploy” button) while it is open sets `data-instant="true"` and closes it inside `flushSync`, with no exit, so nothing is still fading when the browser measures the anchor.
- Exits are quicker than entrances. A hidden `.swap` child finishes at `scale: 0.92` and `opacity: 0` in 160ms; the shown child takes 200ms.
- Name the transition properties. Never `transition: all`. `.btn` lists `background-color, color, box-shadow, translate, scale`.
- Buttons lift and press. The primary button rises `translateY(-1px)` on hover and sinks to `scale 0.97` on press in 80ms; every `.btn` presses. Release takes 220ms on `cubic-bezier(0.2, 0.8, 0.2, 1)`, so it settles back with a slight spring. The accepted press range is 0.95–0.98. The hero pill link, which is button-shaped, presses with `active:scale-[0.97]`.
- Icon swaps cross-fade on `opacity` and `scale` only. A hidden icon sits at `scale 0.92`, not `scale(0)`, so it does not appear from nothing (`.swap`).
- Transitions for interactions, keyframes for one-offs. `.btn`, `.swap`, `.menu-panel`, and `.disclosure` transition; `rise` and `panel-in` are keyframes. `panel-in` only plays when a tab is picked with the pointer: on page load and while arrowing through the strip the panel switches instantly, because keyboard-driven actions should not animate.
- Themes crossfade; they do not snap and they do not freeze transitions. The toggle runs the switch inside `document.startViewTransition`, and `::view-transition-old(root)` and `::view-transition-new(root)` run 200ms. The toggle has its own `view-transition-name: theme-toggle` and is drawn live, so its thumb never ghosts. Where the API is missing, or under `prefers-reduced-motion: reduce`, the theme changes instantly. The moon’s settle overshoots by about 16%, not a large bounce.
- `will-change: transform` on anything that jitters by 1–2px during motion: `.window`.
- Stagger entrances in small groups. The hero runs the `rise` keyframes at 0ms, 60ms, and 120ms for its three blocks inside `prefers-reduced-motion: no-preference`.
- No animation on page load unless intentional. The hero rise is the one intentional load animation. Every other section is still until the reader acts.
- Hover feedback is instant: colour and background hovers run 150ms, never longer.
- All motion goes away under `prefers-reduced-motion: reduce`: no lift, no press scale, no sheen, no copy ring, no menu scale, no thumb travel or icon rotation.

### Typography

- Only `woff2`, self-hosted: `/fonts/Allo-Variable.woff2` and `/fonts/GeistMono-Variable.woff2`.
- `font-variant-numeric: tabular-nums` on numbers that align or change: `table` applies it in `@layer base`, and the `.tabular` utility covers step numbers, `$0`, `#284`, tab counts, the copyright line, the price pill, check stats and timers, verification line numbers, and eyebrows. Both pair it with `text-rendering: geometricPrecision`, because Chromium’s hinted per-glyph advances otherwise vary digit to digit even with `tnum`; running prose stays proportional.
- Long text stays at 60–75 characters per line. Descriptions cap at 46ch to 58ch (`maxWidth` in the component StyleX), and FAQ answers cap at 52ch. `ch` is the width of a zero, wider than Allo’s average letter, so check real lines: FAQ answers at 52ch run about 70 characters.
- `text-wrap: balance` on `h1` to `h6`, and `text-wrap: pretty` on `p`, `li`, `dd`, `dt`, and `figcaption`; both set in `@layer base`. `.chip` balances its lines too. Short card titles such as the PR mock title use StyleX `textWrap: "balance"`; the capabilities detail paragraph is the only `.text-balance` class, and paragraphs, descriptions, and list items keep `.text-pretty`, even where an engine leaves a residual orphan. One paragraph carries a measured `text-balance` exception: the review capability detail at 320px, where Chromium `pretty` leaves `attention.` alone while `balance` wraps it with `that need attention.` Keep overrides to six lines or fewer and never override a heading with `text-wrap: wrap`, `text-wrap: pretty`, or `white-space: nowrap`. The CTA heading’s deliberate below-40rem pill stack (`display: "flex"` in its StyleX block) reads as three balanced display lines, an intentional exception to single-line balance.
- `overflow-wrap: break-word` on paragraphs; `overflow-wrap: anywhere` on the 404 resource paths where a long token must wrap. Never use `word-break: break-all` or `line-break: anywhere`.
- `white-space: nowrap` on labels that must not break in flex rows: `.btn`, `.menu-row`, `.menu-well`, `GhPill`, `Eyebrow`, the PR mock tabs, check labels, check stats, and `Details`, plus `.wordmark-sky`. A crowded mock row wraps as a row (`flex-wrap`) instead of squeezing a label; standalone callout chips keep `maxWidth: "100%"` and wrap on balanced lines.
- Ellipsised text gets a tooltip only when it is cut: `TruncatedText` (`site/components/truncated-text.tsx`) sets `title` from the full visible text on pointer enter or focus when `scrollWidth > clientWidth`, and clears it otherwise. It wraps every truncated label (the clone command, header product name, mock URL, mock check status lines, verification finding, and `GhComment` header), with `shared.truncate` and StyleX `minWidth: 0` on the flex child so it can shrink.
- Chinese typography is scoped with `:lang(zh)`; `<html lang="en">` keeps English rules. `:lang(zh)` gets `text-autospace: normal` and `text-spacing-trim: trim-start`; code, inputs, and monospaced text reset to `no-autospace` and `space-all`; Chinese paragraphs justify at `max-width: 26em`, excluding `.figure-sky`, `.inline-flex`, and `.tabular`. No Chinese copy or headings exist today, so BudouX break points and `word-break: keep-all` for Chinese headings stay unset rather than making headings unbreakable.
- Non-breaking spaces (U+00A0) join only an em dash to its name and a number to its unit. The copy has no em dash pair. Published docs in `site/lib/llmsKnowledge.ts` join these number and unit pairs: `5 minutes`, `4 GB`, `65,536 UTF-16`, `14 days`, three `30 days`, two `1 MiB`, and `8 MiB`; `site/public/llms.txt` is regenerated from them.
- Font smoothing on the root: `-webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale`.
- Copy is written in normal capitalisation. Use `text-transform` if caps are ever needed. Nothing on the page is shouted today.
- Smart punctuation: curly quotes, en dashes for ranges (`P0–P2`, `lines 148–152`), the ellipsis character (`/ask …`), middle dots as separators (`/review · /describe`). No em dashes anywhere.
- `text-underline-position: from-font` on the root; `text-decoration-skip-ink: auto` and `text-underline-offset: 3px` on `a`.

### Colours

- Every palette step has a purpose. The primitives in `:root` are exactly the values the semantic tokens need, nothing more.
- Components use semantic tokens only, never primitives. `--palette-*` is read only inside `:root`, the wash shadow-ink rules, and `site/styles/shadows.stylex.ts`.
- Tokens are named by purpose (`surface-raised`, `text-tertiary`, `wash-strong`), not by hue.
- `accent` is reserved for the brand blue. Status colours have their own tokens.
- Contrast is measured against the real background, in both themes. Light `text-tertiary` (`#687286`) clears 4.5:1 on both `surface` (4.8:1) and `surface-raised` (4.5:1), so small labels and muted detail stay readable. Do not lighten it; anything paler fails on `surface-raised`. Dark `text-tertiary` (`#8390a6`) reads 5.9:1 on `surface` (`#0b111c`), 5.4:1 on `surface-raised` (`#131a27`), and 4.9:1 on `surface-hover`; dark `text-secondary` (`#a7b2c4`) reads 8.8:1 on `surface`; `accent-text` (`#7ab8ff`) reads 9.1:1. Two exceptions are approved: the white legal bar on the deep end of the sky fold (see [Footer and wordmark](#footer-and-wordmark)), and the cloud-filled `$0` in the pricing band, which is display art at 200px and up and stays real text (see [Section, heading, eyebrow](#section-heading-eyebrow)).
- Dark is a second set of values for the same primitives behind one switch, `:root[data-theme="dark"]`. Components never branch on the theme and carry no `dark:` overrides.
- Gradients interpolate `in oklab`: `.wash`, `.sky-tint`, `.sky-rise`, `.sky-band`, `.figure-sky`, `.sky-fold-lead`, `.sky-fold`, `.wordmark-sky`, and the comparison column wash (`styles.highlight` in `site/components/alternatives.tsx`).

### Accessibility

- Native elements first: `<button>`, `<a>`, `<details name="faq">`, `<table>`, `<dl>`, `<figure>`, `<ol>`.
- `:focus-visible`, not `:focus`: `outline: 2px solid var(--color-focus); outline-offset: 2px`, which reads as a 2px gap and a 2px blue ring.
- The theme toggle is a `role="group"` named “Theme” holding two `aria-pressed` buttons named “Light theme” and “Dark theme”. The icons stay decorative.
- While the mobile menu is open, `main` and the footer are `inert`, Tab cycles inside the header and the menu, and Escape returns focus to the menu button.
- `tabindex` is only ever `0` or `-1`: the roving tab strip in `site/components/use-cases.tsx` and the scrollable preview region.
- Icon-only buttons carry `aria-label`. The menu button reads “Open menu” or “Close menu” with `aria-expanded` and `aria-controls`.
- Every `<img>` has `alt`. The logo beside the product name uses `alt=""` because the name carries the meaning.
- Labels are visible. The page has no inputs; if one arrives, no placeholder-only labels.
- Never block paste, keep submit enabled. Not exercised today. Keep it that way if a form arrives.
- Hit areas are at least 24px, preferably 40–44px: `.btn` is 40px tall, header buttons 36px, mobile menu links and tabs 44px, footer links `minHeight: 2rem` via `styles.link`, the footer social marks `styles.socialLink` at 1.5rem. Small text links that cannot grow without moving the layout (the footer legal bar, the 404 resource paths, the `GhDetails` summary in mocks) take `.hit-area`, a `::after` that reaches 4px above and below and 6px to each side. Keep that inset under half the gap to the next target.
- `.btn` sets `cursor: pointer` (preflight resets buttons to the default cursor), the shared `.btn` class sets `user-select: none`, and `html` clears `-webkit-tap-highlight-color` so the press scale is the only tap feedback.
- Mock links are inert. Mocks render plain text and code spans because a mock has no real thread to open.
- `pointer-events: none` on decoration: rails, the header sentinel, wash textures, the hero, pricing, and sky fold clouds, the hero fade, the comparison column wash, the wordmark.
- Hover styles only inside `@media (hover: hover)` in `globals.css` and in StyleX property conditions.
- `prefers-reduced-motion` is honoured: keyframe entrances set StyleX `animationName`/duration/timing/fill only inside `no-preference`, the `.disclosure` height animation is inside `no-preference`, and `reduce` removes the button lift, press scale, sheen, and copy ring, zeroes the `.btn-trailing` chevron, `.disclosure-icon`, `.menu-panel`, `.menu-scrim`, `.theme-thumb`, and `.swap` transitions, and turns smooth scrolling off.
- `role="status"` for quiet confirmations (`CopyButton`, where the region is a sibling of the button so the confirmation never joins the button’s accessible name); `role="alert"` only for something that needs attention now.
- Never colour alone. Every comparison mark and pill pairs its colour with an icon or text.
- The skip link is the first focusable element in `<body>`.

### Layout

- `html { scroll-padding-top: 80px }` clears the 64px sticky header for anything scrolled into view, including keyboard focus, so a focused control is never hidden under the header. Anchor targets add `shared.scrollMtPageSm` (20px) on top, so every anchored section's first line lands exactly 100px down.
- `html { overscroll-behavior: none }` is gated by `@media (pointer: fine)` to disable page overscroll for a fine primary pointer. Coarse-pointer devices keep native overscroll and pull-to-refresh.
- Group spacing is at least twice item spacing: cards use `var(--spacing-group)` gaps inside sections that start at `var(--spacing-block)` (`var(--spacing-region)` from 40rem); footer links stack at `2rem` minimum height under headings at `var(--spacing-inline)` inside columns at `var(--spacing-region)`.

### Writing

- Buttons lead with a verb: “Deploy yourself”, “Copy prompt”, “Open an issue”, “Copy command”.
- Confirmations say what happened: “Copied to clipboard”.
- Step labels are consistent within a list: “Step 1” in the features timeline, “Step 01” in the quickstart, always `tabular`.
- Links describe their target: “Read the feature docs”, never “click here”.
- Sentence case everywhere, including headings, tab labels, and table headers.
- Toggles are named for their on state. None today.
- Empty states help. None today; the page has no data views.
- Address the reader as “you”: “Your servers, your keys”.

## Typography

### Fonts

| Token         | Value                                                                             | Purpose                               |
| ------------- | --------------------------------------------------------------------------------- | ------------------------------------- |
| `--font-sans` | `"Allo", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif` | Everything except code                |
| `--font-mono` | `"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`          | `code`, `pre`, `kbd`, commands, paths |

Both faces are variable (`font-weight: 100 900`), `font-display: swap`, self-hosted under `site/public/fonts/`. Allo’s licence is `site/public/fonts/licenses/allo-OFL.txt`. Geist Mono’s licence is `site/public/fonts/licenses/geist-OFL.txt`. `site/lib/seo.ts` emits the sans file preload link (`rel="preload" as="font" type="font/woff2" crossOrigin="anonymous"`), and `site/lib/htmlDocument.ts` writes it into both prerendered and dev SSR documents. Mono loads on demand. The woff2 files are produced by `python3 site/scripts/subset-site-fonts.py` from the TTF masters in `site/assets/fonts/`. The script requires fontTools 4.68.0 and brotli 1.2.1 (`python3 -m pip install fonttools==4.68.0 brotli==1.2.1`). They keep Latin-1, Latin Extended-A, and the painted extras. Rerun the script when painted text gains a missing character or when a new weight or OpenType feature is used.

Allo’s roundness stays at its default, 50. The subset script pins `ROND` there before subsetting, because the pages never move that axis, and optical size still follows the font size. It passes `ccmp`, `liga`, `kern`, `tnum`, and `calt`. `code`, `pre`, and `kbd` set `font-feature-settings: normal`.

Weights are tokens (see [Type scale](#type-scale)): 400 for body copy and ghost nav items, 480 for display headings, 520 for card titles and eyebrows, 530 for row headings, 560 for step pills, 500 for buttons and labels, 600 for the brand name in the header and footer and for the bot name inside mocks. Nothing heavier.

### Type sizes

Stock rem sizes (12px, 14px, 16px, 18px and up) cover most text in StyleX `fontSize` values. The sizes between them are `:root` tokens named by the job they do (`--text-*`). Each sets font-size only, so line height and weight stay with the caller; display headings keep their fluid `clamp(...)` values.

| Token          | Value       | Purpose                                                                   |
| -------------- | ----------- | ------------------------------------------------------------------------- |
| `--text-badge` | `0.625rem`  | 10px. The bot badge and counters inside mock chrome                       |
| `--text-meta`  | `0.6875rem` | 11px. Meta lines, inline code, pills, and `pre` blocks inside mocks       |
| `--text-label` | `0.8125rem` | 13px. Eyebrows, small print, compact controls, and code blocks            |
| `--text-ui`    | `0.9375rem` | 15px. Card copy, row and FAQ headings, tabs, menu links, and product name |
| `--text-lead`  | `1.0625rem` | 17px. Card titles, and section descriptions from 40rem                    |

The tokens are `rem`, so they follow a reader's browser font size the way a rem-based `font-size` already does.

### Type scale

Weight, tracking, and line height are `:root` tokens too, so a StyleX recipe names the job (`var(--font-weight-display)`) rather than a number. `--font-weight-*` reads the `--weight-*` primitives, `--tracking-*` and `--leading-*` are read directly with `var()`.

| Token                     | Value                | Purpose                                                                 |
| ------------------------- | -------------------- | ----------------------------------------------------------------------- |
| `--font-weight-body`      | `400`                | `font-body`. Body copy, set on `body`                                   |
| `--font-weight-display`   | `480`                | `font-display`. Hero, CTA, 404, section `h2`, and tab panel `h3`        |
| `--font-weight-title`     | `520`                | `font-title`. Card titles, step titles, eyebrows                        |
| `--font-weight-heading`   | `530`                | `font-heading`. Row headings, FAQ questions, comparison rows, menu rows |
| `--font-weight-pill`      | `560`                | `font-pill`. Step pills and step labels                                 |
| `--tracking-display`      | `-0.04em`            | `tracking-display`. Hero, CTA, and 404 headings                         |
| `--tracking-title`        | `-0.005em`           | `tracking-title`. Card titles                                           |
| `--tracking-label`        | `0.01em`             | `tracking-label`. Eyebrows                                              |
| `--tracking-pill`         | `0.02em`             | `tracking-pill`. Step pills and step labels                             |
| `--leading-display`       | `1`                  | `leading-display`. Hero, CTA, and 404 headings                          |
| `--leading-support`       | `calc(1.5 + air)`    | `leading-support`. Hero support and the CTA sentence                    |
| `--leading-description`   | `calc(1.55 + air)`   | `leading-description`. Section descriptions                             |
| `--leading-body`          | `calc(1.6 + air)`    | `leading-body`. Card body, muted detail, FAQ answers, code blocks       |
| `--leading-mock`          | `calc(1.65 + air)`   | `leading-mock`. Text inside the GitHub mocks                            |
| `--leading-compact`       | `calc(1 / 0.75)`     | Compact single-line labels and chips (1.33333, avoiding calc rounding)  |
| `--leading-compact-ratio` | `0.75`               | Denominator for `--leading-compact`                                     |
| `--leading-detail`        | `calc(1.25 / 0.875)` | Detail copy inside cards and mocks (1.42857)                            |
| `--leading-detail-ratio`  | `0.875`              | Denominator for `--leading-detail`                                      |
| `--leading-panel`         | `calc(2 / 1.5)`      | Larger panel headings inside tabs (1.33333)                             |
| `--leading-panel-ratio`   | `1.5`                | Denominator for `--leading-panel`                                       |
| `--weight-body`           | `400`                | Primitive behind `--font-weight-body` (380 in dark)                     |
| `--weight-display`        | `480`                | Primitive behind `--font-weight-display` (470 in dark)                  |
| `--weight-title`          | `520`                | Primitive behind `--font-weight-title` (490 in dark)                    |
| `--weight-heading`        | `530`                | Primitive behind `--font-weight-heading` (500 in dark)                  |

`air` is `--leading-air`, `0` in light and `0.05` in dark. Light type on a dark ground blooms and looks heavier than the same type the other way round, so dark compensates in the primitives rather than in components. The weight tokens read `--weight-*` primitives (light: body 400, display 480, title 520, heading 530; dark: body 380, display 470, title 490, heading 500), body text takes `--tracking-body: 0.005em` (set on `body` with the body weight), and the line heights gain `0.05` (body 1.65, mock 1.7).

Vertical rhythm around a section heading: the eyebrow sits 20px above the `h2` (`--spacing-group`), the description 12px below it (`--spacing-related`), and the action sits beside it with `--spacing-cluster` / `--spacing-region` in `SectionHeading`.

### Headings

| Where                     | Recipe                                                                                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hero `h1`                 | `styles.heading` in `site/components/hero.tsx`: clamp(2.5rem, 5.6vw, 4.75rem), display weight, leading-display, tracking-display, max-width 18.75rem / 61.25rem |
| CTA banner `h2`           | `styles.heading` in `site/components/cta-banner.tsx`: clamp(2.375rem, 4.8vw, 4rem), display weight, leading-display, tracking-display                           |
| 404 `h1`                  | `styles.title` in `site/components/not-found.tsx`: clamp(2rem, 4vw, 3rem), display weight, leading-display, tracking-display                                    |
| Section `h2`              | `styles.title` in `site/components/section.tsx`: clamp(1.875rem, 3.4vw, 2.625rem), display weight, line height 1.12, tracking -0.025em                          |
| Tab panel `h3`            | `styles.title` in `site/components/use-cases.tsx`: 1.5rem, display weight, tracking -0.02em                                                                     |
| Quickstart step `h3`      | `styles.stepTitle` in `site/components/quickstart.tsx`: 1.25rem, title weight, tracking -0.015em                                                                |
| Feature step `h3`         | `styles.title` in `site/components/features.tsx`: 1.125rem, title weight, 1.25rem on `sm`                                                                       |
| Card and pricing `h3`     | `styles.title` in `site/components/pricing.tsx` and `styles.cardTitle` in `site/components/alternatives.tsx`: lead size, title weight, tracking-title           |
| Row heading, FAQ question | `styles.title` in `site/components/capabilities.tsx` and `styles.question` in `site/components/faq.tsx`: UI size, heading weight                                |
| Pricing figure            | `figure-sky tabular` (clamp(12.5rem, 20.8vw, 17.5rem), weight 500, line height 0.84, tracking -0.06em, cloud fill)                                              |

The pattern: weights in the 480–530 range, tighter tracking as the size grows (`-0.015em` at 20px up to `-0.04em` at 76px), line height of `1` for the largest display type and `1.12` for section headings (the pricing figure, at `0.84` and `-0.06em`, is display art), and `clamp()` for anything that scales with the viewport. Headings never go bold. The hero `h1` keeps the brand in a `sr-only` span (`HERO_BRAND`) so the accessible name matches the markdown page while only the tagline is visible.

### Body and labels

| Role                | Recipe                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hero support        | `styles.support` in `site/components/hero.tsx`: max-width 38.75rem, leading-support, text-secondary, 1rem / 1.125rem                                    |
| Section description | `styles.description` in `site/components/section.tsx`: max-width 58ch, leading-description, text-secondary, 1rem / text-lead                            |
| Card body           | `styles.detail` in `site/components/capabilities.tsx` and `styles.description` in `site/components/use-cases.tsx`                                       |
| Muted detail        | `styles.detail` in `site/components/features.tsx` with text-tertiary                                                                                    |
| Eyebrow             | `styles.eyebrow` in `site/components/section.tsx`: label size, title weight, tracking-label, accent text on the sky-tint pill                           |
| Step pill           | `styles.stepBadge` in `site/components/features.tsx`: xs size, pill weight, tracking-pill, accent text on the sky-tint pill                             |
| Small print         | `styles.hint` in `site/components/quickstart.tsx`: label size, text-tertiary                                                                            |
| Mock body           | `styles.comment` in `site/components/github-output/primitives.tsx`: xs size, leading-mock, text; meta size for meta lines; badge size for the bot badge |

Numbers that count or line up take `.tabular` (`font-variant-numeric: tabular-nums` with `text-rendering: geometricPrecision`): `$0`, `Step 1`, `#284`, tab counts, the copyright year, the price pill, check stats, verification line numbers, and eyebrows. Table cells inherit the same pair from `table` in `@layer base`.

## Colour

### Primitives

Raw values live in `:root` as `--palette-*`. Only `:root`, the `.wash` base rules, and `site/styles/shadows.stylex.ts` read them, so a component can only reach a colour through the purpose it serves. The one exception is shadow ink: `--shadow-ink` and the `.wash` rules pick between the two `--palette-ink-*` channels (see [Depth](#depth)). Blues are sampled from `site/assets/logo-source.png`.

Light values are in `:root`. The dark column is what `:root[data-theme="dark"]` re-points; a dash means the primitive never changes, so the brand blues, white, and the cloud art look the same in both themes.

| Primitive                     | Light                                                            | Dark                                                           | Feeds                                          |
| ----------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------- |
| `--palette-white`             | `#ffffff`                                                        | none                                                           | `on-accent`, `cloud-lit`                       |
| `--palette-backdrop`          | `#f6f7f9`                                                        | `#05080f`                                                      | `bg`                                           |
| `--palette-surface`           | `#ffffff`                                                        | `#0b111c`                                                      | `surface`                                      |
| `--palette-surface-raised`    | `#f6f7f9`                                                        | `#131a27`                                                      | `surface-raised`                               |
| `--palette-gray-100`          | `#eef0f3`                                                        | `#1b2333`                                                      | `surface-hover`                                |
| `--palette-gray-200`          | `#e3e6eb`                                                        | `#232d3e`                                                      | `line`                                         |
| `--palette-gray-500`          | `#687286`                                                        | `#8390a6`                                                      | `text-tertiary`                                |
| `--palette-gray-700`          | `#4a5568`                                                        | `#a7b2c4`                                                      | `text-secondary`                               |
| `--palette-gray-950`          | `#0f1522`                                                        | `#e9eef6`                                                      | `text`                                         |
| `--palette-overlay`           | `#ffffff`                                                        | `#131a27`                                                      | `overlay`                                      |
| `--palette-overlay-hover`     | `#f6f7f9`                                                        | `#1b2333`                                                      | `overlay-hover`                                |
| `--palette-overlay-well`      | `#f6f7f9`                                                        | `#0b111c`                                                      | `overlay-well`                                 |
| `--palette-scrim`             | 22% ink                                                          | 55% ink                                                        | `scrim`                                        |
| `--palette-blue-50`           | `#edf5ff`                                                        | none                                                           | `cloud-pale`                                   |
| `--palette-blue-100`          | `#d9eafe`                                                        | none                                                           | `cloud-soft`                                   |
| `--palette-blue-200`          | `#b9dcfc`                                                        | none                                                           | `cloud-deep`                                   |
| `--palette-blue-600`          | `#1e69e9`                                                        | none                                                           | `accent-solid` (logo royal)                    |
| `--palette-blue-hover`        | `#2a74f0`                                                        | none                                                           | `accent-hover`                                 |
| `--palette-blue-press`        | `#1a5dd0`                                                        | none                                                           | `accent-press`                                 |
| `--palette-wash-50`           | `#edf5ff`                                                        | `#0f1b30`                                                      | `wash-soft`                                    |
| `--palette-wash-100`          | `#d9eafe`                                                        | `#142645`                                                      | `wash-mid`                                     |
| `--palette-wash-200`          | `#b9dcfc`                                                        | `#1c3768`                                                      | `wash-strong`                                  |
| `--palette-toolbar-edge`      | `color-mix(in srgb, rgb(15 21 34) 22%, var(--palette-surface))`  | `color-mix(in srgb, rgb(3 6 12) 55%, var(--palette-surface))`  | `toolbar-edge`                                 |
| `--palette-toolbar-edge-wash` | `color-mix(in srgb, rgb(15 21 34) 22%, var(--palette-wash-200))` | `color-mix(in srgb, rgb(3 6 12) 55%, var(--palette-wash-200))` | `toolbar-edge-wash`                            |
| `--palette-sky-deep`          | `#339bfd`                                                        | `#1d4fb0`                                                      | `accent-bright` (logo sky in light)            |
| `--palette-accent-tint`       | `#edf5ff`                                                        | `#12213a`                                                      | `accent-soft`                                  |
| `--palette-accent-ink`        | `#1858cc`                                                        | `#7ab8ff`                                                      | `accent-text`, `focus`                         |
| `--palette-haze`              | `#ffffff`                                                        | `#8fb4ff`                                                      | `haze`                                         |
| `--palette-green-100`         | `#dcf7e3`                                                        | `#0f2a19`                                                      | `success-soft`                                 |
| `--palette-green-700`         | `#1a7f37`                                                        | `#4aca6a`                                                      | `success`                                      |
| `--palette-red-100`           | `#ffe9e6`                                                        | `#2a1a20`                                                      | `danger-soft`                                  |
| `--palette-red-700`           | `#c9262f`                                                        | `#ff7b72`                                                      | `danger`                                       |
| `--palette-amber-100`         | `#fff1cf`                                                        | `#2b2312`                                                      | `warning-soft`                                 |
| `--palette-amber-700`         | `#9a6700`                                                        | `#e0a93a`                                                      | `warning`                                      |
| `--palette-ink-neutral`       | `15 21 34`                                                       | `0 0 0`                                                        | Shadow ink off a wash                          |
| `--palette-ink-wash`          | `14 42 78`                                                       | `0 0 0`                                                        | Shadow ink on a wash (deep wash blue in light) |
| `--palette-ink-lit`           | `255 255 255`                                                    | none                                                           | Lit edges and the dark hairline                |
| `--palette-ink-sky`           | `143 180 255`                                                    | none                                                           | The dark header hairline                       |

The scrim values are `rgb(15 21 34 / 0.22)` and `rgb(3 6 12 / 0.55)`. Non-colour primitives that flip with the theme sit beside them: `--shadow-*-weight`, `--cloud-strength`, `--leading-air`, `--tracking-body`, `--weight-*`, `--toggle-track`, and the header edge (see [Themes](#themes)).

### Semantic tokens

`:root` declares the semantic `--color-*` tokens below (and the dark block re-points primitives). There is no Tailwind palette or utility layer, so a component can only use these semantic tokens, through StyleX values or the global classes in `globals.css`.

| Token                       | Value             | Purpose                                                                                                                                |
| --------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `--color-bg`                | backdrop          | Backdrop behind the page sheet                                                                                                         |
| `--color-surface`           | surface           | Page sheet, cards, mock windows, secondary buttons, selected tab                                                                       |
| `--color-surface-raised`    | surface-raised    | Wells inside cards, mock chrome, tabs shell, neutral pills, code block shells                                                          |
| `--color-surface-hover`     | gray-100          | Hover fill for ghost and secondary buttons                                                                                             |
| `--color-line`              | gray-200          | Hairline rules between rows, mock chrome borders, rail strokes, window dots, the dark theme thumb                                      |
| `--color-overlay`           | overlay           | The floating mobile menu card                                                                                                          |
| `--color-overlay-hover`     | overlay-hover     | The hovered or focused menu row                                                                                                        |
| `--color-overlay-well`      | overlay-well      | The well behind the GitHub link in the menu                                                                                            |
| `--color-scrim`             | scrim             | The blurred veil under the open mobile menu                                                                                            |
| `--color-toolbar-edge`      | toolbar-edge      | Opaque Safari toolbar sample while the mobile menu is open, on a surface page                                                          |
| `--color-toolbar-edge-wash` | toolbar-edge-wash | The same sample on the landing sky                                                                                                     |
| `--color-text`              | gray-950          | Headings, primary copy                                                                                                                 |
| `--color-text-secondary`    | gray-700          | Body copy, nav, mock meta                                                                                                              |
| `--color-text-tertiary`     | gray-500          | Small labels, step numbers, provider marks, the “No” mark                                                                              |
| `--color-accent-solid`      | blue-600          | Primary button fill and text selection, eyebrow dash, list bullets, info dot, active tab underline in the PR mock                      |
| `--color-accent-hover`      | blue-hover        | Primary button hover                                                                                                                   |
| `--color-accent-press`      | blue-press        | Primary button pressed                                                                                                                 |
| `--color-accent-text`       | accent-ink        | Accent text and icons: eyebrows, step pills, chips, icon tiles, mock links, the “Yes” mark, the word pills                             |
| `--color-accent-soft`       | accent-tint       | Icon tile fill, command chips, the hero pill link badge                                                                                |
| `--color-accent-bright`     | sky-deep          | Deep end of the sky fold, the tint in the pricing band peak                                                                            |
| `--color-on-accent`         | white             | Text and icons on `accent-solid`; the legal bar and social marks                                                                       |
| `--color-wash-strong`       | wash-200          | Wash gradient end; top of the hero sky; base of the pricing band peak                                                                  |
| `--color-wash-mid`          | wash-100          | Wash and sky tint gradient end-points; where the closing banner hands the sky fold to the footer; bottom of the comparison column wash |
| `--color-wash-soft`         | wash-50           | Wash gradient start; sky tint middle; top of the comparison column wash                                                                |
| `--color-haze`              | haze              | Cloud puffs on a sky: white in light, a faint blue haze in dark (strength set by `--cloud-strength`)                                   |
| `--color-cloud-lit`         | white             | Cloud art that stays light in both themes: the footer wordmark and the pricing figure                                                  |
| `--color-cloud-pale`        | blue-50           | Same art, pale step                                                                                                                    |
| `--color-cloud-soft`        | blue-100          | Same art, soft step                                                                                                                    |
| `--color-cloud-deep`        | blue-200          | Same art, deep step                                                                                                                    |
| `--color-success`           | green-700         | Passing checks, “Open” and “Fixed” pills, the copied check mark and ring                                                               |
| `--color-success-soft`      | green-100         | Fill behind `success` pills                                                                                                            |
| `--color-danger`            | red-700           | Failing checks                                                                                                                         |
| `--color-danger-soft`       | red-100           | Fill behind `danger` pills                                                                                                             |
| `--color-warning`           | amber-700         | “Dismissed” pill                                                                                                                       |
| `--color-warning-soft`      | amber-100         | Fill behind `warning` pills                                                                                                            |
| `--color-focus`             | accent-ink        | `:focus-visible` outline                                                                                                               |

Rules that go with the table:

- Status colours only appear inside the GitHub mock-ups and the copy confirmation, and each is paired with an icon or label (`XCircle` with `--color-danger`, `CheckCircle` with `--color-success`, a pill with its word).
- `::selection` uses `background: var(--color-accent-solid)` and `color: var(--color-on-accent)`, the same pair as `.btn-primary`.
- `color-mix(in oklab, var(--color-surface) 85%, transparent)` with `backdrop-filter: blur(12px)` is the translucent header once it sticks or the mobile menu is open; at the top of the page it is transparent over the hero sky. The two other translucent layers are the menu scrim (`--color-scrim` with `backdrop-filter: blur(2px)`) and the theme toggle track (`--toggle-track` of `surface`).
- The social card in `site/scripts/generate-og-image.mjs` is light-only art and draws the hero heading over the sky and a simplified review comment window as SVG with these values copied by hand, and sets Allo Variable from `site/assets/fonts/` because librsvg cannot read the page's woff2 and matches the variable font's name-table family. Text stays at 20px or larger so the card reads at feed size, and nothing important sits in the bottom-left corner, where X overlays the link domain. Regenerate it with `npm run site:generate-og` when a token or the hero copy changes.

## Themes

Light is the default set of values; dark re-points a subset of them. There is one mechanism and it is the same for every component.

- **The switch.** `data-theme="light" | "dark"` on `<html>`. In `globals.css` the `:root` block holds the light primitives and a nested `&[data-theme="dark"]` block re-points the ones that flip (the table under [Primitives](#primitives)), sets `color-scheme: dark`, and flips the weights of shadows, clouds, type, and the header edge. Semantic tokens and components never change.
- **Before first paint.** `renderThemeScript()` in `site/lib/theme.ts` is inlined in the head by `site/lib/htmlDocument.ts`. It reads `localStorage.theme` (`"light"` or `"dark"`), falls back to `prefers-color-scheme`, sets `data-theme`, and updates `theme-color` (`#ffffff` or `#0b111c`, from `THEME_CHROME`). The theme attribute sits on `<html>` outside the React root, so hydration never owns it. Nothing flashes.
- **The toggle.** `site/components/theme-toggle.tsx`: a two-slot pill (`.theme-toggle`) with a raised thumb (`.theme-thumb`) that slides 30px under the active slot. Sun and Moon are Hugeicons at 1rem (`styles.icon`), stroke 1.5. The group is named “Theme” and the buttons “Light theme” and “Dark theme” with `aria-pressed`. A click keeps the choice in memory and tries to store it, so the system preference only decides until the reader picks, even when storage is blocked. With no choice in memory or storage the page follows the system as it changes. It sits before the GitHub link on desktop and before “Deploy” on a phone. Below a `23.5rem` header it leaves the bar and shows in the mobile menu.
- **Motion.** The thumb travels in 200ms on `cubic-bezier(0.2, 0.8, 0.2, 1)`. The sun turns 90° as it goes inactive; the moon settles from −30° on `cubic-bezier(0.34, 1.16, 0.64, 1)`. The page crossfades in 200ms through a view transition, and is instant where the API is missing or motion is reduced.
- **What stays light in dark.** The footer wordmark and the pricing `$0` keep their light cloud fill (`cloud-*` tokens), the primary button keeps its blue, and `on-accent` stays white. Cloud puffs on skies turn into a faint haze (`--color-haze` at `--cloud-strength`).
- **Dark type.** Lighter weights, a touch more tracking and leading; see [Type scale](#type-scale).
- **Dark depth.** Shadows invert: a white hairline edge and heavy drops; see [Depth](#depth).

## Radii

| Token          | Value | Purpose                                                                                                    |
| -------------- | ----- | ---------------------------------------------------------------------------------------------------------- |
| `--radius-xs`  | 6px   | Chips, inline code, small logos, compact copy buttons, `GhPre`                                             |
| `--radius-sm`  | 8px   | Buttons, icon tiles, check-run boxes, the inline `GhComment` frame, the PR Agent comparison row on a phone |
| `--radius-md`  | 12px  | `.window`, `CodeBlock`, wells, the CTA command box, the verification wash                                  |
| `--radius-lg`  | 16px  | Cards, the comparison table, the FAQ card, quickstart steps                                                |
| `--radius-xl`  | 20px  | Pricing shells                                                                                             |
| `--radius-2xl` | 24px  | Tabs shell                                                                                                 |

Radii compose concentrically: an element nested with 4px of padding steps down one size (`xl` 20 to `lg` 16 to `md` 12 to `sm` 8), and one nested with 2px of padding steps `sm` 8 to `xs` 6. When the padding is larger than the outer radius the maths gives zero; step down at least one size instead. A `--radius-lg` card with 1.5rem padding holds `--radius-md` wells, `--radius-sm` tiles, and `--radius-xs` chips. An inner element is never rounder than its container.

Worked example, the tabs shell in `globals.css`:

```css
.tabs-shell {
  --tabs-radius: var(--radius-2xl); /* 24px */
  --tabs-pad: 8px;
  --tabs-panel-pad: 6px;
  padding: var(--tabs-pad);
  border-radius: var(--tabs-radius);
}
.tabs-tab,
.tabs-panel {
  border-radius: calc(var(--tabs-radius) - var(--tabs-pad)); /* 16px */
}
.tabs-media {
  border-radius: calc(var(--tabs-radius) - var(--tabs-pad) - var(--tabs-panel-pad)); /* 10px */
}
```

Worked example, the CTA command box in `site/components/cta-banner.tsx`: the box is `.card` with `styles.card` (`--radius-lg` 16px, `--spacing-inset-xs` 8px padding), so the primary `CopyButton` inside it is `styles.primary` (`--radius-sm` 8px). The same maths puts `--radius-xs` chips inside hair-padded code captions and `--radius-sm` tiles inside `--spacing-inset-md` cards.

## Depth

Depth comes from layered shadows. Each layer doubles its offset and blur at about 3% alpha, so the edge stays crisp while the falloff is long and soft, the way light from above behaves. The first layer of every token is a 1px hairline that stands in for a border.

Every layer is `rgb(var(--shadow-ink) / α)` (the 1px edge uses `--shadow-edge` when set), and a shadow takes the hue of the surface it falls on. `--shadow-ink` is `--palette-ink-neutral` by default. `.wash *` and `.sky-tint *` switch descendants of a wash or a sky-tinted mark to `--palette-ink-wash`, because a grey shadow on blue reads as dirt; the wash's own shadow falls on the page and stays neutral. `.wash :is(.window, .bg-surface) *` switches back to neutral inside any white surface sitting on the wash, so buttons, tabs, and chips inside a window keep grey shadows.

In dark the same tokens flip their weights instead of getting new values: `--shadow-ink` channels become black, the hairline becomes white (`--shadow-edge`) at `--shadow-edge-weight` 1.4, drops scale by `--shadow-drop-weight` 7.3, the blue glow under a window by `--shadow-glow-weight` 2.3, the header drops go to 0, and the menu card scales by `--shadow-menu-weight` 4.3. Light keeps every weight at 1.

Apply shadows through `shadows.*` from `site/styles/shadows.stylex.ts`, or the matching inlined global class recipe in `globals.css`. Never write `box-shadow: var(--shadow-*)` inside a component or global recipe: a custom property resolves `--shadow-ink` where it is declared, on `:root`, so the wash ink would never reach it. The primary button and menu recipes inline their layers in `globals.css` so `--shadow-ink` resolves on the element.

| Token                    | Value                                                                          | Purpose                                                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--shadow-ring`          | `0 0 0 1px` at 7%                                                              | Chips, wells, the bot badge, the URL pill, check-run boxes, neutral pills, code block shells. A border without a border                                                                                                             |
| `--shadow-soft`          | 1px hairline at 5%, then `1, 2, 4, 8` at 3%                                    | Secondary buttons, the hero pill link, eyebrows, step pills, feature step tiles, the `CodeBlock` code box, inline `GhComment`, `.tabs-panel` and the selected tab, pricing panels and price pills, the word pills and their avatars |
| `--shadow-card`          | `--shadow-soft` plus `16, 32` at 3%                                            | Cards, `.tabs-shell`, the comparison table, the FAQ card, quickstart steps, the CTA command box, pricing shells and tiles, `.skip-link`, `.page-frame`                                                                              |
| `--shadow-float`         | `--shadow-card` with `16, 32` at 4%, plus `0 64px 64px rgb(30 105 233 / 0.06)` | `.window` mock shells. The last layer is a faint blue glow so a window lifts off its wash                                                                                                                                           |
| `--shadow-neutral`       | `var(--palette-ink-neutral)`                                                   | Pressed inset shade in the inlined primary button recipe                                                                                                                                                                            |
| `--shadow-lit`           | `var(--palette-ink-lit)`                                                       | Lit top edge in the inlined primary button and menu recipes                                                                                                                                                                         |
| `--shadow-header`        | `0 1px 0` header edge, then `2, 4, 8, 16` at 2%                                | The header once it sticks (`data-stuck="true"`)                                                                                                                                                                                     |
| `--shadow-header-edge`   | `0 1px 0` header edge                                                          | The header at rest. Light: fully transparent. Dark: a sky-blue hairline at 10%                                                                                                                                                      |
| `--shadow-thumb`         | 1px hairline, then `1` and `2` drops                                           | The raised thumb of the theme toggle                                                                                                                                                                                                |
| `--shadow-well`          | `inset 0 0 0 1px` at 6%                                                        | The GitHub well in the mobile menu                                                                                                                                                                                                  |
| `--shadow-track`         | `inset 0 0 0 1px` at 6.8%                                                      | The theme toggle track                                                                                                                                                                                                              |
| `--shadow-brand`         | `30 105 233`                                                                   | Blue glow channel used by `--shadow-float` and button hover                                                                                                                                                                         |
| `--shadow-header-weight` | `1`                                                                            | Header drop strength; 0 in dark                                                                                                                                                                                                     |
| `--shadow-menu-near`     | `1`                                                                            | Near menu drop multiplier; 0 in dark                                                                                                                                                                                                |
| `--shadow-menu-lit`      | `0`                                                                            | Menu top highlight; 0.05 in dark                                                                                                                                                                                                    |
| `--header-edge`          | `var(--shadow-ink)`                                                            | Header hairline ink; switches to the dark lit ink                                                                                                                                                                                   |
| `--header-edge-alpha`    | `0.05`                                                                         | Header hairline opacity while stuck or open                                                                                                                                                                                         |
| `--header-edge-rest`     | `0`                                                                            | Header hairline opacity at rest; 0.1 in dark                                                                                                                                                                                        |

StyleX consumes these recipes through `site/styles/shadows.stylex.ts` (`shadows.ring`, `shadows.soft`, `shadows.card`, `shadows.float`, `shadows.button`, `shadows.buttonLift`, `shadows.buttonPress`, `shadows.header`, `shadows.headerEdge`, `shadows.menu`, `shadows.thumb`, `shadows.well`, `shadows.track`). Use semantic `--color-line` only for rules between rows and mock chrome; never to outline a card or a button.

## Motion

| Token                | Value                                       | Purpose                                                |
| -------------------- | ------------------------------------------- | ------------------------------------------------------ |
| `--ease-out-quart`   | `cubic-bezier(0.23, 1, 0.32, 1)`            | Every non-trivial transition and both keyframes        |
| `--animate-rise`     | `rise 560ms var(--ease-out-quart) both`     | Hero entrance: `opacity 0`, `translate 0 8px` to rest  |
| `--animate-panel-in` | `panel-in 200ms var(--ease-out-quart) both` | Tab panel copy: `opacity 0`, `translate 0 4px` to rest |

Recipes, all in `globals.css`:

- **Buttons.** `.btn` transitions `background-color, color, box-shadow, translate, scale` for `150ms, 150ms, 160ms, 160ms, 220ms`, with the scale on `cubic-bezier(0.2, 0.8, 0.2, 1)` so release overshoots slightly. `.btn:active` presses to `scale: 0.97` in 80ms. Inside `@media (hover: hover)` the primary button gains `accent-hover`, `translate: 0 -1px`, and the inlined lift recipe, and its trailing chevron moves `2px` right in 160ms. Pressed, it takes `accent-press` and the inlined pressed recipe. The hero link and the pill link also press.
- **Sheen.** `.btn-sheen` (the hero “Deploy yourself” only) carries a `::after` band that sweeps once, 520ms `var(--ease-out-quart)`, 1s after load (`sheen`). It does not replay on hover. Gated by `prefers-reduced-motion: no-preference`.
- **Copy confirmation.** `CopyButton` sets `data-copied="true"` for 1600ms. The `Check` settles in (`check-pop`, 0.92 to 1.04 to 1) as the icon swaps, and a green ring scales and fades once around the button (`copy-ring`, 180ms, `opacity` and `scale` only). The visible “Copied” label stays, so the width never moves.
- **Mobile menu.** See the header section: open 180ms, close 120ms, scale `0.94` from the top right, on `var(--ease-out-quart)`.
- **Theme toggle.** See [Themes](#themes).
- **Icon swap.** `.swap` is an `inline-grid` with every child on `grid-area: 1 / 1`; children transition `opacity, scale`. A hidden child takes 160ms to `opacity: 0; scale: 0.92`; the shown child takes 200ms back to rest. Used by the menu button (`Menu` and `X`) and `CopyButton` (`Copy` and `Check`). The `data-shown` state sits on wrapper spans around the icons, because the Hugeicons component does not forward data attributes to its SVG; put it on the icon and both icons render at once.
- **Disclosures.** `.disclosure-icon` transitions `rotate 200ms`; `.disclosure[open] .disclosure-icon { rotate: 45deg }` turns the plus into a cross. Under `prefers-reduced-motion: no-preference`, `.disclosure::details-content` transitions `block-size 240ms` and `content-visibility 240ms allow-discrete`, which relies on `interpolate-size: allow-keywords` on `html`.
- **Sticky header.** A `.site-header-fill` layer inside the header fades `opacity` in 180ms on `var(--ease-out-quart)` when `data-stuck="true"` or `data-open="true"`. That layer sits above the page sheet and below the bar content and carries the translucent surface fill, `backdrop-filter: blur(12px)`, and the `shadows.header` StyleX constant. The header drops `shadow-header-edge` in those states so the hairline is not doubled. Under reduced motion the fade duration is 0.
- **Hovers.** Links transition `color` over 150ms; the `.btn` variants change background inside `@media (hover: hover)`.
- **Skip link.** `transition: transform 150ms var(--ease-out-quart)` from `translateY(-200%)` to `0` on `:focus-visible`.
- **Reduced motion.** `html { scroll-behavior: auto }`; `.btn` keeps only its colour and shadow transitions; the lift, press, chevron slide, sheen, copy ring, menu scale, thumb travel, and icon rotation are removed; and `.skip-link, .disclosure-icon, .menu-panel, .menu-scrim, .theme-thumb, .swap > *, .site-header-fill { transition-duration: 0ms }`. StyleX motion transitions on the hero pill press and `GhDetails` chevron set `transition-property: none` under `prefers-reduced-motion: reduce`. Keyframe entrances use StyleX animation longhands only inside `prefers-reduced-motion: no-preference`, so they never run for readers who asked for less motion.

## Spacing

Every margin, padding, gap, and scroll inset on the site sits on a single global **4-pt scale** (multiples of `4px` / `0.25rem`). Raw scale primitives (`--space-0` through `--space-32`) live in `:root` and are never read directly by components; semantic `--spacing-*` aliases named for the **Gestalt relationship** between elements are what StyleX and the global classes read.

### Primitives

| Primitive    | Value     | Pixels |
| ------------ | --------- | ------ |
| `--space-0`  | `0px`     | 0px    |
| `--space-1`  | `0.25rem` | 4px    |
| `--space-2`  | `0.5rem`  | 8px    |
| `--space-3`  | `0.75rem` | 12px   |
| `--space-4`  | `1rem`    | 16px   |
| `--space-5`  | `1.25rem` | 20px   |
| `--space-6`  | `1.5rem`  | 24px   |
| `--space-8`  | `2rem`    | 32px   |
| `--space-10` | `2.5rem`  | 40px   |
| `--space-12` | `3rem`    | 48px   |
| `--space-16` | `4rem`    | 64px   |
| `--space-20` | `5rem`    | 80px   |
| `--space-24` | `6rem`    | 96px   |
| `--space-28` | `7rem`    | 112px  |
| `--space-32` | `8rem`    | 128px  |

### Semantic tokens

| Token                   | Value                     | Purpose                                                                                                                    |
| ----------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `--spacing-hair`        | `var(--space-1)` (4px)    | Micro proximity: tightly bound label/value pairs, compact chips, badge padding, menu item gap, toggle chrome               |
| `--spacing-inline`      | `var(--space-2)` (8px)    | Inline proximity: icon-to-label pairs, button inner gap, heading-to-tight-subtext, compact row vertical padding            |
| `--spacing-related`     | `var(--space-3)` (12px)   | Related siblings: heading-to-description, button-to-button gap, compact row spacing, icon-side button padding              |
| `--spacing-group`       | `var(--space-4)` (16px)   | Within a group: eyebrow-to-heading, paragraph-to-cue, default button inline padding, inner list spacing                    |
| `--spacing-cluster`     | `var(--space-6)` (24px)   | Between sibling groups: copy-to-list, card-to-card bento and stack gaps, mobile footer column gap                          |
| `--spacing-block`       | `var(--space-8)` (32px)   | Between major blocks: description-to-CTA, hero copy-to-actions, mobile section heading-to-body                             |
| `--spacing-region`      | `var(--space-12)` (48px)  | Section heading-to-body on `sm+`, wide column splits, desktop footer columns                                               |
| `--spacing-inset-xs`    | `var(--space-2)` (8px)    | Tight frame inset: outer shell around a nested panel (`.tabs-shell`, `CodeBlock` figure, pricing shell, mobile menu panel) |
| `--spacing-inset-sm`    | `var(--space-4)` (16px)   | Compact container inset: mock windows, code `<pre>`, mobile wash panels                                                    |
| `--spacing-inset-md`    | `var(--space-6)` (24px)   | Standard card inset: `.card` padding, FAQ card, comparison table header/cell inline padding, medium wash                   |
| `--spacing-inset-lg`    | `var(--space-8)` (32px)   | Spacious container inset: quickstart step cards on `sm+`, tab copy column on `sm`, desktop wash panels                     |
| `--spacing-inset-xl`    | `var(--space-10)` (40px)  | Feature panel inset: desktop tab copy column from 64rem, hero top offset on mobile, step-to-step timeline rhythm           |
| `--spacing-page-sm`     | `var(--space-5)` (20px)   | Mobile page horizontal gutter (`.container-x`) and section anchor `scroll-margin-top`                                      |
| `--spacing-page-md`     | `var(--space-8)` (32px)   | Tablet page horizontal gutter (`.container-x` from `40rem`)                                                                |
| `--spacing-page-lg`     | `var(--space-12)` (48px)  | Desktop page horizontal gutter (`.container-x` from `64rem`)                                                               |
| `--spacing-section-sm`  | `var(--space-16)` (64px)  | Mobile section vertical rhythm, sticky header clearance, and hero stage separation on `sm+`                                |
| `--spacing-section-md`  | `var(--space-20)` (80px)  | Tablet section vertical rhythm (`sm`), root `scroll-padding-top`, and wide desktop feature split                           |
| `--spacing-section-lg`  | `var(--space-24)` (96px)  | Desktop section vertical rhythm (`lg`) and mobile footer legal bar separation                                              |
| `--spacing-section-xl`  | `var(--space-28)` (112px) | Sticky column top offset under the header, CTA lead top on `sm+`, and desktop footer legal bar separation                  |
| `--spacing-section-2xl` | `var(--space-32)` (128px) | Featured sky band vertical breathing room on desktop (`Pricing`)                                                           |

### Gestalt principles

- **Proximity.** Related elements sit closer than unrelated ones: label-to-value (`hair` 4px) < icon-to-label (`inline` 8px) < heading-to-description (`related` 12px) < eyebrow-to-heading (`group` 16px) < copy-to-list (`cluster` 24px) < description-to-CTA (`block` 32px) < section heading-to-content (`region` 48px) < section-to-section (`section-sm/md/lg` 64/80/96px).
- **Common region and nesting.** Spacing inside a container never exceeds the container's own padding or the separation between sibling containers. Each level of nesting steps down the scale monotonically (for example, in the capabilities bento: section `96px` → heading-to-grid `48px` → card-to-card `24px` → card inset `24px` → header-to-copy `16px` → paragraph-to-paragraph `12px` → title-to-trigger `8px` → chip inner padding `4px`).
- **Heading hierarchy.** Heading-to-its-content (`related` 12px or `inline` 8px) is always tighter than content-to-the-next-heading (`cluster` 24px to `inset-xl` 40px).
- **No off-grid or non-token spacing.** `npm run check:site-design` rejects raw numeric, fractional, `px`, or arbitrary spacing utilities in TSX and raw `px`/`rem` spacing literals in `globals.css`.

## Layout

- **Container.** `.container-x`: `max-width: 72rem`, `padding-inline` `--spacing-page-sm` (20px), then `--spacing-page-md` (32px) from `40rem`, then `--spacing-page-lg` (48px) from `64rem`.
- **Breakpoints.** Media-query steps: `sm` 40rem, `md` 48rem, `lg` 64rem. `.page-frame` uses `min-width: 84rem`. `.site-header` is an inline-size container with queries at `23.5rem` and `49.9375rem`.
- **Section rhythm.** `Section` renders a `styles.section` band (`padding-block`: `var(--spacing-section-sm)` below 40rem, `var(--spacing-section-md)` from 40rem, `var(--spacing-section-lg)` from 64rem) around a `container-x` inner container with `shared.scrollMtPageSm` that carries the anchor `id`. Content under a `SectionHeading` starts at the content style's `margin-top` (`var(--spacing-block)`, and `var(--spacing-region)` from 40rem on grids and tab panels).
- **Anchors.** Every section the header or footer links to is a `Section` (pricing builds the same band by hand, see [Section, heading, eyebrow](#section-heading-eyebrow)), and the `id` sits on its inner container, not the padded band, so the band's `padding-block` (`--spacing-section-sm`/`md`/`lg`) never shifts where the content lands. The container's `shared.scrollMtPageSm` (20px) plus the root `scroll-padding-top` of 80px puts the first line 100px down at every breakpoint, clearing the 64px header with room to spare. `aria-labelledby` stays on the `<section>`. The providers strip applies `shared.scrollMtPageSm` to its unpadded `<section>` by hand because it is not a `Section`; its top rule lands at the same 100px.
- **Sticky header.** `styles.headerWrap` is sticky at the top (`top: 0`, `zIndex: 40`), 64px tall, transparent at the top of the page so the hero sky runs behind it. A 1px `styles.sentinel` above it feeds an `IntersectionObserver`; when the sentinel leaves the viewport the header gets `data-stuck="true"`. `data-open="true"` (the mobile menu) uses the same fill, so the menu never sits on bare sky or page content. The fill, blur, and `shadow-header` live on a `.site-header-fill` layer inside the header, above the page sheet and below the bar content, and fade in (see [Motion](#motion)). `styles.headerRest` applies `shadow-header-edge` only while the bar is at rest.
- **Sticky side columns.** Features and FAQ pin their heading column from 64rem through `styles.aside` (`position: sticky`, `top: var(--spacing-section-xl)`, `align-self: flex-start`).
- **Grid ratios.** Features `5fr` / `7fr`; footer `4fr` / `2fr` / `2fr` / `3fr`; FAQ `4fr` / `8fr`; tab panel `9fr` / `11fr`; quickstart step `2fr` / `3fr`. Always `minmax(0, …)` so long code or paths cannot widen a column.
- **Page order** (`site/app/routes/index.tsx`): Header, Hero, Providers, Features (`#features`), UseCases (`#examples`), Capabilities (`#capabilities`), Pricing (`#pricing`), Alternatives (`#alternatives`), Faq (`#faq`), Quickstart (`#usage`), CtaBanner, Footer.

## Components

### Buttons

`.btn` is the shared chassis; variants add colour through the global classes in `globals.css` (`display: inline-flex`, `height: 2.5rem`, `padding-inline: 1rem`, `--radius-sm`, 0.875rem, weight 500, `line-height: 1`). `Button` and `ButtonLink` in `site/components/button.tsx` compose `.btn`, `.btn-${variant}`, and `.btn-trailing` or `.btn-leading`, wrap the label in a `<span>`, and add `target="_blank" rel="noopener noreferrer"` when `external` is set. Style values enter through the global classes and `shadows.*`; callers size and colour icons with StyleX.

| Class            | Fill and ink                                      | Depth                 | Hover (`@media (hover: hover)`)                                                   |
| ---------------- | ------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------- |
| `.btn-primary`   | `accent-solid` on `on-accent`                     | inlined button recipe | `accent-hover`, lift, inlined lift recipe, chevron `+2px`; pressed `accent-press` |
| `.btn-secondary` | `surface` on `text`                               | `--shadow-soft`       | `surface-hover`                                                                   |
| `.btn-ghost`     | transparent on `text-secondary`                   | none                  | `surface-hover`, ink becomes `text`                                               |
| `.btn-trailing`  | `padding-inline: 1rem 0.75rem` for an icon after  |                       |                                                                                   |
| `.btn-leading`   | `padding-inline: 0.75rem 1rem` for an icon before |                       |                                                                                   |

Header buttons use `site/components/header.tsx` style objects: `styles.navLink` is 2.25rem tall with weight 400; `styles.githubLink` does the same and hides below 40rem; `styles.deploy` sets its height; `styles.menuButton` is a 2.25rem square with zero inline padding, switching to `styles.menuButtonOpen` while open. `.nav-link` supplies its inline padding from `globals.css`.

The hero pairs a primary `ButtonLink` with `btn-sheen` and a trailing `ChevronRight` (`styles.iconSm`) with a secondary `CopyButton` using `styles.marks` and `styles.mark` for the three provider marks.

### Section, heading, eyebrow

`site/components/section.tsx` owns the page band and heading block through StyleX:

- `Section` applies `styles.section` padding-block (`--spacing-section-sm`, `--spacing-section-md`, `--spacing-section-lg` at 40rem and 64rem), and wraps children in `container-x` plus `shared.scrollMtPageSm`.
- `Eyebrow` applies `tabular sky-tint` with `styles.eyebrow` (inline-flex, `-2deg` rotation, pill radius, hair/inline padding, label type, accent-text ink, `shadows.soft`) and `styles.eyebrowMark` (0.375rem by 0.875rem accent-solid pill).
- `SectionTitle` renders the eyebrow, an optional `figure` slot, and the `h2` with `styles.title` (fluid `clamp(1.875rem, 3.4vw, 2.625rem)`, display weight, 1.12 line-height, `-0.025em` tracking).
- `SectionHeading` adds `styles.heading` (column below 48rem; row with end alignment and space-between from 48rem), `styles.headingCopy` (max-width 42rem), optional `styles.description` (max-width 58ch, body/secondary ink, lead at 40rem), and `styles.action` (`flex-shrink: 0`).
- Sections with a side column (features, FAQ) and the centred pricing band place `SectionTitle` in that column themselves instead of using `SectionHeading`.
- Pricing (`site/components/pricing.tsx`) uses `.sky-band` with `styles.section`, `styles.center`, `styles.figure` on `figure-sky tabular`, `styles.description`, `styles.list` (three columns from 48rem), `styles.card` (surface, `--radius-xl`, inset-xs padding, `shadows.card`), `styles.art` (`.wash .wash-clouds`, 4/3 aspect, `--radius-md`, `shadows.soft`), `styles.artIcon` / `styles.artIconGlyph`, `.tabular` `styles.price`, and `styles.copy` with `styles.copyNormal` or `styles.copyFlipped` (`order: -9999`) for alternating cards. `.sky-band` remains the white-edged sky band with four blurred edge puffs, and `.figure-sky` keeps the cloud fill defined by the `.wordmark-sky` recipe.

### Cards, tiles, chips, wells

- **Card**: `.card` sets `border-radius: var(--radius-lg)`, `--color-surface`, and `shadows.card`; callers add column flex and padding with StyleX. It sits in `.wash :is(.window, .card, .bg-surface) *`, keeping inner shadows neutral on a wash.
- **Icon tile**: `site/components/capabilities.tsx` uses `styles.iconTile` (2.5rem square, `--radius-sm`, accent-soft fill, accent-text ink) with `styles.iconTileIcon` (1.25rem); `site/components/features.tsx` uses `styles.stepBadge` for its timeline markers and `styles.rail` for the spine.
- **Chip**: `.chip` owns the xs radius, raised-surface fill, hair/inline padding, xs type, `shadows.ring`, and balanced wrapping; callers set ink, weight, and family. `capabilities.tsx` adds `styles.chip` or `styles.chipCode` (mono, accent-text); use-cases chips use `styles.command`; quickstart step pills use `styles.stepBadge`.
- **Hero pill link**: `styles.starLink` (2rem tall, inline-flex, gap-inline, surface fill, pill radius, label type, `shadows.soft`, color and press-scale transitions), `styles.starBadge`, `styles.starIcon`, and `styles.arrowIcon`; it opens the repository in a new tab.
- **Wells and lists**: `site/components/quickstart.tsx` uses `styles.fields`/`styles.field`/`styles.fieldDivider` for the env table and `styles.commands`/`styles.command`/`styles.commandDivider` for the commands list; `styles.stack` spaces the code blocks.
- **Feature cue**: `site/components/features.tsx` uses `styles.cue` with the global chip recipe.

### CodeBlock and CopyButton

`site/components/code-block.tsx` uses `styles.figure` (`--radius-lg`, surface-raised, inset-xs padding, `shadows.ring`), `styles.caption`, `styles.labelWrap`, `styles.terminal`, and `styles.viewport` (on `ScrollArea`'s `pre`: `--radius-sm`, surface fill, inset-sm padding, label/body type, `shadows.soft`). Highlight spans use `styles.line`, `styles.lineWrap`, `styles.muted`, `styles.accent`, `styles.text`, and `styles.secondary`; bash comments wrap and other lines scroll horizontally, while dotenv keys, `=`, and values use the accent, muted, and secondary inks. The caption carries a ghost `CopyButton` with `target` set to `` `${label} snippet` ``.

`site/components/copy-button.tsx` keeps both labels stacked in `styles.labelGrid` using `styles.stackLabel` with global `.copy-label-idle` and `.copy-label-done` classes (toggled by `data-copied="true"` in `globals.css`) so the button width never changes, swaps `data-copy-icon="idle"` and `data-copy-icon="done"` faces inside `.swap` via `data-shown` and `shared.gridCenter`, and renders a sibling `role="status"` element in `shared.srOnly`. Its variants use `styles.primary` (height 2.25rem, sm radius, label type), `styles.ghost` (height 1.75rem, hair gap, xs radius, inline padding, 0.75rem type, compact line-height), or the secondary global button with `styles.secondaryPrefix` when a prefix is present. Document-delegated click handling in `site/lib/progressive-enhancements.ts` writes `data-copy-text` to `navigator.clipboard`, flips `data-copied` and status text, and resets after 1600ms; a denied clipboard write is swallowed. Global CSS supplies `copy-ring` and `check-pop` under `prefers-reduced-motion: no-preference` and the 160/200ms `.swap` transitions.

### GitHub output primitives

`site/components/github-output/primitives.tsx` renders bot output the way GitHub’s light theme does, so the examples look like the real thing.

| Primitive   | Recipe                                                                                                                                                                                                                |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GhComment` | `styles.comment` on an `<article>` in a `.window` frame or `styles.commentInline`; header `styles.header` with `styles.avatar`, `styles.headerText`, and `styles.botBadge`; the header paragraph uses `TruncatedText` |
| `GhTitle`   | `styles.title`: a markdown `##` heading as GitHub renders it                                                                                                                                                          |
| `GhNote`    | `styles.note` with `styles.noteLabel` and `styles.noteIcon`: a semantic accent rule, an `Info` icon, and the Note label                                                                                               |
| `GhCode`    | `styles.code`: raised well, compact pill padding, mono at meta size                                                                                                                                                   |
| `GhLabel`   | `styles.label`: semibold ink                                                                                                                                                                                          |
| `GhKvTable` | `styles.table`: full-width border-collapse, `styles.kvRow`, `styles.kvKey`, `styles.kvValue`, no header row                                                                                                           |
| `GhDetails` | `.disclosure` on a `<details>` with `styles.detailsSummary` and `styles.detailsChevron`, whose `ChevronRight` rotates 90° on open                                                                                     |
| `GhPill`    | `styles.pill` plus `styles.toneSuccess`, `styles.toneDanger`, `styles.toneWarning`, `styles.toneNeutral`, or `styles.toneAccent`                                                                                      |
| `GhPre`     | `ScrollArea` (`as="pre"`, `axis="x"`) with `styles.pre`: mono at meta size, leading-mock, raised well                                                                                                                 |

Pill tones use the matching semantic pairs: success, danger, warning, neutral, and accent. The four mocks (`review-summary.tsx`, `description-block.tsx`, `ask-reply.tsx`, `verification-report.tsx`) mirror the real renderers named in their doc comments; keep their structure in step with the output the bot actually posts.

### Window and wash

`.window` is the mock-up shell: surface fill, `--radius-md`, `--shadow-float`, `will-change: transform`. `site/components/pr-window.tsx` adds `styles.root`, `styles.chrome`, `styles.dots`/`styles.dot`, a `TruncatedText` URL pill (`styles.url`), `styles.head`, `styles.title` and `styles.number`, `styles.meta`, tabs (`styles.tabs`, `styles.tab`, `styles.tabActive`, `styles.count`), `styles.body`, and the checks block (`styles.checks`, `checksHeader`, `checksTitle`, `checksStats`, `checkRow`, `checkDivider`, icon/name/text/details styles). The tab strip keeps `scrollbar-none scroll-hint` so overflow fades at each end through a scroll-driven mask; fitting rows stay crisp. `.window` is `aria-hidden`; the real examples live in the use-cases tabs.

`.wash` is the blue panel behind mock-ups:

```css
.wash {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  background: linear-gradient(
    to bottom in oklab,
    var(--color-wash-soft) 0%,
    var(--color-wash-mid) 52%,
    var(--color-wash-strong) 100%
  );
}
```

`.wash-clouds::after` paints six white radial puffs over `inset: -20%` blurred by 12px at `z-index: -1`, staying under every child. The tab media well, pricing panels, and verification verdict window apply `wash wash-clouds`; the CTA word pill applies a bare `wash`.

### Use-cases tabs

`site/components/use-cases.tsx` owns the tabbed examples with native `<input type="radio" name="use-cases-tab">` controls (`.tabs-radio` with `shared.srOnly`), `<label>` buttons (`.tabs-tab` inside `.tabs-strip`), and sibling `.tabs-panel` views styled via CSS `:checked` and `:focus-visible` selectors in `site/app/globals.css`, so switching works with zero JavaScript. StyleX supplies `styles.shell` on `.tabs-shell`, `styles.tablist` (2 columns, 4 from 40rem), `styles.tab`, `styles.panel` (39rem and two unequal columns from 64rem), `styles.copy`, command/title/description/bullet/action styles, and `styles.media`/`mediaFrame`/`viewport` for the `.wash .wash-clouds .tabs-media` preview. `site/lib/progressive-enhancements.ts` sets `data-panel-motion="pointer"` on `.tabs-shell` on pointer clicks and clears it on keyboard navigation so `site/app/globals.css` runs `--animate-panel-in` only on pointer tab switches under `prefers-reduced-motion: no-preference`, staying still on page load and keyboard arrowing.

### Commands bento

`site/components/capabilities.tsx` lays out five capabilities (docs-only stays in markdown) with `styles.grid`/`styles.gridColumns` (two columns from 40rem, three from 64rem), `styles.card`, `styles.cardHeader`, `styles.cardCopy`, `styles.iconTile`, `styles.chip`/`styles.chipCode`, `styles.title`, `styles.trigger`, and `styles.detail`. The review loop card uses `styles.reviewCard`/`styles.reviewGrid`, `styles.rail` plus `styles.railSvg`, `styles.railTop`/`styles.railInsetY`, `styles.commandRow`, `styles.middleRailRow`, `styles.middleNote`, `styles.infoBadge`, `styles.infoIcon`, and `styles.connector`. The dismiss card spans two columns through `styles.dismissCard`, uses `styles.dismissGrid`/`styles.dismissColumn`, and wraps a small verdict window in `styles.verdicts` with `styles.verdictWindow`, `styles.verdictHeader`, `styles.verdictList`, `styles.verdictRow`, `styles.verdictRowDivider`, and `styles.verdictFinding`.

### Comparison matrix

`site/components/alternatives.tsx` renders criteria against tool rows twice using `styles.tableWrap`, `styles.table`, `styles.headRow`, `styles.criteriaHead`, `styles.toolHead`/`styles.toolHeadInner`, `styles.toolLogo`, `styles.toolName`, `styles.body`/`styles.bodyRow`, `styles.criterion`, `styles.cell`, and a top-to-bottom wash `styles.highlight` positioned from `criteriaPercent` (26%) and `toolPercent`. Below 48rem, `styles.cards` shows one card per criterion with `styles.cardTitle`, `styles.cardList`, `styles.cardRow`/`styles.cardRowSelf`, `styles.cardRowDivider`, `styles.cardName`/`styles.cardNameSelf`, `styles.cardLogo`, and the same wash as `styles.highlight` on the PR Agent row. Marks use `styles.yes`/`styles.markIcon`, `styles.partial`/`styles.partialIcon`, and `styles.no`/`styles.noIcon` with accessible hidden labels.

### FAQ

`site/components/faq.tsx` uses native `<details name="faq">` so only one answer opens, first open by default. `styles.layout` is a two-column grid from 64rem; `styles.aside` sticks the heading column, with `styles.description`, `styles.action`, and `styles.actionIcon`. The items sit in `.card` with `styles.card`, `styles.details` dividers, `styles.summary`, `styles.question`, `styles.plus`, `styles.plusIcon`, and `styles.answer`. `.disclosure-plus` supplies the tertiary ink and open/hover overrides, while `.disclosure-icon` rotates 45° in 200ms when open. The open answer animates `block-size` and `content-visibility` over 240ms under `prefers-reduced-motion: no-preference` via `.disclosure::details-content`.

### Header and mobile menu

`site/components/header.tsx` uses `styles.sentinel`, `styles.headerWrap` (sticky, `top: 0`, `zIndex: 40`), `styles.headerRest`, `styles.bar` (64px bar), `styles.brand`/`brandLogo`/`brandText`, `styles.nav`/`navLink`, `styles.right`, `styles.githubLink`, `styles.deploy`, `styles.menuButton`/`menuButtonOpen`, `styles.swap`/`swapFace`, and icon styles. `.site-header` is the inline-size container; `.site-header-fill` supplies the blurred surface layer. Header nav links use `.nav-link` padding from `globals.css` (`0.75rem`, `0.5rem` below 49.9375rem). The menu button swaps `Menu` and `X` inside `.swap`; while open it takes `styles.menuButtonOpen` (surface fill, text ink, `shadows.soft`).

The mobile menu uses the global `.menu-panel` (fixed header offset, inset-xs padding, `--radius-lg`, overlay fill, inlined menu shadow recipe, 120ms exit/180ms entrance with `@starting-style`), `.menu-scrim` (64px down, `--color-scrim`, 2px blur), `.menu-row` (48px, 150ms background), `.menu-well` (44px, overlay-well, `shadows.well`), and toolbar edge/fade layers. `styles.menuDivider`, `styles.menuIcon`, and `styles.menuWellIcon` fill the remaining slots; `styles.mdHidden` hides menu-only layers from 48rem. While open, main and footer are inert, focus is trapped, Escape closes and restores focus, and links close instantly (`data-instant="true"`) inside `flushSync`.

### Footer and wordmark

`site/components/footer.tsx` uses `styles.inner`, `styles.grid` (2 columns, 3 from 40rem, four unequal columns from 64rem), `styles.brand`/`brandLink`/`brandLogo`/`brandName`/`brandCopy`, `styles.columnWide`, `styles.columnTitle`, `styles.columnList`, `styles.link`, `styles.agentLink`, `styles.legalRow`, `styles.copyright`, `styles.divider`, `styles.social`, `styles.socialLink`, `styles.socialIcon`, `styles.legalList`, and `styles.legalLink`. Links transition color over 150ms; agent links use mono label type; social marks transition opacity over 150ms and take the white focus ring. The legal row is `text-on-accent` with a 40% hairline/diver; the source order matches visual order at every width. White legal text measures about 2:1 and is approved for that bar only.

The wordmark is the closing note: `.wordmark-clip` computes height from `--wordmark-size` (clamped `4.5rem` to `14rem` at `17.5vw`), cap top `0.135em`, cap height `0.73em`, overflow hidden, no pointer events. `.wordmark-sky` lifts `-0.125em`, shifts `-0.04em`, uses weight 500, line-height 1, `-0.05em` tracking, and clips white radial cloud puffs over a `to bottom in oklab` gradient to the glyphs. It is `aria-hidden`; the product name is already in the footer.

### Hero and CTA banner

`site/components/hero.tsx` uses `styles.inner`, three `styles.rise`/`rise60`/`rise120` entry groups, `styles.starLink` and its badge/icon styles, `styles.heading`, `styles.wordPill`/`pillAvatar`/`pillImage`/`pillWord`, `styles.support`, `styles.actions`, `styles.note`, `styles.stage`, `styles.marks`/`mark`, and `styles.iconSm`. The rise groups set `animation-name: rise`, `560ms`, `var(--ease-out-quart)`, and `both` under `prefers-reduced-motion: no-preference`, with 60ms and 120ms delays on the second and third groups. The stage is 23.75rem tall (27.5rem from 40rem, 31.25rem from 64rem) and clips the `PrWindow` under the section’s overflow; `.sky-rise` pulls up under the transparent header with `-4rem` margin and `4rem` padding, and its `::before`/`::after` clouds and fade match `globals.css`.

The CTA banner (`site/components/cta-banner.tsx`) uses `.sky-fold-lead` with `styles.section` padding, `styles.heading`, `styles.wordPill` on `word-pill wash`, `styles.avatar`/`avatarImage`/`pillWord`, `styles.support` (max-width 46ch), and a `.card` command box with `styles.card`, `styles.command` (fading right edge below 40rem, ellipsis at 40rem and above), and `styles.copy`. The sky fold is one gradient split across `.sky-fold-lead` and `.sky-fold`: the footer adds `.sky-fold-continued` when the banner is above it, and starts from surface on the 404. `.sky-fold::before` and `.sky-fold::after` add the blurred cloud puffs under every child.

### 404

`site/components/not-found.tsx` uses `styles.main`, `styles.layout` (12-column-style split from 64rem), `styles.title`, `styles.description`, `styles.actions`, icon styles, a `.card` list with `styles.list`, `styles.row`/`rowDivider`, `styles.resourceLink`, and `styles.resourceDescription`, wrapped by `Header` and `Footer`. The markdown twin is `renderNotFoundMarkdown` in `site/lib/pageMarkdown.ts`.

## Icons and marks

### Hugeicons

Every UI icon comes from `site/components/icons.tsx` or `site/components/icons-deferred.tsx`. Above-the-fold glyphs, and the footer marks, stay in the first file. Other glyphs used only below the fold stay in the second. Both wrap `@hugeicons/react` with glyphs from `@hugeicons/core-free-icons` (stroke-rounded set):

```tsx
<HugeiconsIcon
  icon={glyph}
  strokeWidth={1.5}
  color="currentColor"
  className={className}
  aria-hidden="true"
  focusable="false"
/>
```

The 1.5 stroke matches Allo at 400–500, so an icon beside a label reads as the same ink. Every icon is decorative and hidden from assistive tech; the text beside it carries the meaning. Exported names: `ChevronRight`, `ArrowUpRight`, `Plus`, `Minus`, `Check`, `Copy`, `Menu`, `X`, `Sun`, `Moon`, `GitHubMark`, `XMark` (the X logo; `X` is the close icon), `LinkedInMark`, `Terminal`, `Server`, `PullRequest`, `Scan`, `Comment`, `Gauge`, `Eye`, `Document`, `Question`, `Refresh`, `Wrench`, `Feather`, `Wallet`, `Shield`, `CheckCircle`, `XCircle`, `Info`. Add a new one by importing the glyph and calling `fromGlyph` from `site/components/icon.tsx`, in the above-the-fold module or the below-fold module. Never paste a hand-drawn UI icon. Usual sizes: 1.25rem in tiles, 1rem in buttons, 0.875rem in chips and small labels.

The only hand-drawn SVGs on the page are illustration, not icons: the dashed rails in the commands bento.

### Competitor marks

`site/components/brand-logos.tsx` holds CodeRabbit, Greptile, Cursor, and Macroscope, each taken from the company’s own brand kit (`coderabbit.ai/press-kit`, `greptile.com/design`, `cursor.com/brand`, `macroscope.com/brand-kit`) and reduced to bare geometry filled with `currentColor`, so a mark takes the text colour of the surface it sits on instead of shipping a palette. They are `aria-hidden` because the product name always sits next to them. `BrandLogo` switches on `AlternativeId` from `content.ts`; PR Agent keeps its full-colour raster `/logo.png` at `--radius-xs` with no outline. Adding a tool to `ALTERNATIVE_ROWS` forces a mark here and a column in every criterion.

### Provider marks

`site/components/provider-logos.tsx` holds the above-fold OpenAI, Claude, and Gemini marks and the shared `mark` factory, and `site/components/provider-logos-deferred.tsx` holds the below-fold DeepSeek, Grok, and Moonshot AI marks, all from thesvg.org (`https://thesvg.org/icons/<slug>/mono.svg`, or `light.svg`/`default.svg` when the catalogue has no mono variant; the Gemini sparkle is the mask shape of its colour file). The split keeps the three large below-fold paths out of the critical entry chunk. Each is reduced to `currentColor` geometry with `role="img"` and an `aria-label`, because here the mark is the content. Every mark component also carries that name as `label`, which the strip uses as its React key; every factory-made component is named `Mark`, so `Mark.name` would collide. Every viewBox is a square centred on the mark’s ink, measured with `getBBox` in a headless browser, so all six share one box and one optical centre; the heavy Grok slash gets a slightly larger box and the thin DeepSeek whale a slightly smaller one so they read the same size as the rest. The strip (`site/components/providers.tsx`) renders all six at 1.5rem in `--color-text-tertiary` with `styles.providers` gaps, flat, monochrome, with no tile behind them, followed by “and more”. The hero’s copy-prompt button reuses `OpenAiMark`, `ClaudeMark`, and `GeminiMark` at 0.875rem. To add a provider: fetch the mark, measure its ink, generate the centred square viewBox, keep the fill `currentColor`.

## Content and voice

- AI agents must not edit the main site's human-facing copy without explicit user approval under `AGENTS.md` (Non-negotiables and Public documentation). This includes components, shared constants, metadata, and the landing page's markdown twin. Propose the exact wording and stop until the user approves it. A behaviour change, review finding, or docs rule does not grant permission, and an approval does not authorize future rewrites. Preserve the tone and wording; propose only factual corrections needed for current feature parity.
- README, `docs/`, and agent-facing documentation, including `site/lib/llmsKnowledge.ts` and generated `site/public/llms.txt`, stay current with development without separate copy approval. Do not use these updates to change shared constants or helpers that alter the main site's human-facing wording.
- Once approved, change page copy in `site/lib/content.ts` and the hero constants in `site/lib/heroContent.ts` (re-exported from `content.ts`), which are shared by the HTML sections, the markdown page (`site/lib/pageMarkdown.ts`), and `renderLlmsTxt` in `site/lib/llmsKnowledge.ts`. Change the constant, never the JSX, and check `site/public/llms.txt` still equals `renderLlmsTxt()` after a build.
- Machine-readable URLs come from `site/lib/agentResources.ts`; the footer, 404, head links, sitemap, and OpenAPI all read that list.
- Operator voice. Speak to the reader as “you”: “Your GitHub credentials and AI keys stay in your account.”
- Sentence case for every heading, tab, button, and table header.
- Short sentences. No puffery, no chatbot filler. If a sentence could sit in another product’s page unchanged, cut it.
- No em dashes in site copy. Use a full stop, a comma, or a colon. En dashes only for ranges (`P0–P2`), the ellipsis character for elided arguments (`/ask …`), middle dots for inline lists (`Your servers · your keys`), and curly quotes when quoting.
- Real product words, not marketing ones: `/review`, `/describe`, `/ask`, `/verify`, `/dismiss`, `FEATURE_*`, “pull request”, “GitHub App”.
- Competitor claims stay factual and come from each product’s public pages. A hosted reviewer with a self-host tier counts as “partial” for the ownership rows. Do not add a criterion you cannot source.
- The public docs rules in `AGENTS.md` (Public documentation) apply to the site as well. Update `llmsKnowledge.ts` and regenerate `site/public/llms.txt` in the same PR as relevant README and docs changes. If the human page also needs a factual correction, propose its exact wording and wait for explicit user approval without blocking the documentation updates.

## Do and don’t

Learned over the design session. Treat these as review criteria for any site change.

**Do**

- Keep changes literal and minimal. When asked to change one thing, change that thing.
- Restore rather than reinterpret. If something the maintainer liked is lost, put it back as it was.
- Keep copy short. One sentence where one sentence works.
- Keep small marks small: the loop card’s info dot is 18px and its label is 12px subtext.
- Fix heights that would otherwise move: the tab panel is 39rem from 64rem, the preview frame is 24rem and 27rem from 40rem, and the capabilities loop rows use fixed 2.5rem and 5rem heights, so nothing shifts between tabs or states.
- Hide native scrollbars and render the shared thin overlay bar on the page and horizontal code/table scrollers (`DocumentScrollBar` / `ScrollArea`), keeping `scrollbar-none` with fades on the preview and decorative mock chrome.
- Merge logos with their text: flat, monochrome, `currentColor`, no tile behind them.
- Merge the tab strip into its card: one shell, one shadow.
- Use soft, realistic, layered shadows everywhere depth is needed. Never a border for depth.
- Reuse `Section`, `SectionHeading`, `SectionTitle`, `Eyebrow`, the `.btn` chassis, `.card`, `.chip`, the icon tile, and the tokens. A new section built from those already looks right.
- Keep the PR Agent look no matter what feature is added: white sheet, blue washes, GitHub mocks, calm spacing.

**Don’t**

- Add elements nobody asked for. A CTA that grew an extra checks mock and longer copy was rejected as far too verbose and tall; the banner now holds a heading, one sentence, and one command box.
- Reach for a primitive colour, a hex value, or a raw stock colour in a component. Only semantic `--color-*` tokens are readable on purpose.
- Draw a UI icon by hand or pull one from another icon set.
- Put a white tile, card, or pill behind a logo.
- Let a preview, a mock, or a tab change the height of its row.
- Show a native scrollbar inside a card.
- Use `transition: all`, or animate on page load outside the hero (the hero rise and the one-time “Deploy yourself” sheen).
- Use an em dash, title case, or a sentence that talks about the product instead of to the reader.
- Add a second theme mechanism, a `dark:` variant, or per-component colour overrides. Re-point a primitive instead.
- Preserve complexity because it already exists. The smallest recipe that makes the design clear wins (`AGENTS.md`, Design taste).

## Verification

Run these before calling a site change done. They are the checks the maintainer expects to see in the PR.

1. Repository gate:

   ```bash
   bun ci --cwd site
   bun run --cwd site lint
   bun run --cwd site fmt:check
   bun run --cwd site check
   bun run --cwd site build
   bun run --cwd site test
   npm run check:site-design
   ```

   `bun run --cwd site build` builds the client with Vite and Rolldown, builds the SSR bundle used only for prerendering, writes static HTML for every public route (with a real `404.html`), emits machine-readable files and `llms.txt`, and checks the failing Brotli budgets. `check` runs both strict TypeScript 7 projects with `bun check`; `lint` and `fmt:check` use `bun lint` and `bun fmt` over the oxlint and oxfmt configs. `test` runs Bun tests under `site/test/`. Use `SITE_RENDERER=react-dom bun run --cwd site build` for the comparison renderer; `bun run --cwd site build:compare` measures both builds from the same commit and `bun run --cwd site replay` drives cold entry, warm navigation, and interactions with Playwright. React Doctor can scan the preview URL (`bunx react-doctor scan "$PREVIEW_URL" --trace-out interaction.json.gz`). The `emitLlmsTxt` plugin fails when `site/public/llms.txt` differs from `renderLlmsTxt()`. Include regenerated agent documentation in the same commit without separate approval, and check it equals `renderLlmsTxt()`. Generation does not authorize changes to the main site's human-facing source wording.

   `check:site-design` (`scripts/check-site-design.mjs`, also in the CI `site` job) scans `site/app`, `site/components`, and `site/styles` and fails when any rule's count rises above `scripts/baselines/site-design-baseline.json`. Almost every count is zero; `raw-color` carries the one approved browser preflight outline and may only shrink. The baseline only shrinks: fix the code rather than raising a count. `--bootstrap` rewrites the baseline and refuses under `CI=true`.

   | Rule                       | Fails on                                                                                                                  |
   | -------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
   | `palette-reset`            | Tailwind imports, `@apply`, or `@theme` returning to globals, or missing semantic colour tokens                           |
   | `undefined-color-token`    | a `var(--color-*)` whose token is not declared in `:root`                                                                 |
   | `raw-color`                | a hex, `rgb()`, `hsl()`, `oklch()`, or `oklab()` literal outside `:root`                                                  |
   | `primitive-read`           | `--palette-*` read outside `:root`, the wash shadow-ink rules, and `shadows.stylex.ts`                                    |
   | `spacing-primitive-read`   | a raw `--space-*` primitive read outside `:root`                                                                          |
   | `non-token-spacing`        | margin, padding, gap, scroll, or inset literal outside semantic spacing tokens (except sr-only and 0/auto)                |
   | `css-raw-spacing`          | a raw px or rem margin, padding, or gap declaration in globals outside preflight normalization                            |
   | `shadow-var`               | a direct `var(--shadow-*)` recipe read in components or global CSS instead of `shadows.*` or an inlined recipe            |
   | `arbitrary-type-size`      | a `fontSize` literal that is not a stock size, `--text-*` token, or fluid `clamp()`                                       |
   | `arbitrary-value`          | bracket or important utilities in className literals                                                                      |
   | `transition-all`           | `transition: all` or `transitionProperty: "all"`                                                                          |
   | `hover-unguarded`          | `:hover` outside `@media (hover: hover)` in CSS or StyleX                                                                 |
   | `card-clone`               | `.card` not defined exactly once in globals                                                                               |
   | `chip-clone`               | `.chip` not defined exactly once in globals                                                                               |
   | `section-title-clone`      | the section `h2` clamp outside `site/components/section.tsx`                                                              |
   | `docs-token-parity`        | a `:root` token missing from this file, or a `--color-*` named here that does not exist                                   |
   | `docs-contents-order`      | a Contents entry that does not match its `##` heading and anchor, in order                                                |
   | `docs-token-table-columns` | a token table header other than `Token`, `Value`, `Purpose`                                                               |
   | `docs-recipe-verbatim`     | a backticked recipe in a recipe table that does not appear verbatim in site source                                        |
   | `token-role-comment`       | a semantic token with no role comment on its line or the line above it                                                    |
   | `forbidden-break`          | `word-break: break-all` or `line-break: anywhere`                                                                         |
   | `heading-balance`          | `h1`–`h6` missing `text-wrap: balance` in `@layer base`                                                                   |
   | `paragraph-pretty`         | `p`, `li`, `dd`, `dt`, or `figcaption` missing `text-wrap: pretty` in `@layer base`                                       |
   | `heading-wrap-override`    | a heading with a text-wrap, text-nowrap, text-pretty, whitespace-nowrap, or inline textWrap override                      |
   | `truncate-tooltip`         | a non-`TruncatedText` element using `shared.truncate`                                                                     |
   | `numeric-stability`        | `table` or `.tabular` missing `tabular-nums` or `geometricPrecision`                                                      |
   | `zh-rules`                 | missing `:lang(zh)` autospace, trim-start, or justified 26em paragraph rules                                              |
   | `html-lang`                | `site/lib/htmlDocument.ts` or `index.html` missing `lang="en"`                                                            |
   | `stack-pins`               | a required Redact-stack version drifted, Tailwind installed, workspaces set, or Bun 1.5.0 unpinned                        |
   | `renderer-build`           | Router, StyleX, react(), Babel with reactCompilerPreset, or redact() missing or out of order, or React DOM switch removed |
   | `style-extraction`         | StyleX runtime injection on, CSS layers off, or `stylex.props` used instead of `sx`                                       |
   | `bun-lock`                 | missing `site/bun.lock` or a stray `site/package-lock.json`                                                               |
   | `global-class-literal`     | a className or unmatched `cx()` literal token not defined in `globals.css`                                                |
   | `sx-string`                | a string passed to `sx()` instead of a StyleX style (use `cx()` for globals)                                              |
   | `stylex-border-shorthand`  | a StyleX border shorthand that StyleX would drop                                                                          |
   | `stylex-import`            | a `.stylex` import by alias or with a `.ts` extension instead of a relative extensionless path                            |
   | `raw-box-shadow`           | a literal `boxShadow` value that neither uses `shadows.*` nor a semantic colour variable                                  |
   | `line-height-precision`    | a `lineHeight` literal outside the stock values or `--leading-*` tokens                                                   |

   The check reads source text, so it cannot see contrast, behaviour, or class names built at runtime. Verify the browser behaviour and screenshots too.

2. Screenshots at three widths, in light and dark (set `localStorage.theme` to `"dark"` and reload). Build and start the preview (`bun run --cwd site build && bun run --cwd site preview`, or the dev server with `bun run --cwd site dev`), note its process id so you stop only what you started, then drive it with Playwright. The site package has `playwright-core`; point it at Chromium (`/usr/local/bin/chromium` or `npx playwright install chromium` in a throwaway directory). Check 1440, 820, and 390 for layout, horizontal overflow (`document.documentElement.scrollWidth <= clientWidth`), dark mode, the mobile menu, tabs, FAQ, copy confirmation, and client navigation to the 404 and back. A prerendered page must show its content with JavaScript disabled, return real 404 HTML on `/missing`, and expose the expected head metadata (canonical, robots, Open Graph, JSON-LD).

3. Expected noise: `/_vercel/insights/script.js` returns 404 locally. The analytics script only exists on Vercel. Ignore that request and nothing else.

4. For copy changes, also read the markdown twin (`curl -H 'Accept: text/markdown' <preview>/`) so the shared constants render sensibly without markup.

## File map

| Path                                          | Owns                                                                                                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `site/app/globals.css`                        | Fonts, `:root` primitives and semantic tokens, radii, shadows, motion, base layer, global surface/sky recipes                                          |
| `site/app/routes/__root.tsx`                  | TanStack Router root route, skip link, `.page-frame`, and client robots, canonical, and `og:url` sync                                                  |
| `site/app/routes/index.tsx`                   | Landing route, section order, deferred section islands, `edgeBase="wash"` on `Header`                                                                  |
| `site/app/router.tsx`                         | Router setup, preload settings, browser and memory routers                                                                                             |
| `site/app/entry-client.tsx`                   | Client hydration, deferred analytics start                                                                                                             |
| `site/app/entry-server.tsx`                   | Prerender renderer (`renderToString`) for every public route                                                                                           |
| `site/app/start-analytics.ts`                 | Interaction- or idle-triggered Vercel Web Analytics and sampled `web-vitals/attribution` reporting                                                     |
| `site/components/section.tsx`                 | `Section`, `SectionHeading`, `SectionTitle`, `Eyebrow` (StyleX)                                                                                        |
| `site/components/truncated-text.tsx`          | `TruncatedText`: sets a title only while a label is actually cut                                                                                       |
| `site/components/button.tsx`                  | `Button`, `ButtonLink` over the global `.btn` classes                                                                                                  |
| `site/components/icons.tsx`                   | Every UI icon (Hugeicons)                                                                                                                              |
| `site/components/header.tsx`                  | Sticky header, transparent until it sticks, floating mobile menu, scrim, and `.toolbar-edge`                                                           |
| `site/components/theme-toggle.tsx`            | The light and dark switch                                                                                                                              |
| `site/components/hero.tsx`                    | Hero copy, word pill, staggered entrance, window stage under the hero sky                                                                              |
| `site/components/pr-window.tsx`               | The decorative pull request window                                                                                                                     |
| `site/components/providers.tsx`               | Provider strip                                                                                                                                         |
| `site/components/provider-logos.tsx`          | Above-fold model provider marks (OpenAI, Claude, Gemini) and the shared `mark` factory                                                                 |
| `site/components/provider-logos-deferred.tsx` | Below-fold model provider marks (DeepSeek, Grok, Moonshot AI)                                                                                          |
| `site/components/features.tsx`                | “How it works” timeline                                                                                                                                |
| `site/components/use-cases.tsx`               | Output example tabs                                                                                                                                    |
| `site/components/capabilities.tsx`            | Commands bento, loop card, dismiss card                                                                                                                |
| `site/components/pricing.tsx`                 | Pricing sky band, cloud `$0` figure, and three shell cards                                                                                             |
| `site/components/alternatives.tsx`            | Comparison table and cards                                                                                                                             |
| `site/components/brand-logos.tsx`             | Competitor marks                                                                                                                                       |
| `site/components/faq.tsx`                     | Native accordion                                                                                                                                       |
| `site/components/quickstart.tsx`              | Installation steps                                                                                                                                     |
| `site/components/code-block.tsx`              | `CodeBlock`                                                                                                                                            |
| `site/components/copy-button.tsx`             | `CopyButton`                                                                                                                                           |
| `site/components/cta-banner.tsx`              | Closing banner on the sky fold, word pill, clone command                                                                                               |
| `site/components/footer.tsx`                  | Footer columns, legal bar with social marks, wordmark, on the sky fold                                                                                 |
| `site/components/not-found.tsx`               | 404 page                                                                                                                                               |
| `site/components/github-output/*.tsx`         | GitHub-styled primitives and the four output mocks                                                                                                     |
| `site/styles/shadows.stylex.ts`               | StyleX shadow constants (the only component-side reader of shadow primitives)                                                                          |
| `site/styles/shared.ts`                       | Shared StyleX helpers (scroll margin, sr-only, truncate)                                                                                               |
| `site/lib/content.ts`                         | Every line of page copy; re-exports the hero constants from `heroContent.ts`                                                                           |
| `site/lib/heroContent.ts`                     | Hero heading, pill, support, and CTA note constants                                                                                                    |
| `site/lib/jsonLd.ts`                          | Server-side schema.org JSON-LD graph and script rendering for the landing document                                                                     |
| `site/lib/section-chunks.ts`                  | Single-flight bounded section chunk loader (`idle \| loading \| ready \| failed`) for below-the-fold islands                                           |
| `site/lib/progressive-enhancements.ts`        | Document-delegated clipboard copy, truncated-text tooltips, `Home`/`End` radio tab keys, and static `ScrollArea` enhancement                           |
| `site/components/deferred-sections.tsx`       | Server static-island wrappers, link-intent prefetch off `/`, and state-preserving client mounts                                                        |
| `site/lib/analytics.ts`                       | Web-vitals sampling, route/release attribution, and Vercel `track()` calls                                                                             |
| `site/lib/agentResources.ts`                  | Every machine-readable URL                                                                                                                             |
| `site/lib/pageMarkdown.ts`                    | Markdown twin of the page and the 404                                                                                                                  |
| `site/lib/llmsKnowledge.ts`                   | `renderLlmsTxt` and the agent profile                                                                                                                  |
| `site/lib/theme.ts`                           | Storage key, `theme-color` values, and the inline theme script                                                                                         |
| `site/lib/htmlDocument.ts`                    | Shared HTML document template for prerender and Vite dev SSR, with head metadata, optional JSON-LD, font preloads, theme script, WebMCP, and analytics |
| `site/lib/routeManifestVitePlugin.ts`         | Dev-only Vite middleware serving the route manifest, SSR HTML (`no-store`), negotiation, `/mcp`, and real HTTP 404s                                    |
| `site/scripts/prerender.mjs`                  | Static HTML writer for `/` and `/404.html` using `site/lib/htmlDocument.ts` and the Vite client manifest                                               |
| `site/scripts/generate-static.mjs`            | Machine-readable static files and `llms.txt` emission                                                                                                  |
| `site/scripts/check-budgets.mjs`              | Brotli budgets (cold entry 150 kB, route startup 50 kB, first-view CSS 20 kB)                                                                          |
| `site/scripts/build-compare.mjs`              | Same-commit Redact vs React DOM byte and timing comparison                                                                                             |
| `site/scripts/replay.mjs`                     | Playwright replay of cold entry, warm navigation, and interactions                                                                                     |
| `site/api/*.ts`                               | Vercel functions for `/`, markdown/406, machine docs with validators, `/llms`, `/mcp`, and HTML not-found recovery                                     |
| `site/vercel.json`                            | Build/install commands, rewrites, and response headers                                                                                                 |
| `site/assets/logo-source.png`                 | Source of the two accent blues and the social card logo                                                                                                |
| `site/scripts/generate-og-image.mjs`          | Social card, hand-mirrored tokens and hero layout                                                                                                      |
| `site/scripts/subset-site-fonts.py`           | Subset Allo and Geist Mono `woff2` from the TTF masters                                                                                                |
| `site/assets/fonts/`                          | Allo and Geist Mono variable `ttf` for the social card, plus licences                                                                                  |
| `site/public/fonts/`                          | Subset Allo and Geist Mono `woff2` plus licences                                                                                                       |
