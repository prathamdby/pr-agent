# PR Agent Design System

This file describes how the landing page in `site/` looks and why, so a later change keeps the same design. It is the reference for tokens, StyleX recipes, global classes, and the rules behind them. Read it before touching `site/app/globals.css`, anything under `site/components/`, or the copy in `site/lib/content.ts`.

The page is a Vite 8 + Rolldown app with React and React DOM 19, TanStack Router, TanStack Query, TanStack Redact by default, StyleX extracted CSS, and Bun canary for the site package. `site/` is standalone and not an npm workspace. StyleX owns component styles under `site/components/` (and every `.stylex` file is imported by relative path without an extension); `site/app/globals.css` keeps `:root` tokens, preflight, base layer, complex surface/sky recipes, and a small set of global classes (`container-x`, `card`, `chip`, `window`, `btn*`, `sky-*`, `wash*`, `menu-*`, `tabs-*`, `disclosure`, `swap`, `theme-*`, `wordmark-*`). Every colour comes from the semantic tokens in `globals.css`; no Tailwind runtime or utility compiler is installed. Build with `SITE_RENDERER=react-dom` for the React DOM comparison build; Redact is the default. Everything below is copied from the real files. When a file and this document disagree, fix one of them in the same PR, subject to the site-copy permission gate below.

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
- **Generous whitespace.** Sections breathe with `py-16 sm:py-20 lg:py-24`. Nothing sits closer than it must.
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
- Align optically, not geometrically. `.btn` uses `line-height: 1` with `items-center` so icon and label share one optical centre; list bullets sit at `mt-2 size-1.5` rather than on the line box centre.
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
- Stagger entrances in small groups. The hero runs `motion-safe:animate-rise` at 0ms, 60ms, and 120ms for its three blocks.
- No animation on page load unless intentional. The hero rise is the one intentional load animation. Every other section is still until the reader acts.
- Hover feedback is instant: colour and background hovers run 150ms, never longer.
- All motion goes away under `prefers-reduced-motion: reduce`: no lift, no press scale, no sheen, no copy ring, no menu scale, no thumb travel or icon rotation.

### Typography

- Only `woff2`, self-hosted: `/fonts/Allo-Variable.woff2` and `/fonts/GeistMono-Variable.woff2`.
- `font-variant-numeric: tabular-nums` on numbers that align or change: `table` applies it in `@layer base`, and the `.tabular` utility covers step numbers, `$0`, `#284`, tab counts, the copyright line, the price pill, check stats and timers, triage stats, and eyebrows. Both pair it with `text-rendering: geometricPrecision`, because Chromium’s hinted per-glyph advances otherwise vary digit to digit even with `tnum`; running prose stays proportional.
- Long text stays at 60–75 characters per line. Descriptions cap at `max-w-[46ch]` to `max-w-[58ch]`. `ch` is the width of a zero, wider than Allo’s average letter, so check real lines: FAQ answers at `max-w-[52ch]` run about 70 characters.
- `text-wrap: balance` on `h1` to `h6`, and `text-wrap: pretty` on `p`, `li`, `dd`, `dt`, and `figcaption`; both set in `@layer base`. `.chip` balances its lines too. Short card titles such as the PR mock title take `text-balance`; paragraphs, descriptions, and list items keep `pretty`, even where an engine leaves a residual orphan. One paragraph carries a measured `text-balance` exception: the review capability detail at 320px, where Chromium `pretty` leaves `attention.` alone while `balance` wraps it with `that need attention.` Keep overrides to six lines or fewer and never override a heading with `wrap`, `pretty`, or `nowrap`. The CTA heading’s deliberate mobile pill stack (`max-sm:flex`) reads as three balanced display lines, an intentional exception to single-line balance.
- `overflow-wrap: break-word` on paragraphs; `overflow-wrap: anywhere` (`wrap-anywhere`) on the 404 resource paths where a long token must wrap. Never use `word-break: break-all` or `line-break: anywhere`.
- `white-space: nowrap` on labels that must not break in flex rows: `.btn`, `.menu-row`, `.menu-well`, `GhPill`, `Eyebrow`, the PR mock tabs, check labels, check stats, and `Details`, plus `.wordmark-sky`. A crowded mock row wraps as a row (`flex-wrap`) instead of squeezing a label; standalone callout chips keep `max-w-full` and wrap on balanced lines.
- Ellipsised text gets a tooltip only when it is cut: `TruncatedText` (`site/components/truncated-text.tsx`) sets `title` from the full visible text on pointer enter or focus when `scrollWidth > clientWidth`, and clears it otherwise. It replaces every `.truncate` label (the clone command, header product name, mock URL, mock check status lines, triage finding, and `GhComment` header), and the flex child takes `min-w-0` so it can shrink to truncate.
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
- Gradients interpolate `in oklab`: `.wash`, `.sky-tint`, `.sky-rise`, `.sky-band`, `.figure-sky`, `.sky-fold-lead`, `.sky-fold`, `.wordmark-sky`, and the comparison column wash (`bg-linear-to-b/oklab`).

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
- Hit areas are at least 24px, preferably 40–44px: `.btn` is 40px tall, header buttons 36px, mobile menu links and tabs 44px, footer links `min-h-8`, the footer social marks `size-6`. Small text links that cannot grow without moving the layout (the footer legal bar, the 404 resource paths, the `GhDetails` summary in mocks) take `.hit-area`, a `::after` that reaches 4px above and below and 6px to each side. Keep that inset under half the gap to the next target.
- `.btn` sets `cursor: pointer` (preflight resets buttons to the default cursor), the shared `.btn` class sets `user-select: none`, and `html` clears `-webkit-tap-highlight-color` so the press scale is the only tap feedback.
- Mock links are inert. The triage mock’s `thread` cells are styled like GitHub links but render as `span`, because a mock has no real thread to open.
- `pointer-events: none` on decoration: rails, the header sentinel, wash textures, the hero, pricing, and sky fold clouds, the hero fade, the comparison column wash, the wordmark.
- Hover styles only inside `@media (hover: hover)` in `globals.css` and in StyleX property conditions.
- `prefers-reduced-motion` is honoured: keyframe entrances are `motion-safe:`, the `.disclosure` height animation is inside `no-preference`, and `reduce` removes the button lift, press scale, sheen, and copy ring, zeroes the `.btn-trailing` chevron, `.disclosure-icon`, `.menu-panel`, `.menu-scrim`, `.theme-thumb`, and `.swap` transitions, and turns smooth scrolling off.
- `role="status"` for quiet confirmations (`CopyButton`, where the region is a sibling of the button so the confirmation never joins the button’s accessible name); `role="alert"` only for something that needs attention now.
- Never colour alone. Every comparison mark and pill pairs its colour with an icon or text.
- The skip link is the first focusable element in `<body>`.

### Layout

- `html { scroll-padding-top: 80px }` clears the 64px sticky header for anything scrolled into view, including keyboard focus, so a focused control is never hidden under the header. Anchor targets add `scroll-mt-5` (20px) on top, so every anchored section's first line lands exactly 100px down.
- `html { overscroll-behavior: none }` is gated by `@media (pointer: fine)` to disable page overscroll for a fine primary pointer. Coarse-pointer devices keep native overscroll and pull-to-refresh.
- Group spacing is at least twice item spacing: cards `gap-4` inside sections that start at `mt-10 sm:mt-12`; footer links stacked at `min-h-8` under headings at `mt-2` inside columns at `gap-12`.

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

Both faces are variable (`font-weight: 100 900`), `font-display: swap`, self-hosted under `site/public/fonts/`. Allo’s licence is `site/public/fonts/licenses/allo-OFL.txt`. Geist Mono’s licence is `site/public/fonts/licenses/geist-OFL.txt`. `site/lib/seo.ts` emits the sans file preload link (`rel="preload" as="font" type="font/woff2" crossOrigin="anonymous"`), and `site/scripts/prerender.mjs` writes it into the document. Mono loads on demand. The woff2 files are produced by `python3 site/scripts/subset-site-fonts.py` from the TTF masters in `site/assets/fonts/`. The script requires fontTools 4.68.0 and brotli 1.2.1 (`python3 -m pip install fonttools==4.68.0 brotli==1.2.1`). They keep Latin-1, Latin Extended-A, and the painted extras. Rerun the script when painted text gains a missing character or when a new weight or OpenType feature is used.

Allo’s roundness stays at its default, 50. The subset script pins `ROND` there before subsetting, because the pages never move that axis, and optical size still follows the font size. It passes `ccmp`, `liga`, `kern`, `tnum`, and `calt`. `code`, `pre`, and `kbd` set `font-feature-settings: normal`.

Weights are tokens (see [Type scale](#type-scale)): 400 for body copy and ghost nav items, 480 for display headings, 520 for card titles and eyebrows, 530 for row headings, 560 for step pills, 500 for buttons and labels, 600 for the brand name in the header and footer and for the bot name inside mocks. Nothing heavier.

### Type sizes

Stock rem sizes (12px, 14px, 16px, 18px and up) cover most text in StyleX `fontSize` values. The sizes between them are `:root` tokens named by the job they do (`--text-*`). Each sets font-size only, so line height and weight stay with the caller; display headings keep their fluid `clamp(...)` values.

| Token          | Value       | Purpose                                                                          |
| -------------- | ----------- | -------------------------------------------------------------------------------- |
| `--text-badge` | `0.625rem`  | 10px. `text-badge`: the bot badge and counters inside mock chrome                |
| `--text-meta`  | `0.6875rem` | 11px. `text-meta`: meta lines, inline code, pills, and `pre` blocks inside mocks |
| `--text-label` | `0.8125rem` | 13px. `text-label`: eyebrows, small print, compact controls, code blocks         |
| `--text-ui`    | `0.9375rem` | 15px. `text-ui`: card copy, row and FAQ headings, tabs, menu links, product name |
| `--text-lead`  | `1.0625rem` | 17px. `text-lead`: card titles, and section descriptions from `sm`               |

The tokens are `rem`, so they follow a reader's browser font size the way `text-sm` already does.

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

Numbers that count or line up take `.tabular` (`font-variant-numeric: tabular-nums` with `text-rendering: geometricPrecision`): `$0`, `Step 1`, `#284`, tab counts, the copyright year, the price pill, check stats, triage stats, and eyebrows. Table cells inherit the same pair from `table` in `@layer base`.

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

- Status colours only appear inside the GitHub mock-ups and the copy confirmation, and each is paired with an icon or label (`XCircle` with `text-danger`, `CheckCircle` with `text-success`, a pill with its word).
- `::selection` uses `background: var(--color-accent-solid)` and `color: var(--color-on-accent)`, the same pair as `.btn-primary`.
- `color-mix(in oklab, var(--color-surface) 85%, transparent)` with `backdrop-filter: blur(12px)` is the translucent header once it sticks or the mobile menu is open; at the top of the page it is transparent over the hero sky. The two other translucent layers are the menu scrim (`--color-scrim` with `backdrop-filter: blur(2px)`) and the theme toggle track (`--toggle-track` of `surface`).
- The social card in `site/scripts/generate-og-image.mjs` is light-only art and draws the hero heading over the sky and a simplified review comment window as SVG with these values copied by hand, and sets Allo Variable from `site/assets/fonts/` because librsvg cannot read the page's woff2 and matches the variable font's name-table family. Text stays at 20px or larger so the card reads at feed size, and nothing important sits in the bottom-left corner, where X overlays the link domain. Regenerate it with `npm run site:generate-og` when a token or the hero copy changes.

## Themes

Light is the default set of values; dark re-points a subset of them. There is one mechanism and it is the same for every component.

- **The switch.** `data-theme="light" | "dark"` on `<html>`. In `globals.css` the `:root` block holds the light primitives and a nested `&[data-theme="dark"]` block re-points the ones that flip (the table under [Primitives](#primitives)), sets `color-scheme: dark`, and flips the weights of shadows, clouds, type, and the header edge. Semantic tokens and components never change.
- **Before first paint.** `renderThemeScript()` in `site/lib/theme.ts` is inlined in the head by `site/scripts/prerender.mjs`. It reads `localStorage.theme` (`"light"` or `"dark"`), falls back to `prefers-color-scheme`, sets `data-theme`, and updates `theme-color` (`#ffffff` or `#0b111c`, from `THEME_CHROME`). The theme attribute sits on `<html>` outside the React root, so hydration never owns it. Nothing flashes.
- **The toggle.** `site/components/theme-toggle.tsx`: a two-slot pill (`.theme-toggle`) with a raised thumb (`.theme-thumb`) that slides 30px under the active slot. Sun and Moon are Hugeicons at `size-4`, stroke 1.5. The group is named “Theme” and the buttons “Light theme” and “Dark theme” with `aria-pressed`. A click keeps the choice in memory and tries to store it, so the system preference only decides until the reader picks, even when storage is blocked. With no choice in memory or storage the page follows the system as it changes. It sits before the GitHub link on desktop and before “Deploy” on a phone. Below a `23.5rem` header it leaves the bar and shows in the mobile menu.
- **Motion.** The thumb travels in 200ms on `cubic-bezier(0.2, 0.8, 0.2, 1)`. The sun turns 90° as it goes inactive; the moon settles from −30° on `cubic-bezier(0.34, 1.16, 0.64, 1)`. The page crossfades in 200ms through a view transition, and is instant where the API is missing or motion is reduced.
- **What stays light in dark.** The footer wordmark and the pricing `$0` keep their light cloud fill (`cloud-*` tokens), the primary button keeps its blue, and `on-accent` stays white. Cloud puffs on skies turn into a faint haze (`--color-haze` at `--cloud-strength`).
- **Dark type.** Lighter weights, a touch more tracking and leading; see [Type scale](#type-scale).
- **Dark depth.** Shadows invert: a white hairline edge and heavy drops; see [Depth](#depth).

## Radii

| Token          | Value | Purpose                                                                                                    |
| -------------- | ----- | ---------------------------------------------------------------------------------------------------------- |
| `--radius-xs`  | 6px   | Chips, inline code, small logos, compact copy buttons, `GhPre`                                             |
| `--radius-sm`  | 8px   | Buttons, icon tiles, check-run boxes, the inline `GhComment` frame, the PR Agent comparison row on a phone |
| `--radius-md`  | 12px  | `.window`, `CodeBlock`, wells, the CTA command box, the triage wash                                        |
| `--radius-lg`  | 16px  | Cards, the comparison table, the FAQ card, quickstart steps                                                |
| `--radius-xl`  | 20px  | Pricing shells                                                                                             |
| `--radius-2xl` | 24px  | Tabs shell                                                                                                 |

Radii compose concentrically: an element nested with 4px of padding steps down one size (`xl` 20 to `lg` 16 to `md` 12 to `sm` 8), and one nested with 2px of padding steps `sm` 8 to `xs` 6. When the padding is larger than the outer radius the maths gives zero; step down at least one size instead. A `rounded-lg` card with `p-6` holds `rounded-md` wells, `rounded-sm` tiles, and `rounded-xs` chips. An inner element is never rounder than its container.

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

Worked example, the CTA command box in `site/components/cta-banner.tsx`: the box is `card p-inset-xs` (16px radius, 8px padding), so the primary `CopyButton` inside it is `rounded-sm` (8px). The same maths puts `rounded-xs` chips inside `py-1` code captions and `rounded-sm` tiles inside `p-6` cards.

## Depth

Depth comes from layered shadows. Each layer doubles its offset and blur at about 3% alpha, so the edge stays crisp while the falloff is long and soft, the way light from above behaves. The first layer of every token is a 1px hairline that stands in for a border.

Every layer is `rgb(var(--shadow-ink) / α)` (the 1px edge uses `--shadow-edge` when set), and a shadow takes the hue of the surface it falls on. `--shadow-ink` is `--palette-ink-neutral` by default. `.wash *` and `.sky-tint *` switch descendants of a wash or a sky-tinted mark to `--palette-ink-wash`, because a grey shadow on blue reads as dirt; the wash's own shadow falls on the page and stays neutral. `.wash :is(.window, .bg-surface) *` switches back to neutral inside any white surface sitting on the wash, so buttons, tabs, and chips inside a window keep grey shadows.

In dark the same tokens flip their weights instead of getting new values: `--shadow-ink` channels become black, the hairline becomes white (`--shadow-edge`) at `--shadow-edge-weight` 1.4, drops scale by `--shadow-drop-weight` 7.3, the blue glow under a window by `--shadow-glow-weight` 2.3, the header drops go to 0, and the menu card scales by `--shadow-menu-weight` 4.3. Light keeps every weight at 1.

Apply shadows through `shadows.*` from `site/styles/shadows.stylex.ts`, or the matching global class recipe in `globals.css`. Never write `box-shadow: var(--shadow-*)` inside a component: a custom property resolves `--shadow-ink` where it is declared, on `:root`, so the wash ink would never reach it.

| Token                    | Value                                                                                              | Purpose                                                                                                                                                                                                                             |
| ------------------------ | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--shadow-ring`          | `0 0 0 1px` at 7%                                                                                  | Chips, wells, the bot badge, the URL pill, check-run boxes, neutral pills, code block shells. A border without a border                                                                                                             |
| `--shadow-soft`          | 1px hairline at 5%, then `1, 2, 4, 8` at 3%                                                        | Secondary buttons, the hero pill link, eyebrows, step pills, feature step tiles, the `CodeBlock` code box, inline `GhComment`, `.tabs-panel` and the selected tab, pricing panels and price pills, the word pills and their avatars |
| `--shadow-card`          | `--shadow-soft` plus `16, 32` at 3%                                                                | Cards, `.tabs-shell`, the comparison table, the FAQ card, quickstart steps, the CTA command box, pricing shells and tiles, `.skip-link`, `.page-frame`                                                                              |
| `--shadow-float`         | `--shadow-card` with `16, 32` at 4%, plus `0 64px 64px rgb(30 105 233 / 0.06)`                     | `.window` mock shells. The last layer is a faint blue glow so a window lifts off its wash                                                                                                                                           |
| `--shadow-button`        | `inset 0 1px 0 rgb(255 255 255 / 0.16)`, then the `--shadow-soft` ladder                           | Primary buttons: a lit top edge over the same ladder as a secondary button, so the pair sits at one height                                                                                                                          |
| `--shadow-header`        | `0 1px 0` header edge, then `2, 4, 8, 16` at 2%                                                    | The header once it sticks (`data-stuck="true"`)                                                                                                                                                                                     |
| `--shadow-header-edge`   | `0 1px 0` header edge                                                                              | The header at rest. Light: fully transparent. Dark: a sky-blue hairline at 10%                                                                                                                                                      |
| `--shadow-button-lift`   | lit top edge at 20%, 1px hairline, then `2, 4, 8, 14` blur in the brand blue at 18%, 16%, 14%, 12% | Primary button on hover                                                                                                                                                                                                             |
| `--shadow-button-press`  | `inset 0 1px 2px` ink at 18%, hairline, `0 1px 1px` brand blue                                     | Primary button pressed                                                                                                                                                                                                              |
| `--shadow-menu`          | lit top edge, 1px hairline at 6%, then `2, 8, 16, 24` drops (heavy in dark)                        | The floating mobile menu card                                                                                                                                                                                                       |
| `--shadow-thumb`         | 1px hairline, then `1` and `2` drops                                                               | The raised thumb of the theme toggle                                                                                                                                                                                                |
| `--shadow-well`          | `inset 0 0 0 1px` at 6%                                                                            | The GitHub well in the mobile menu                                                                                                                                                                                                  |
| `--shadow-track`         | `inset 0 0 0 1px` at 6.8%                                                                          | The theme toggle track                                                                                                                                                                                                              |
| `--shadow-brand`         | `30 105 233`                                                                                       | Blue glow channel used by `--shadow-float` and button hover                                                                                                                                                                         |
| `--shadow-header-weight` | `1`                                                                                                | Header drop strength; 0 in dark                                                                                                                                                                                                     |
| `--shadow-menu-near`     | `1`                                                                                                | Near menu drop multiplier; 0 in dark                                                                                                                                                                                                |
| `--shadow-menu-lit`      | `0`                                                                                                | Menu top highlight; 0.05 in dark                                                                                                                                                                                                    |
| `--header-edge`          | `var(--shadow-ink)`                                                                                | Header hairline ink; switches to the dark lit ink                                                                                                                                                                                   |
| `--header-edge-alpha`    | `0.05`                                                                                             | Header hairline opacity while stuck or open                                                                                                                                                                                         |
| `--header-edge-rest`     | `0`                                                                                                | Header hairline opacity at rest; 0.1 in dark                                                                                                                                                                                        |

StyleX consumes these recipes through `site/styles/shadows.stylex.ts` (`shadows.ring`, `shadows.soft`, `shadows.card`, `shadows.float`, `shadows.button`, `shadows.buttonLift`, `shadows.buttonPress`, `shadows.header`, `shadows.headerEdge`, `shadows.menu`, `shadows.thumb`, `shadows.well`, `shadows.track`). Use semantic `--color-line` only for rules between rows and mock chrome; never to outline a card or a button.

## Motion

| Token                | Value                                       | Purpose                                                |
| -------------------- | ------------------------------------------- | ------------------------------------------------------ |
| `--ease-out-quart`   | `cubic-bezier(0.23, 1, 0.32, 1)`            | Every non-trivial transition and both keyframes        |
| `--animate-rise`     | `rise 560ms var(--ease-out-quart) both`     | Hero entrance: `opacity 0`, `translate 0 8px` to rest  |
| `--animate-panel-in` | `panel-in 200ms var(--ease-out-quart) both` | Tab panel copy: `opacity 0`, `translate 0 4px` to rest |

Recipes, all in `globals.css`:

- **Buttons.** `.btn` transitions `background-color, color, box-shadow, translate, scale` for `150ms, 150ms, 160ms, 160ms, 220ms`, with the scale on `cubic-bezier(0.2, 0.8, 0.2, 1)` so release overshoots slightly. `.btn:active` presses to `scale: 0.97` in 80ms. Inside `@media (hover: hover)` the primary button gains `accent-hover`, `translate: 0 -1px`, and `--shadow-button-lift`, and its trailing chevron moves `2px` right in 160ms. Pressed, it takes `accent-press` and `--shadow-button-press`. The hero link and the pill link also press.
- **Sheen.** `.btn-sheen` (the hero “Deploy yourself” only) carries a `::after` band that sweeps once, 520ms `var(--ease-out-quart)`, 1s after load (`sheen`). It does not replay on hover. Gated by `prefers-reduced-motion: no-preference`.
- **Copy confirmation.** `CopyButton` sets `data-copied="true"` for 1600ms. The `Check` settles in (`check-pop`, 0.92 to 1.04 to 1) as the icon swaps, and a green ring scales and fades once around the button (`copy-ring`, 180ms, `opacity` and `scale` only). The visible “Copied” label stays, so the width never moves.
- **Mobile menu.** See the header section: open 180ms, close 120ms, scale `0.94` from the top right, on `var(--ease-out-quart)`.
- **Theme toggle.** See [Themes](#themes).
- **Icon swap.** `.swap` is an `inline-grid` with every child on `grid-area: 1 / 1`; children transition `opacity, scale`. A hidden child takes 160ms to `opacity: 0; scale: 0.92`; the shown child takes 200ms back to rest. Used by the menu button (`Menu` and `X`) and `CopyButton` (`Copy` and `Check`). The `data-shown` state sits on wrapper spans around the icons, because the Hugeicons component does not forward data attributes to its SVG; put it on the icon and both icons render at once.
- **Disclosures.** `.disclosure-icon` transitions `rotate 200ms`; `.disclosure[open] .disclosure-icon { rotate: 45deg }` turns the plus into a cross. Under `prefers-reduced-motion: no-preference`, `.disclosure::details-content` transitions `block-size 240ms` and `content-visibility 240ms allow-discrete`, which relies on `interpolate-size: allow-keywords` on `html`.
- **Sticky header.** A `.site-header-fill` layer inside the header fades `opacity` in 180ms on `var(--ease-out-quart)` when `data-stuck="true"` or `data-open="true"`. That layer sits above the page sheet and below the bar content and carries the translucent surface fill, `backdrop-filter: blur(12px)`, and the `shadows.header` StyleX constant. The header drops `shadow-header-edge` in those states so the hairline is not doubled. Under reduced motion the fade duration is 0.
- **Hovers.** `transition-colors duration-150` on links; the `.btn` variants change background inside `@media (hover: hover)`.
- **Skip link.** `transition: transform 150ms var(--ease-out-quart)` from `translateY(-200%)` to `0` on `:focus-visible`.
- **Reduced motion.** `html { scroll-behavior: auto }`; `.btn` keeps only its colour and shadow transitions; the lift, press, chevron slide, sheen, copy ring, menu scale, thumb travel, and icon rotation are removed; and `.skip-link, .disclosure-icon, .menu-panel, .menu-scrim, .theme-thumb, .swap > *, .site-header-fill { transition-duration: 0ms }`. Utility transitions that move something (the hero pill press, the `GhDetails` chevron) add `motion-reduce:transition-none`. Keyframe entrances are applied with the `motion-safe:` variant, so they never run for readers who asked for less motion.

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
| `--spacing-inset-xl`    | `var(--space-10)` (40px)  | Feature panel inset: desktop tab copy column (`lg:p-inset-xl`), hero top offset on mobile, step-to-step timeline rhythm    |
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
- **Section rhythm.** `Section` renders a `py-section-sm sm:py-section-md lg:py-section-lg` band around a `container-x scroll-mt-page-sm` that carries the anchor `id`. Content under a `SectionHeading` starts at `mt-block sm:mt-region`.
- **Anchors.** Every section the header or footer links to is a `Section` (pricing builds the same band by hand, see [Section, heading, eyebrow](#section-heading-eyebrow)), and the `id` sits on its inner container, not the padded band, so the band's `py-16`/`py-20`/`py-24` never shifts where the content lands. The container's `scroll-mt-5` (20px) plus the root `scroll-padding-top` of 80px puts the first line 100px down at every breakpoint, clearing the 64px header with room to spare. `aria-labelledby` stays on the `<section>`. The providers strip sets `scroll-mt-5` on its unpadded `<section>` by hand because it is not a `Section`; its top rule lands at the same 100px.
- **Sticky header.** `sticky top-0 z-40`, 64px tall, transparent at the top of the page so the hero sky runs behind it. A 1px sentinel above it (`absolute inset-x-0 top-0 h-px`) feeds an `IntersectionObserver`; when the sentinel leaves the viewport the header gets `data-stuck="true"`. `data-open="true"` (the mobile menu) uses the same fill, so the menu never sits on bare sky or page content. The fill, blur, and `shadow-header` live on a `.site-header-fill` layer inside the header, above the page sheet and below the bar content, and fade in (see [Motion](#motion)). `shadow-header-edge` stays only while the bar is at rest.
- **Sticky side columns.** Features and FAQ pin their copy column at `lg:sticky lg:top-28 lg:self-start` (112px, under the header).
- **Grid ratios.** Features `5fr` / `7fr`; footer `4fr` / `2fr` / `2fr` / `3fr`; FAQ `4fr` / `8fr`; tab panel `9fr` / `11fr`; quickstart step `2fr` / `3fr`. Always `minmax(0, …)` so long code or paths cannot widen a column.
- **Page order** (`site/app/index.tsx`): Header, Hero, Providers, Features (`#features`), UseCases (`#examples`), Capabilities (`#capabilities`), Pricing (`#pricing`), Alternatives (`#alternatives`), Faq (`#faq`), Quickstart (`#usage`), CtaBanner, Footer.

## Components

### Buttons

`.btn` is the shared chassis; variants add colour. From `globals.css`:

```css
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  height: 2.5rem;
  padding-inline: 1rem;
  border-radius: var(--radius-sm);
  font-size: 0.875rem;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}
```

| Class            | Fill and ink                                      | Depth             | Hover (`@media (hover: hover)`)                                                      |
| ---------------- | ------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------ |
| `.btn-primary`   | `accent-solid` on `on-accent`                     | `--shadow-button` | `accent-hover`, lift, `--shadow-button-lift`, chevron `+2px`; pressed `accent-press` |
| `.btn-secondary` | `surface` on `text`                               | `--shadow-soft`   | `surface-hover`                                                                      |
| `.btn-ghost`     | transparent on `text-secondary`                   | none              | `surface-hover`, ink becomes `text`                                                  |
| `.btn-trailing`  | `padding-inline: 1rem 0.75rem` for an icon after  |                   |                                                                                      |
| `.btn-leading`   | `padding-inline: 0.75rem 1rem` for an icon before |                   |                                                                                      |

`Button` and `ButtonLink` in `site/components/button.tsx` compose those classes from `variant`, `trailingIcon`, and `leadingIcon`, wrap the label in a `<span>`, and add `target="_blank" rel="noopener noreferrer"` when `external` is set. External links use `ArrowUpRight` in `text-text-tertiary`; internal ones use `ChevronRight`. Header buttons override the height with `h-9`; nav items are `btn btn-ghost nav-link h-9 font-normal`; the icon-only menu button is `btn btn-ghost size-9 px-0` with an `aria-label`.

```tsx
<ButtonLink href="#usage" trailingIcon={<ChevronRight className="size-4" />}>
  Deploy yourself
</ButtonLink>
<CopyButton
  text={SETUP_PROMPT}
  label="Copy prompt"
  variant="secondary"
  iconAfter
  prefix={<AssistantMarks />}
/>
```

The hero pairs the primary link with a secondary `CopyButton` whose `prefix` is three `size-3.5` provider marks in `text-text-secondary`, so “any AI tool” is shown rather than said.

### Section, heading, eyebrow

`site/components/section.tsx` owns the page band and its heading block.

```tsx
<section aria-labelledby={labelledBy} className="py-16 sm:py-20 lg:py-24">
  <div id={id} className="container-x scroll-mt-5">
    {children}
  </div>
</section>
```

- `Eyebrow`: `tabular inline-flex -rotate-2 items-center gap-inline rounded-full sky-tint py-hair pr-related pl-inline text-label font-title tracking-label whitespace-nowrap text-accent-text shadow-soft` with a `h-1.5 w-3.5 rounded-full bg-accent-solid` dash before the word. The tilt matches the word pills.
- `SectionTitle`: the eyebrow, an optional `figure` slot, then the section `h2` recipe at `mt-5`, as a fragment. It takes the `h2` `id`, the eyebrow text, and the figure (only pricing passes one).
- `SectionHeading`: `SectionTitle`, then an optional `max-w-[58ch]` description at `mt-3`; an optional `action` renders beside the copy on `md` (`md:flex-row md:items-end md:justify-between md:gap-12`) and under it on narrow screens.
- Sections with a side column (features, FAQ) and the centred pricing band place `SectionTitle` in that column themselves instead of using `SectionHeading`.
- Pricing builds its own band, `<section className="sky-band py-20 sm:py-24 lg:py-30">`, around the usual `container-x scroll-mt-5` with `#pricing`. The heading block is `mx-auto flex max-w-2xl flex-col items-center text-center`: the eyebrow, the `$0` figure passed to `SectionTitle` as `figure` (`figure-sky tabular mt-7 mb-2`), the `h2`, and one `max-w-[52ch]` line. The plans are shell cards: each `li` is a white shell (`flex flex-col rounded-xl bg-surface p-2 shadow-card`) holding a `wash wash-clouds flex aspect-[4/3] flex-col items-center justify-center gap-5 rounded-md shadow-soft` panel inset at the top (20px shell, 8px padding, 12px panel, so the radii stay concentric) with a `size-20 rounded-md bg-surface shadow-card` tile carrying the plan's Hugeicons mark in `text-accent-text` and a `rounded-full bg-surface shadow-soft` pill with the plan's price line; the `h3` and one `text-sm text-text-secondary` line sit in the shell's footer (`flex-1 px-3 pt-4 pb-3`). Every odd-indexed card flips at every width: the copy takes `order-first pt-3 pb-4` and sits above the panel, so the cards alternate in the three-up row and in the stacked column, and the flipped panel stays flush with the shell's bottom inset. The grid spans the container, so the cards line up with the heading and the copy above them.
- `.sky-band` is white at both edges with a sky between. Its stops are in `rem` from the top (`surface` at 0, `wash-mid` at 9rem, a peak of `color-mix(in oklab, var(--color-wash-strong) 92%, var(--color-accent-bright))` at 24rem, `wash-mid` at 50rem, `surface` at 100%), so the deepest blue stays behind `$0` however tall the stacked cards make the band on a phone. `.sky-band::before` adds four white puffs on the edges, blurred by 16px.
- `.figure-sky` fills `$0` with cloud, the `.wordmark-sky` recipe: two white radial puffs over a `to bottom in oklab` gradient from `on-accent` at 18% through `wash-soft` at 60% to `wash-mid` at 92%, clipped to the glyphs with `background-clip: text`. It is `clamp(12.5rem, 20.8vw, 17.5rem)`, weight 500, line height `0.84`, tracking `-0.06em`, with `padding-inline: 0.085em 0.145em` so the painted box reaches past the `$` overhang and the tracked `0`. It stays real text, so screen readers and the copy see “$0”.

### Cards, tiles, chips, wells

- **Card**: `.card` (`flex flex-col` when the card needs a bottom slot). `.card` sets `border-radius: var(--radius-lg)`, `--color-surface`, and `shadows.card`; padding stays with the caller. No border. `.card` sits in the `.wash :is(.window, .card, .bg-surface) *` selector, so shadows inside a card on a wash stay neutral.
- **Icon tile**: `grid size-10 shrink-0 place-items-center rounded-sm bg-accent-soft text-accent-text` holding a `size-5` icon. The features timeline uses the round sky variant, `grid size-11 place-items-center rounded-full sky-tint text-accent-text shadow-soft`, joined by a `w-px bg-line` spine.
- **Chip**: `.chip` sets the xs radius, raised-surface fill, hair/inline padding, xs type, and `shadows.ring`, plus `text-wrap: balance`. Ink, weight, and font family stay with the caller.
- **Command chip**: `chip font-mono font-medium text-accent-text`; the “Automatic” chip is the same with `text-text-secondary`. Inside the tab panel the chip is `rounded-xs bg-accent-soft px-2 py-1 font-mono text-xs font-medium text-accent-text`.
- **Step pill**: `tabular inline-flex h-7 -rotate-2 items-center rounded-full sky-tint px-2.5 text-xs font-pill tracking-pill whitespace-nowrap text-accent-text shadow-soft`.
- **Hero pill link**: `inline-flex h-8 items-center gap-2 rounded-full bg-surface pr-3 pl-1.5 text-label whitespace-nowrap text-text-secondary shadow-soft`, pressing to `scale 0.97`, with a `size-5 rounded-full bg-accent-soft text-accent-text` badge holding a `Star size-3`, the label “Star PR Agent on GitHub”, and an `ArrowUpRight size-3.5 text-text-tertiary` because it leaves the site (`REPO_URL`, new tab).
- **Well** (a list inside a card): `divide-y divide-line rounded-md bg-surface-raised px-5 shadow-ring`.
- **Feature cue**: `inline-flex max-w-full items-center chip font-mono text-text-secondary`.

### CodeBlock and CopyButton

`site/components/code-block.tsx` is a `figure` with `rounded-md bg-surface-raised p-1.5 shadow-ring`. The `figcaption` is `pt-0.5 pr-0.5 pb-1.5 pl-2` with a `Terminal` icon, the label, and a ghost `CopyButton` whose `target` is `` `${label} snippet` ``, so two “Copy” buttons in one step read as “Copy Terminal snippet” and “Copy .env snippet” to a screen reader. The `pre` is `overflow-x-auto rounded-xs bg-surface p-4 text-label leading-body shadow-soft`. Highlighting is minimal and by hand: in `bash`, a `#` line is `block whitespace-pre-wrap text-text-tertiary` (comments may wrap) and every other line keeps its first word in `text-accent-text` and never wraps (the block scrolls instead); in `dotenv`, the key is `text-accent-text`, `=` is `text-text-tertiary`, the value `text-text-secondary`.

`site/components/copy-button.tsx` confirms with an icon swap and a label change, so the state never rests on colour alone:

```tsx
const icon = (
  <span className="swap size-4" aria-hidden="true">
    <span data-shown={!copied} className="grid place-items-center">
      <Copy className={iconAfter ? "size-4 text-text-tertiary" : "size-3.5"} />
    </span>
    <span data-shown={copied} className="grid place-items-center">
      <Check className={iconAfter ? "size-4 text-success" : "size-3.5 text-success"} />
    </span>
  </span>
);

<>
  <button type="button" onClick={copy} className={chassis}>
    {prefix}
    {iconAfter ? null : icon}
    <span className="grid">
      <span className={copied ? "invisible col-start-1 row-start-1" : "col-start-1 row-start-1"}>
        {label}
      </span>
      <span className={copied ? "col-start-1 row-start-1" : "invisible col-start-1 row-start-1"}>
        Copied
      </span>
    </span>
    {iconAfter ? icon : null}
  </button>
  <span role="status" className="sr-only">
    {copied ? "Copied to clipboard" : ""}
  </span>
</>;
```

Both labels occupy the same grid cell, so the button keeps the width of the longer one and the swap never shifts layout. The `role="status"` region beside the button repeats the confirmation for screen readers. State is a timestamp and resets 1600ms after the latest copy, so copying again restarts the window. A denied clipboard write is swallowed because the text stays visible and selectable beside the button. Chassis per variant: `ghost` is `btn btn-ghost h-7 gap-1.5 rounded-xs pr-2 pl-1.5 text-xs` (code blocks, icon side one step tighter), `primary` is `btn btn-primary btn-leading h-9 rounded-xs text-label` (the CTA command box), `secondary` is `btn btn-secondary btn-trailing` with `iconAfter`, or `btn btn-secondary px-3` when a `prefix` puts marks on the leading side too (the hero). `prefix` renders before the label.

### GitHub output primitives

`site/components/github-output/primitives.tsx` renders bot output the way GitHub’s light theme does, so the examples look like the real thing.

| Primitive   | Recipe                                                                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GhComment` | `styles.comment` on an `<article>` in a `.window` frame or `.commentInline`; header `styles.header` with `styles.avatar`, `styles.headerText`, and the `.botBadge` pill; the header paragraph uses `TruncatedText` |
| `GhTitle`   | `styles.title`: a markdown `##` heading as GitHub renders it                                                                                                                                                       |
| `GhNote`    | `styles.note` with `styles.noteLabel` and `styles.noteIcon`: a semantic accent rule, an `Info` icon, and the Note label                                                                                            |
| `GhCode`    | `styles.code`: raised well, compact pill padding, mono at meta size                                                                                                                                                |
| `GhLabel`   | `styles.label`: semibold ink                                                                                                                                                                                       |
| `GhKvTable` | `styles.table`: full-width border-collapse, `styles.kvRow`, `styles.kvKey`, `styles.kvValue`, no header row                                                                                                        |
| `GhDetails` | `.disclosure` on a `<details>` with `styles.detailsSummary` and `styles.detailsChevron`, whose `ChevronRight` rotates 90° on open                                                                                  |
| `GhPill`    | `styles.pill` plus `styles.toneSuccess`, `styles.toneDanger`, `styles.toneWarning`, `styles.toneNeutral`, or `styles.toneAccent`                                                                                   |
| `GhPre`     | `ScrollArea` (`as="pre"`, `axis="x"`) with `styles.pre`: mono at meta size, leading-mock, raised well                                                                                                              |

Pill tones use the matching semantic pairs: success, danger, warning, neutral, and accent. The four mocks (`review-summary.tsx`, `description-block.tsx`, `ask-reply.tsx`, `triage-report.tsx`) mirror the real renderers named in their doc comments; keep their structure in step with the output the bot actually posts.

### Window and wash

`.window` is the mock-up shell: `bg-surface`, `border-radius: var(--radius-md)`, `--shadow-float`, `will-change: transform`. `PrWindow` (`site/components/pr-window.tsx`) adds browser chrome: `border-b border-line bg-surface-raised px-3 py-2`, three `size-2.5 rounded-full bg-line` dots, and a URL pill `tabular min-w-0 flex-1 truncate rounded-xs bg-surface px-related py-hair text-center text-meta text-text-tertiary shadow-ring` rendered by `TruncatedText`. Its title paragraph balances (`text-balance`). The PR tabs are one `scrollbar-none scroll-hint flex overflow-x-auto` row of `shrink-0 whitespace-nowrap` items, so narrow screens scroll them instead of wrapping. The checks header is `flex flex-wrap` with `whitespace-nowrap` labels and `tabular` stats; check rows keep their labels `shrink-0 whitespace-nowrap` and truncate status text with `tabular min-w-0 truncate` in `TruncatedText`. `.scroll-hint` fades each end only while that end has more tabs past it (a scroll-driven mask; a fitting row has no fade). The baseline is `shadow-[inset_0_-1px_0_var(--color-line)]` rather than a border, so the active tab's `border-b-2` paints over it without a negative margin the scroll box would clip. The PR mock is `aria-hidden`; the real examples live in the use-cases tabs.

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

Every wash deepens towards the bottom, the way the skies around it do. `.wash-clouds::after` paints six white radial puffs, banked along the bottom edge on both sides and unequal in size, over `inset: -20%` blurred by 12px. It is `z-index: -1` inside the wash’s isolated stacking context, so it stays under every child: the tab media well, the pricing panels, and the triage mock are `wash wash-clouds`, the CTA word pill is a bare `wash`.

`.sky-tint` is the pale fill for small marks on white: `to bottom in oklab` from `surface` at 0% through `wash-soft` at 45% to `wash-mid` at 100%. Eyebrows, step pills, feature step tiles, and the hero word pill use it. It joins the wash ink rule (`.wash *, .sky-tint *`), so the hero pill’s avatar casts a blue shadow on it. Every wash is `pointer-events: none` texture over a real container; children position themselves with `absolute` insets or normal flow.

### Use-cases tabs

`site/components/use-cases.tsx` is the section the maintainer cares most about. The strip and the panel share one shell, so the strip reads as the top of the card rather than a separate control.

- Shell: `tabs-shell mt-10 sm:mt-12` (`--shadow-card`, `bg-surface-raised`, 8px padding).
- Strip: `role="tablist"` in `grid grid-cols-2 gap-1 sm:grid-cols-4`. Selected tab is `btn tabs-tab h-11 bg-surface text-ui text-text shadow-soft`, the same depth as the panel below it; the rest are `btn btn-ghost tabs-tab h-11 text-ui font-normal`. Roving `tabIndex` (`0` on the selected tab, `-1` elsewhere) with ArrowLeft, ArrowRight, Home, and End handled on the list.
- Panel: `tabs-panel grid gap-1.5 lg:h-[39rem] lg:grid-cols-[minmax(0,9fr)_minmax(0,11fr)] lg:overflow-hidden`. The height is fixed at `lg` so switching tabs never moves the page.
- Copy column: `flex flex-col p-5 sm:p-8 lg:p-10`, plus `motion-safe:animate-panel-in` after a pointer pick. Each pointer pick remounts that column so the keyframe plays again; arrowing through the strip does not. It holds the command chip, the `h3`, the description, a `divide-y divide-line` bullet list, and a `mt-auto pt-8` button so the CTA sits on the same baseline in every tab.
- Preview: `wash wash-clouds tabs-media p-4 sm:p-6 lg:p-8`, then a frame at `h-[24rem] [mask-image:linear-gradient(to_bottom,black_78%,transparent_100%)] sm:h-[27rem] lg:absolute lg:inset-8 lg:h-auto`. At `lg` the preview is taken out of flow, so its content can never stretch the row. Inside it, `role="region"` with `aria-label="{tab} example output"` and `tabIndex={0}` is `scrollbar-none h-full overflow-y-auto overscroll-contain rounded-md focus-visible:outline-offset-[-3px]`: long outputs scroll behind the bottom fade with no visible scrollbar.
- Every panel is rendered and toggled with `hidden`, so each keeps its scroll position and the DOM order matches the strip.

### Commands bento

`site/components/capabilities.tsx` lays five of the six capabilities out (`docs-only` stays in `CAPABILITIES` for the markdown page) as `ul mt-10 grid gap-4 sm:mt-12 sm:grid-cols-2 lg:grid-cols-3`. Copy comes only from `CAPABILITIES` in `content.ts`; the file owns arrangement.

- **Review and verify “loop” card** (`sm:row-span-2`): a `grid grid-cols-[2.5rem_minmax(0,1fr)] gap-x-4`. A dashed `Rail` (an `absolute left-0 w-10` span with an SVG `line` at `x=20.5`, `strokeDasharray="3 3"`, `text-line`) runs from under the review tile through an 18px info dot (`size-4.5 rounded-full bg-accent-solid text-on-accent` with `Info size-3.5`) beside the 12px subtext “Then, after every push” (`text-xs text-text-tertiary`, both in an `h-20` row), then behind the verify tile, where a `viewBox="0 0 56 160"` path `M20.5 0V126a16 16 0 0 0 16 16H52` bends with a 16px corner into the verify copy. The tiles sit at `relative z-10` so the rail passes behind them. A wrapper span takes the insets because an absolutely positioned SVG keeps its intrinsic height instead of stretching.
- **Describe and ask cards**: the plain `.card p-6` recipe with an icon tile top-left and a command chip top-right.
- **Triage card** (`sm:col-span-2`): `md:grid-cols-2 md:gap-8`, copy on the left and a small verdict mock on the right, `wash wash-clouds flex items-center rounded-md p-4 sm:p-5` around a `.window rounded-sm` (the padding exceeds the wash radius, so the window steps down a size) with a `PR Agent Triage` header and four `GhPill` verdicts (`success`, `accent`, `neutral`, `warning`). It is `aria-hidden` decoration and stays vertically centred.

### Comparison matrix

`site/components/alternatives.tsx` renders `COMPARISON_CRITERIA` against `ALTERNATIVE_ROWS` twice:

- From `md`, a table in `relative hidden overflow-hidden card md:block`: `relative w-full table-fixed`, the criteria column at `CRITERIA_COLUMN_PERCENT` (26%) set inline, and brand mark `size-6` over a `text-label font-medium` name in each header. One `aria-hidden` span behind the table, `pointer-events-none absolute inset-y-0 bg-linear-to-b/oklab from-wash-soft to-wash-mid`, washes the PR Agent column top to bottom; its inline `left` and `width` come from `CRITERIA_COLUMN_PERCENT` and the column’s index, so it follows the column if the tools are reordered. The cells carry no fill of their own.
- Below `md`, one card per criterion (`card px-5 pt-5 pb-2`) with `min-h-12` rows, `size-4.5` marks, and the product row in `font-medium text-text` while the others are `text-text-secondary`, so the comparison stays two columns wide on a phone. The PR Agent row is the same wash as a `-mx-3 rounded-sm px-3` band (`bg-linear-to-b/oklab from-wash-soft to-wash-mid`).

Marks always pair an icon with text: “yes” is `Check size-4.5 text-accent-text` with a `sr-only` “Yes”; “partial” is `Minus size-3.5` with a visible “Partial” in `text-xs text-text-secondary`; “no” is `X size-4 text-text-tertiary` with a `sr-only` “No”. The markdown page uses `comparisonMarkLabel` for the same three states.

### FAQ

`site/components/faq.tsx` uses native `<details name="faq">` so only one answer is open at a time, with the first open by default. Each item is `disclosure group border-b border-line last:border-b-0` inside a `card px-5 sm:px-6`. The summary is `group/summary flex items-center justify-between gap-6 py-5 text-ui font-medium text-text` with the `h3` inside it; the marker is removed and a `size-8 rounded-full text-text-tertiary` circle carries a `Plus disclosure-icon size-4` that rotates to a cross and gains `group-open:bg-surface-raised group-open:text-text`; hovering the question darkens the icon with `group-hover/summary:text-text`. Answers are `max-w-[52ch] pb-5 text-ui leading-body text-text-secondary`.

### Header and mobile menu

`site/components/header.tsx`: a 64px bar (`container-x flex h-16 items-center justify-between gap-4`) inside `.site-header sticky top-0 z-40`. The wrapper is the sticky box, not the `<header>`, so the bar is not confined to a 64px parent. The sentinel stays outside that wrapper. The bar holds the logo (`size-7 rounded-sm outline-none`) and product name (`TruncatedText` with `min-w-0 truncate text-ui font-semibold tracking-[-0.01em]`), a `hidden md:flex` nav of ghost buttons, the theme toggle, a ghost GitHub link from `sm`, the primary “Deploy” button, and a `md:hidden` menu button whose icon is a `.swap`. The toggle comes before the GitHub link on desktop and before “Deploy” on a phone. `.site-header` is an inline-size container. Below `23.5rem` the bar cannot hold the name beside the toggle, so `.header-theme` hides and `.menu-theme` shows the same toggle in the menu, above the GitHub well. Nav links are `.nav-link` (`padding-inline: 0.75rem`); below `49.9375rem` that padding is `0.5rem`, which gives the name more room. At the `48rem` breakpoint where the inline nav appears the name can still truncate, and `TruncatedText` sets its `title` only while cut. Nav hrefs are absolute hashes (`/#features`) so the same header works from the 404 page. The bar is transparent until it sticks (see [Layout](#layout)); in dark it keeps a sky-blue hairline (`shadow-header-edge`) at rest. While the menu is open the button becomes a raised 36px tile (`aria-expanded:bg-surface aria-expanded:text-text aria-expanded:shadow-soft`) showing the `X`.

The mobile menu floats. `.menu-panel` is a fixed card at `inset: 4.5rem 0.75rem auto` (72px from the top, 12px from the sides, under the 64px header), `padding: 0.5rem`, `--radius-lg`, `bg-overlay`, `--shadow-menu`, `z-index: 50`. Rows are `.menu-row` (48px, 10px radius, 16px, `font-heading`, `-0.01em`, `ChevronRight size-4 text-text-tertiary` on the right; hover and focus fill `overlay-hover`). A `mx-3 my-1.5 h-px bg-line` divider separates them from `.menu-well`, the 44px GitHub link on `overlay-well` with `--shadow-well`. `.menu-scrim` sits outside the `<header>` from 64px down to the bottom edge, blurs the page by 2px, and closes the menu when clicked. Both animate as described in [Motion](#motion). While the menu is open, `.toolbar-fade` and `.toolbar-edge` (`md:hidden`) mount beside `.menu-scrim`, outside `header`, `.menu-scrim`, and `.menu-panel`, and unmount when the menu closes. The fade sits at `z-index: 31`, behind the header (`z-index: 32`), so it never veils the bar. The sample sits at `z-index: 33`, 12px tall from `top: -7px`, so only 5px stays on screen and Safari can read it. The landing page passes `edgeBase="wash"` so both read `--color-toolbar-edge-wash`, and the 404 omits it so both read `--color-toolbar-edge`. While open, `main` and the footer are `inert`, Tab is trapped in the header and the menu, Escape closes and returns focus to the menu button, and growing past `md` closes it. Anchors still land 100px down because the menu closes without an exit when a link is followed.

### Footer and wordmark

`site/components/footer.tsx` is `sky-fold`, the deep half of the sky fold. On the landing page it continues the closing banner’s sky with no divider; on the 404 it starts the sky from white itself (see [Hero and CTA banner](#hero-and-cta-banner) for the recipe). It holds one grid, `grid grid-cols-2 gap-x-6 gap-y-8 sm:grid-cols-3 lg:grid-cols-[minmax(0,4fr)_minmax(0,2fr)_minmax(0,2fr)_minmax(0,3fr)] lg:gap-12`: the brand column (logo, product name, and a `max-w-md text-sm` blurb that narrows to `lg:max-w-xs`) spans the full width below `lg`, then `Product`, `For agents`, and `Documentation`. On a phone `Product` and `For agents` sit side by side and `Documentation` runs below them at full width (`col-span-2 sm:col-span-1`), because its titles are the longest. The source order matches the visual order at every width, so keyboard focus never jumps back up. Headings are `text-sm font-medium text-text`; each list is `mt-2 flex flex-col` of links at `inline-flex min-h-8 items-center rounded-xs text-sm text-text-secondary transition-colors duration-150 hover:text-text`, and agent file links add `font-mono text-label`. Every link sits on the pale end of the sky, where `text-secondary` keeps its contrast.

The legal bar sits on the deep end, `mt-24 sm:mt-28` below the columns, behind a `border-t border-on-accent/40` hairline, all in `text-label text-on-accent`: the copyright line, the legal links (License, GitHub, `llms.txt`, and the followable text credit “Featured on UsefulShelf”), a `h-4 w-px bg-on-accent/40` divider, and the social marks from `SOCIAL_LINKS` (GitHub at `REPO_URL`, X at `X_URL`, LinkedIn at `LINKEDIN_URL`, all in `site/lib/site.ts`). Legal links are `hit-area rounded-xs focus-visible:outline-on-accent hover:underline`. Each social mark is a bare `size-5 lg:size-4.5` icon in a `grid size-6 place-items-center rounded-xs transition-opacity duration-150 focus-visible:outline-on-accent hover:opacity-75` link with an `aria-label` and a matching `title`, opening in a new tab; no tile sits behind it. The focus ring turns white here because the `focus` blue disappears on the deep end. From `lg` the bar is one row (copyright, then the links pushed right with `lg:ml-auto`, the divider, and the marks, moved there with `lg:order-last`); below it the marks sit beside the copyright line and the links wrap onto their own row.

White text on the deep end measures about 2:1, under the 4.5:1 the rest of the page keeps. The maintainer approved that trade for the legal bar only; do not extend white text to anything else on the sky, and do not darken the sky under it without asking.

The wordmark is the page’s closing note:

```css
.wordmark-clip {
  --wordmark-size: clamp(4.5rem, 17.5vw, 14rem);
  --wordmark-cap-top: 0.135em;
  --wordmark-cap-height: 0.73em;
  height: calc(var(--wordmark-size) * 0.6);
  overflow: hidden;
  pointer-events: none;
  user-select: none;
}
.wordmark-sky {
  translate: -0.04em -0.125em;
  font-size: var(--wordmark-size);
  font-weight: 500;
  line-height: 1;
  letter-spacing: -0.05em;
  white-space: nowrap;
  color: transparent;
  background-clip: text;
}
```

The metrics are measured, not guessed: with Allo 500 at `line-height: 1`, cap tops sit 0.135em below the line box and caps are 0.73em tall (canvas `TextMetrics`). The clip is 0.6em tall and the word is lifted 0.125em, so the box starts just above the caps and shows most of them, cut a little above the baseline, so the word reads as rising from the fold. The fill is cloud on the deep end of the sky fold: two white (`on-accent`) radial puffs over a `to bottom in oklab` gradient from `on-accent` at 20% through `wash-soft` at 55% to `wash-strong` at 85%, all clipped to the glyphs with `background-clip: text`. The word is shifted `-0.04em` sideways because the trailing `-0.05em` letter-spacing and the final “t” push its ink right of the box centre. It is `aria-hidden`; the product name is already in the footer above it.

### Hero and CTA banner

The hero (`site/components/hero.tsx`) is a `sky-rise` section holding one centred column, `container-x flex flex-col items-center pt-10 text-center sm:pt-16`, in three staggered `motion-safe:animate-rise` groups: the star-the-repo pill link and the `h1`, then the support paragraph, the two buttons and the `HERO_CTA_NOTE` line, then the window stage. The `h1` keeps the brand in a `sr-only` span and splits the tagline around `HERO_HEADING_PILL`: the lead, the word in a `word-pill sky-tint shadow-soft` pill with the same avatar and `max-sm:` recipe as the CTA banner, then the tail, all flowing inline from `sm` so base `text-wrap: balance` picks the line breaks. On a phone the pill becomes its own line and the heading reads “Every pull request gets a / reviewer / you host”. The support line is `mt-6 max-w-155`. The buttons sit in `mt-8 grid w-full gap-3 sm:flex sm:w-auto sm:justify-center`, so they stack full width on a phone. The primary button (“Deploy yourself”) links to `#usage`; the secondary one (“Copy prompt”) is a `CopyButton` fronted by three provider marks that copies `renderSetupPrompt()` from `site/lib/agentResources.ts`: what PR Agent is, every machine-readable URL from the resource registry, the repository, and the job the assistant is asked to do. The stage is `relative mt-14 h-95 w-full text-left sm:h-110 lg:h-125`, with the `PrWindow` at `absolute inset-x-0 top-0 mx-auto max-w-220`. The stage is shorter than the window, so the section’s `overflow: clip` cuts the window and `.sky-rise::after` fades the cut into the sheet. `text-left` stops the column’s centring from leaking into the mock.

`.sky-rise` is pulled up under the transparent header (`margin-top: -4rem; padding-top: 4rem`), so the sky starts at the sheet’s top edge:

```css
.sky-rise {
  position: relative;
  isolation: isolate;
  overflow: clip;
  margin-top: -4rem;
  padding-top: 4rem;
  background: linear-gradient(
    to bottom in oklab,
    var(--color-wash-strong) 0%,
    var(--color-wash-mid) 34%,
    var(--color-wash-soft) 60%,
    var(--color-surface) 89%
  );
}
```

`.sky-rise::before` paints six white (`on-accent` at 65% to 90%) puffs, two banks high in the corners and two lower on the edges, blurred by 14px. `.sky-rise::after` is a 150px fade at the bottom edge from transparent through `surface` at 80% to `surface`, painted over the window.

The CTA banner (`site/components/cta-banner.tsx`) is the first half of the sky fold, a full-bleed `sky-fold-lead pt-18 pb-10 text-center sm:pt-28 sm:pb-16` band inside the sheet with a `container-x` inside it, no rounded corners and no shadow. It holds exactly three things: the heading, one `max-w-[46ch]` sentence, and the clone command box. Do not add anything to it.

The heading sets the word “reviewer” in a word pill: `word-pill wash overflow-visible shadow-soft`, holding a `word-pill-avatar bg-surface shadow-soft` circle with `/logo.png` and the word in `self-baseline`. `.word-pill` is an `inline-flex` rounded-full pill rotated `-2deg`, coloured `accent-text`, with every size in `em` (`0.09em` padding, `0.42em` on the right, a `1em` avatar holding a `0.625em` logo), so it scales with the fluid heading. `.wash` gives it the wash gradient; `overflow-visible` lets the avatar’s shadow out. The word is the pill’s baseline, so the pill sits on the heading’s baseline. Below `sm` the pill becomes its own line (`max-sm:mx-auto max-sm:my-2.5 max-sm:flex max-sm:w-fit`), so the heading reads “Run the / reviewer / yourself” in three centred lines.

The command box is `mx-auto mt-7 flex max-w-full flex-col gap-1.5 rounded-md bg-surface p-1.5 shadow-card sm:mt-8 sm:w-fit sm:flex-row sm:items-center sm:gap-2`. On a phone the command runs full width and fades out on the right (`mask-r-from-80%`) instead of ending in an ellipsis, and the primary `CopyButton` stretches full width below it inside a `grid` wrapper. From `sm` it is one row again, the `code` is `sm:truncate` with its `title`, and the button sits beside it.

The sky fold is one sky split across two elements, because the banner lives in `<main>` and the footer follows it:

```css
.sky-fold-lead {
  background: linear-gradient(
    to bottom in oklab,
    var(--color-surface) 0%,
    var(--color-wash-soft) 60%,
    var(--color-wash-mid) 100%
  );
}
.sky-fold {
  --sky-fold-top: var(--color-surface);
  background: linear-gradient(
    to top in oklab,
    var(--color-accent-bright) 0rem,
    color-mix(in oklab, var(--color-accent-bright) 55%, var(--color-wash-strong)) 9rem,
    var(--color-wash-strong) 19rem,
    var(--color-wash-mid) 31rem,
    var(--sky-fold-top) 100%
  );
}
.sky-fold-continued {
  --sky-fold-top: var(--color-wash-mid);
}
```

The banner ends on `wash-mid` and the footer picks it up there: the landing page renders `<Footer continuesSky />`, which adds `sky-fold-continued`. The footer’s stops are measured in `rem` from its bottom edge, so the legal bar and the wordmark always land on the deep end and the link columns on the pale end, however tall the columns grow on a phone. Without the banner above it (the 404) the footer renders plain `<Footer />` and ramps up from white instead. `.sky-fold::before` adds a loose bank of six white puffs (`on-accent` at 55% to 85%) across the middle, behind the link columns, blurred by 16px. `.sky-fold::after` adds two blurred white cloud puffs (`on-accent` at 80% and 75%) low in the corners. Both sit under every child.

### 404

`site/components/not-found.tsx` reuses `Header`, `Eyebrow`, the button pair, a `divide-y divide-line card px-5 sm:px-6` list of `AGENT_RESOURCES`, and `Footer`. The markdown twin is `renderNotFoundMarkdown` in `site/lib/pageMarkdown.ts`.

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

The 1.5 stroke matches Allo at 400–500, so an icon beside a label reads as the same ink. Every icon is decorative and hidden from assistive tech; the text beside it carries the meaning. Exported names: `ChevronRight`, `ArrowUpRight`, `Plus`, `Minus`, `Check`, `Copy`, `Menu`, `X`, `Sun`, `Moon`, `GitHubMark`, `XMark` (the X logo; `X` is the close icon), `LinkedInMark`, `Terminal`, `Server`, `PullRequest`, `Scan`, `Comment`, `Gauge`, `Eye`, `Document`, `Question`, `Refresh`, `Wrench`, `Feather`, `Wallet`, `Shield`, `CheckCircle`, `XCircle`, `Info`. Add a new one by importing the glyph and calling `fromGlyph` from `site/components/icon.tsx`, in the above-the-fold module or the below-fold module. Never paste a hand-drawn UI icon. Usual sizes: `size-5` in tiles, `size-4` in buttons, `size-3.5` in chips and small labels.

The only hand-drawn SVGs on the page are illustration, not icons: the dashed rails in the commands bento.

### Competitor marks

`site/components/brand-logos.tsx` holds CodeRabbit, Greptile, Cursor, and Macroscope, each taken from the company’s own brand kit (`coderabbit.ai/press-kit`, `greptile.com/design`, `cursor.com/brand`, `macroscope.com/brand-kit`) and reduced to bare geometry filled with `currentColor`, so a mark takes the text colour of the surface it sits on instead of shipping a palette. They are `aria-hidden` because the product name always sits next to them. `BrandLogo` switches on `AlternativeId` from `content.ts`; PR Agent keeps its full-colour raster `/logo.png` at `rounded-xs outline-none`. Adding a tool to `ALTERNATIVE_ROWS` forces a mark here and a column in every criterion.

### Provider marks

`site/components/provider-logos.tsx` holds OpenAI, Claude, Gemini, DeepSeek, Grok, and Moonshot AI from thesvg.org (`https://thesvg.org/icons/<slug>/mono.svg`, or `light.svg`/`default.svg` when the catalogue has no mono variant; the Gemini sparkle is the mask shape of its colour file). Each is reduced to `currentColor` geometry with `role="img"` and an `aria-label`, because here the mark is the content. Every mark component also carries that name as `label`, which the strip uses as its React key; every factory-made component is named `Mark`, so `Mark.name` would collide. Every viewBox is a square centred on the mark’s ink, measured with `getBBox` in a headless browser, so all six share one box and one optical centre; the heavy Grok slash gets a slightly larger box and the thin DeepSeek whale a slightly smaller one so they read the same size as the rest. The strip (`site/components/providers.tsx`) renders them at `size-6` in `text-text-tertiary` with `gap-x-9 gap-y-4`, flat, monochrome, with no tile behind them, followed by “and more”. The hero’s copy-prompt button reuses `OpenAiMark`, `ClaudeMark`, and `GeminiMark` at `size-3.5`. To add a provider: fetch the mark, measure its ink, generate the centred square viewBox, keep the fill `currentColor`.

## Content and voice

- AI agents must not edit the main site's human-facing copy without explicit user approval under `AGENTS.md` (Non-negotiables and Public documentation). This includes components, shared constants, metadata, and the landing page's markdown twin. Propose the exact wording and stop until the user approves it. A behaviour change, review finding, or docs rule does not grant permission, and an approval does not authorize future rewrites. Preserve the tone and wording; propose only factual corrections needed for current feature parity.
- README, `docs/`, and agent-facing documentation, including `site/lib/llmsKnowledge.ts` and generated `site/public/llms.txt`, stay current with development without separate copy approval. Do not use these updates to change shared constants or helpers that alter the main site's human-facing wording.
- Once approved, change page copy in `site/lib/content.ts`, which is shared by the HTML sections, the markdown page (`site/lib/pageMarkdown.ts`), and `renderLlmsTxt` in `site/lib/llmsKnowledge.ts`. Change the constant, never the JSX, and check `site/public/llms.txt` still equals `renderLlmsTxt()` after a build.
- Machine-readable URLs come from `site/lib/agentResources.ts`; the footer, 404, head links, sitemap, and OpenAPI all read that list.
- Operator voice. Speak to the reader as “you”: “Your GitHub credentials and AI keys stay in your account.”
- Sentence case for every heading, tab, button, and table header.
- Short sentences. No puffery, no chatbot filler. If a sentence could sit in another product’s page unchanged, cut it.
- No em dashes in site copy. Use a full stop, a comma, or a colon. En dashes only for ranges (`P0–P2`), the ellipsis character for elided arguments (`/ask …`), middle dots for inline lists (`Your servers · your keys`), and curly quotes when quoting.
- Real product words, not marketing ones: `/review`, `/describe`, `/ask`, `/triage`, `FEATURE_*`, “pull request”, “GitHub App”.
- Competitor claims stay factual and come from each product’s public pages. A hosted reviewer with a self-host tier counts as “partial” for the ownership rows. Do not add a criterion you cannot source.
- The public docs rules in `AGENTS.md` (Public documentation) apply to the site as well. Update `llmsKnowledge.ts` and regenerate `site/public/llms.txt` in the same PR as relevant README and docs changes. If the human page also needs a factual correction, propose its exact wording and wait for explicit user approval without blocking the documentation updates.

## Do and don’t

Learned over the design session. Treat these as review criteria for any site change.

**Do**

- Keep changes literal and minimal. When asked to change one thing, change that thing.
- Restore rather than reinterpret. If something the maintainer liked is lost, put it back as it was.
- Keep copy short. One sentence where one sentence works.
- Keep small marks small: the loop card’s info dot is 18px and its label is 12px subtext.
- Fix heights that would otherwise move: the tab panel is `lg:h-[39rem]`, the preview frame `h-[24rem] sm:h-[27rem]`, and the loop card rows `h-10` and `h-20`, so nothing shifts between tabs or states.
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

   `bun run --cwd site build` builds the client with Vite and Rolldown, builds the SSR bundle used only for prerendering, writes static HTML for every public route (with a real `404.html`), emits machine-readable files and `llms.txt`, and checks the failing Brotli budgets. `check` runs both strict TypeScript 7 projects; `lint` and `fmt:check` use oxlint and oxfmt. `test` runs Bun tests under `site/test/`. Use `SITE_RENDERER=react-dom bun run --cwd site build` for the comparison renderer; `bun run --cwd site build:compare` measures both builds from the same commit and `bun run --cwd site replay` drives cold entry, warm navigation, and interactions with Playwright. React Doctor can scan the preview URL (`bunx react-doctor scan "$PREVIEW_URL" --trace-out interaction.json.gz`). The `emitLlmsTxt` plugin fails when `site/public/llms.txt` differs from `renderLlmsTxt()`. Include regenerated agent documentation in the same commit without separate approval, and check it equals `renderLlmsTxt()`. Generation does not authorize changes to the main site's human-facing source wording.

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
   | `shadow-var`               | a direct `var(--shadow-*)` read inside component code instead of `shadows.*`                                              |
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
   | `html-lang`                | the prerender template or `index.html` missing `lang="en"`                                                                |
   | `stack-pins`               | a required Redact-stack version drifted, Tailwind installed, workspaces set, or Bun canary unpinned                       |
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

| Path                                  | Owns                                                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `site/app/globals.css`                | Fonts, `:root` primitives and semantic tokens, radii, shadows, motion, base layer, global surface/sky recipes      |
| `site/app/routes/__root.tsx`          | TanStack Router root route, skip link, `.page-frame`, and client robots, canonical, and `og:url` sync              |
| `site/app/routes/index.tsx`           | Landing route, section order, route loader, Suspense boundaries, `edgeBase="wash"` on `Header`                     |
| `site/app/router.tsx`                 | Router and QueryClient setup, preload settings, browser and memory routers                                         |
| `site/app/entry-client.tsx`           | Client hydration, analytics start                                                                                  |
| `site/app/entry-server.tsx`           | Prerender renderer (`renderToString`) for every public route                                                       |
| `site/app/start-analytics.ts`         | Vercel Web Analytics and sampled `web-vitals/attribution` reporting                                                |
| `site/components/section.tsx`         | `Section`, `SectionHeading`, `SectionTitle`, `Eyebrow` (StyleX)                                                    |
| `site/components/truncated-text.tsx`  | `TruncatedText`: sets a title only while a label is actually cut                                                   |
| `site/components/button.tsx`          | `Button`, `ButtonLink` over the global `.btn` classes                                                              |
| `site/components/icons.tsx`           | Every UI icon (Hugeicons)                                                                                          |
| `site/components/header.tsx`          | Sticky header, transparent until it sticks, floating mobile menu, scrim, and `.toolbar-edge`                       |
| `site/components/theme-toggle.tsx`    | The light and dark switch                                                                                          |
| `site/components/hero.tsx`            | Hero copy, word pill, staggered entrance, window stage under the hero sky                                          |
| `site/components/pr-window.tsx`       | The decorative pull request window                                                                                 |
| `site/components/providers.tsx`       | Provider strip                                                                                                     |
| `site/components/provider-logos.tsx`  | Model provider marks                                                                                               |
| `site/components/features.tsx`        | “How it works” timeline                                                                                            |
| `site/components/use-cases.tsx`       | Output example tabs                                                                                                |
| `site/components/capabilities.tsx`    | Commands bento, loop card, triage card                                                                             |
| `site/components/pricing.tsx`         | Pricing sky band, cloud `$0` figure, and three shell cards                                                         |
| `site/components/alternatives.tsx`    | Comparison table and cards                                                                                         |
| `site/components/brand-logos.tsx`     | Competitor marks                                                                                                   |
| `site/components/faq.tsx`             | Native accordion                                                                                                   |
| `site/components/quickstart.tsx`      | Installation steps                                                                                                 |
| `site/components/code-block.tsx`      | `CodeBlock`                                                                                                        |
| `site/components/copy-button.tsx`     | `CopyButton`                                                                                                       |
| `site/components/cta-banner.tsx`      | Closing banner on the sky fold, word pill, clone command                                                           |
| `site/components/footer.tsx`          | Footer columns, legal bar with social marks, wordmark, on the sky fold                                             |
| `site/components/not-found.tsx`       | 404 page                                                                                                           |
| `site/components/github-output/*.tsx` | GitHub-styled primitives and the four output mocks                                                                 |
| `site/styles/shadows.stylex.ts`       | StyleX shadow constants (the only component-side reader of shadow primitives)                                      |
| `site/styles/shared.ts`               | Shared StyleX helpers (scroll margin, sr-only, truncate)                                                           |
| `site/lib/content.ts`                 | Every line of page copy                                                                                            |
| `site/lib/queries.ts`                 | One `queryOptions` definition per resource; route loader reads the same definitions                                |
| `site/lib/analytics.ts`               | Web-vitals sampling, route/release attribution, and Vercel `track()` calls                                         |
| `site/lib/agentResources.ts`          | Every machine-readable URL                                                                                         |
| `site/lib/pageMarkdown.ts`            | Markdown twin of the page and the 404                                                                              |
| `site/lib/llmsKnowledge.ts`           | `renderLlmsTxt` and the agent profile                                                                              |
| `site/lib/theme.ts`                   | Storage key, `theme-color` values, and the inline theme script                                                     |
| `site/scripts/prerender.mjs`          | Static HTML renderer for `/` and `/404.html`, with head metadata, font preload, theme script, and analytics        |
| `site/scripts/generate-static.mjs`    | Machine-readable static files and `llms.txt` emission                                                              |
| `site/scripts/check-budgets.mjs`      | Brotli budgets (cold entry 150 kB, route startup 50 kB, first-view CSS 20 kB)                                      |
| `site/scripts/build-compare.mjs`      | Same-commit Redact vs React DOM byte and timing comparison                                                         |
| `site/scripts/replay.mjs`             | Playwright replay of cold entry, warm navigation, and interactions                                                 |
| `site/api/*.ts`                       | Vercel functions for `/`, markdown negotiation, `/index.md`, `/llms`, `/llms/json`, `/mcp`, and not-found recovery |
| `site/vercel.json`                    | Build/install commands, rewrites, and response headers                                                             |
| `site/assets/logo-source.png`         | Source of the two accent blues and the social card logo                                                            |
| `site/scripts/generate-og-image.mjs`  | Social card, hand-mirrored tokens and hero layout                                                                  |
| `site/scripts/subset-site-fonts.py`   | Subset Allo and Geist Mono `woff2` from the TTF masters                                                            |
| `site/assets/fonts/`                  | Allo and Geist Mono variable `ttf` for the social card, plus licences                                              |
| `site/public/fonts/`                  | Subset Allo and Geist Mono `woff2` plus licences                                                                   |
