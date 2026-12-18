# PR Agent Design System

This file describes how the landing page in `site/` looks and why, so a later change keeps the same design. It is the reference for tokens, class recipes, and the rules behind them. Read it before touching `site/app/globals.css`, anything under `site/components/`, or the copy in `site/lib/content.ts`.

The page is a TanStack Start app (React 19, Tailwind v4). Tailwind’s stock palette is switched off, so every colour utility on the page comes from the semantic tokens in `site/app/globals.css`. Everything below is copied from the real files. When a file and this document disagree, fix one of them in the same PR, subject to the site-copy permission gate below.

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

The page is editorial and product-led: paper, ink, one royal blue, and the pull request itself as the picture. Hold these traits whatever section you add:

- **The diff is the picture.** The opening shows one change twice: the lines you pushed on the left and the review PR Agent posts on the right, at the same scale, split by a royal seam. Lines 148–152 are marked in both views. Further down, real GitHub output stands in for illustration.
- **Paper and rules.** The page is full-bleed paper with no backdrop, sheet, or clouds. Structure comes from a 12-column grid, a strong rule that opens every section, and hairlines between rows. Cards are rare; lists are divided, not boxed.
- **Type carries the weight.** Allo at display sizes with tight tracking. Headlines sit left, large, and close to the content they name. Commands and paths are set in Geist Mono.
- **One blue, used as ink and as a field.** Royal `#1e69e9` is sampled from the logo (`site/assets/logo-source.png`). Royal colours the hero word, commands, prices, and the giant `$0`, and fills the closing band edge to edge. Everything else is ink on paper.
- **Scale changes once midway.** Pricing opens on a `$0` set at the largest size on the page, then the page returns to its reading size until the royal band closes it.
- **Two themes, one switch.** Light and dark share every component. `:root[data-theme="dark"]` re-points the primitives and nothing else changes. The royal band stays royal in both.

## House rules

These rules are followed without exception. They are grouped the way the site applies them, each with the class or token that implements it.

### User interface

- Depth is rare. Rules do the structural work; only objects that stand for something outside the page (mock windows, code, the menu) take a shadow, and every shadow starts with a 1px ring.
- Align optically. `.btn` uses `line-height: 1` with `items-center` so icon and label share one optical centre; bullets sit at `mt-inline size-1.5`, not on the line box centre.
- A button with an icon on one side takes less padding on that side: `.btn-trailing` and `.btn-leading`.
- Raster images carry a 1px, 8% outline so a light image still has an edge. The logo, which already has an edge, opts out with `outline-none`.
- Icon stroke matches text weight: Hugeicons stroke-rounded at `strokeWidth={1.5}` beside Allo at 400–540.
- No eyebrows, badges, tilted pills, glows, card trios, or numbered `01/02` labels. A section is named by its headline.

### Animation

- The hero rise is the one load animation: three groups at 0ms, 60ms, and 120ms (`motion-safe:animate-rise`). Every other section is still until the reader acts.
- A tab panel picked with the pointer plays `panel-in`; arrowing through the tabs switches instantly, because keyboard-driven actions should not animate.
- The mobile menu opens in 180ms and closes in 120ms on `var(--ease-out-quart)`, from the menu button’s corner. Following a menu link closes it with no exit (`data-instant="true"`).
- Exits are quicker than entrances. A hidden `.swap` child finishes at `scale: 0.92` and `opacity: 0` in 160ms; the shown child takes 200ms.
- Name the transition properties. Never `transition: all`.
- Every `.btn` presses to `scale: 0.97` in 80ms and releases in 220ms on `cubic-bezier(0.2, 0.8, 0.2, 1)`.
- Themes crossfade through `document.startViewTransition` in 200ms; the toggle is drawn live (`view-transition-name: theme-toggle`).
- Hover feedback is instant: colour and background hovers run 150ms.
- All motion goes away under `prefers-reduced-motion: reduce`.

### Typography

- Only `woff2`, self-hosted: `/fonts/Allo-Variable.woff2` and `/fonts/GeistMono-Variable.woff2`.
- `.tabular` on counters, prices, line numbers, and step labels.
- Long text stays at 60–75 characters per line: `max-w-measure` (`--container-measure`, 58ch).
- `text-wrap: balance` on headings; `text-wrap: pretty` on paragraphs. Both set in `@layer base`.
- Smart punctuation: curly quotes, en dashes for ranges (`P0–P2`, `lines 148–152`), the ellipsis character (`/ask …`), middle dots as separators. No em dashes anywhere.

### Colours

- Components use semantic tokens only, never primitives. `--palette-*` is read only inside `@theme`.
- Tokens are named by purpose (`surface-raised`, `text-tertiary`, `line-strong`), not by hue.
- `accent` is reserved for the brand blue. Status colours have their own tokens and always pair with a sign or a label.
- Contrast is measured against the real background in both themes. Light `text-tertiary` (`#687286`) reads 4.8:1 on `surface` and 4.5:1 on `surface-raised`; dark `text-tertiary` (`#8390a6`) reads 5.9:1 on `surface`. White on the royal band reads 4.9:1.
- Dark is a second set of values for the same primitives behind one switch. Components never branch on the theme and carry no `dark:` overrides.

### Accessibility

- Native elements first: `<button>`, `<a>`, `<details name="faq">`, `<table>`, `<dl>`, `<ol>`.
- `:focus-visible`, not `:focus`: `outline: 2px solid var(--color-focus); outline-offset: 2px`. On the royal band `.band` turns the ring white. A `.window` on the band keeps the royal ink ring, because it sits on `surface`.
- The theme toggle is a `role="group"` named “Theme” holding two `aria-pressed` buttons.
- While the mobile menu is open, `main` and the footer are `inert`, Tab cycles inside the header and the menu, and Escape returns focus to the menu button.
- The example tabs use a roving `tabindex` (`0` on the selected tab, `-1` elsewhere) and answer Arrow keys in both directions, Home, and End.
- Hit areas are at least 24px: `.btn` is 44px, header buttons 36px, tabs 56px, footer links `min-h-8`. Small text links take `.hit-area`.
- Every `<img>` has `alt`. The logo beside the product name uses `alt=""`.
- The opening pair is `aria-hidden` illustration; the tabbed examples carry the same output as real content.
- Never colour alone: diff lines carry `+` and `−`, comparison marks pair an icon with text.
- The skip link is the first focusable element in `<body>`.

### Layout

- `html { scroll-padding-top: 80px }` clears the 64px sticky header. Anchor targets add `scroll-mt-page-sm` (20px).
- Every responsive grid declares `grid-cols-1` at its base, so a long unbreakable line (the clone command, a code row) can never widen the page.
- Group spacing is at least twice item spacing.

### Writing

- Buttons lead with a verb: “Deploy yourself”, “Copy prompt”, “Open an issue”, “Copy command”.
- Confirmations say what happened: “Copied to clipboard”.
- Sentence case everywhere, including headings, tab labels, and table headers.
- Address the reader as “you”.

## Typography

### Fonts

| Token         | Value                           | Purpose                                      |
| ------------- | ------------------------------- | -------------------------------------------- |
| `--font-sans` | `"Allo"` then system sans       | Every word on the page; the brand typeface   |
| `--font-mono` | `"Geist Mono"` then system mono | Code, commands, file paths, and line numbers |

### Type sizes

| Token            | Value                              | Purpose                                                 |
| ---------------- | ---------------------------------- | ------------------------------------------------------- |
| `--text-badge`   | `0.625rem`                         | 10px. The bot badge and counters inside mock chrome     |
| `--text-meta`    | `0.6875rem`                        | 11px. Meta lines, inline code, pills, and pre in mocks  |
| `--text-label`   | `0.8125rem`                        | 13px. Small print, compact controls, code, line numbers |
| `--text-ui`      | `0.9375rem`                        | 15px. Row copy, answers, menu links, the brand name     |
| `--text-lead`    | `1.0625rem`                        | 17px. Row titles and section descriptions from `sm`     |
| `--text-hero`    | `clamp(2.75rem, 7.4vw, 7.25rem)`   | The hero headline and the closing band headline         |
| `--text-section` | `clamp(2.125rem, 4.6vw, 4rem)`     | Every section headline and the 404 headline             |
| `--text-step`    | `clamp(1.375rem, 2.2vw, 1.875rem)` | Step, plan, and example titles; command names           |
| `--text-figure`  | `clamp(9rem, 26vw, 22rem)`         | The `$0` and `404` figures                              |

### Type scale

| Token                   | Value                   | Purpose                                    |
| ----------------------- | ----------------------- | ------------------------------------------ |
| `--font-weight-display` | `470` light, `450` dark | `font-display`. Hero, section, and figures |
| `--font-weight-title`   | `520`                   | `font-title`. Step and row titles, brand   |
| `--font-weight-heading` | `540`                   | `font-heading`. Questions and row headings |
| `--tracking-display`    | `-0.045em`              | Display type tightens as it grows          |
| `--tracking-title`      | `-0.015em`              | Step and row titles                        |
| `--leading-display`     | `0.94`                  | Hero lines nearly touch                    |
| `--leading-figure`      | `0.82`                  | Figures fill their line box                |
| `--leading-section`     | `1.02`                  | Section headlines                          |
| `--leading-support`     | `1.5` (+0.05 dark)      | The hero support paragraph                 |
| `--leading-description` | `1.55` (+0.05 dark)     | Section descriptions                       |
| `--leading-body`        | `1.6` (+0.05 dark)      | Running text                               |
| `--leading-mock`        | `1.65` (+0.05 dark)     | Text inside the GitHub mocks               |
| `--container-measure`   | `58ch`                  | `max-w-measure`. Descriptions and answers  |

### Recipes

| Role             | Recipe                                                                              |
| ---------------- | ----------------------------------------------------------------------------------- |
| Hero headline    | `text-hero leading-display font-display tracking-display text-text`                 |
| Section headline | `text-section leading-section font-display tracking-display text-text`              |
| Figure           | `tabular text-figure leading-figure font-display tracking-display text-accent-text` |
| Step title       | `text-step leading-tight font-title tracking-title text-text`                       |
| Step label       | `tabular font-mono text-label text-text-tertiary`                                   |
| Hero support     | `max-w-measure text-lead leading-support text-text-secondary sm:text-xl`            |
| Description      | `max-w-measure text-base leading-description text-text-secondary sm:text-lead`      |
| Running text     | `text-ui leading-body text-text-secondary`                                          |
| Muted detail     | `text-ui leading-body text-text-tertiary`                                           |
| Cue              | `mt-related font-mono text-label text-accent-text`                                  |

The `SectionHeadline` component in `site/components/section.tsx` is the only owner of the section headline recipe.

## Colour

### Primitives

Raw values live in `:root` and are read only by `@theme`. Light values first, dark in brackets.

- Paper `#ffffff` (`#0b111c`), raised paper `#f5f7fa` (`#121a27`), hover paper `#eef1f5` (`#1a2334`).
- Rule `#e4e7ec` (`#1f2a3b`), strong rule `#c9d0da` (`#33415a`).
- Ink `#0d1320` (`#e9eef6`), secondary ink `#475266` (`#a7b2c4`), tertiary ink `#687286` (`#8390a6`).
- Royal `#1e69e9`, hover `#2a74f0`, press `#1a5dd0`, royal ink `#1858cc` (`#7ab8ff`), royal tint `#eef5ff` (`#12213a`).
- Green `#1a7f37` (`#4aca6a`) on `#e6f6eb` (`#0f2a19`), red `#c9262f` (`#ff7b72`) on `#ffecea` (`#2c1a1f`), amber `#9a6700` (`#e0a93a`) on `#fff1cf` (`#2b2312`).

### Semantic tokens

| Token                    | Value             | Purpose                                                              |
| ------------------------ | ----------------- | -------------------------------------------------------------------- |
| `--color-bg`             | paper             | The page ground                                                      |
| `--color-surface`        | paper             | Mock windows, code, and objects on the page                          |
| `--color-surface-raised` | raised paper      | Mock chrome, code captions, the selected tab                         |
| `--color-surface-hover`  | hover paper       | Hover fill for ghost controls and the theme thumb                    |
| `--color-line`           | rule              | Hairlines between rows and around objects                            |
| `--color-line-strong`    | strong rule       | The rule that opens a section, secondary button edges                |
| `--color-overlay`        | white or raised   | The mobile menu card                                                 |
| `--color-overlay-hover`  | hover paper       | Hovered and focused menu rows                                        |
| `--color-scrim`          | ink at 24% or 60% | The layer under the mobile menu                                      |
| `--color-text`           | ink               | Headlines and primary text                                           |
| `--color-text-secondary` | secondary ink     | Descriptions and running text                                        |
| `--color-text-tertiary`  | tertiary ink      | Small print, line numbers, muted detail                              |
| `--color-accent-solid`   | royal             | Primary buttons, bullets, the seam, the reviewed-lines marker        |
| `--color-accent-hover`   | royal hover       | Primary button hover                                                 |
| `--color-accent-press`   | royal press       | Primary button press                                                 |
| `--color-accent-text`    | royal ink         | The hero word, commands, prices, figures, mock links, the “Yes” mark |
| `--color-accent-soft`    | royal tint        | The PR Agent comparison column, accent pills                         |
| `--color-on-accent`      | white             | Text and icons on royal                                              |
| `--color-band`           | royal             | The closing band, royal in both themes                               |
| `--color-success`        | green             | Added lines, passing checks, “Fixed”                                 |
| `--color-success-soft`   | green tint        | Added-line and success-pill fill                                     |
| `--color-danger`         | red               | Removed lines, failing checks, P1                                    |
| `--color-danger-soft`    | red tint          | Removed-line and danger-pill fill                                    |
| `--color-warning`        | amber             | “Dismissed”                                                          |
| `--color-warning-soft`   | amber tint        | Warning-pill fill                                                    |
| `--color-focus`          | royal ink         | The focus ring (white on `.band`, outside a `.window`)               |

## Themes

A script in the head (`site/lib/theme.ts`) sets `data-theme` before first paint, from `localStorage` or else the system preference, and keeps `theme-color` in step (`#ffffff` light, `#0b111c` dark). `:root[data-theme="dark"]` re-points primitives, raises `--shadow-weight` to 4 so drops read on a dark ground, adds `--leading-air`, and takes 20 off body and display weights. Nothing else changes.

## Radii

| Token         | Value  | Purpose                                 |
| ------------- | ------ | --------------------------------------- |
| `--radius-xs` | `4px`  | Tags, inline code, small pills in mocks |
| `--radius-sm` | `6px`  | Buttons, tabs, inner mock frames        |
| `--radius-md` | `10px` | Mock windows, code figures, menu rows   |
| `--radius-lg` | `14px` | The mobile menu card                    |

## Depth

Shadow ink is a bare channel triple, `--shadow-ink`, so every layer sets its own alpha; `--shadow-weight` scales the drops per theme. Apply shadows through `shadow-*` utilities or `@apply`, never `var(--shadow-*)`.

| Token             | Value                         | Purpose                                                |
| ----------------- | ----------------------------- | ------------------------------------------------------ |
| `--shadow-ring`   | 1px ring at 8%                | Inner mock frames, the selected tab, the examples well |
| `--shadow-soft`   | ring plus a 2px drop          | Inline mock comments                                   |
| `--shadow-window` | ring plus 4px and 32px drops  | `.window`: mock windows, code, the command box         |
| `--shadow-menu`   | ring plus 16px and 48px drops | The mobile menu card                                   |

## Motion

| Token                | Value                                       | Purpose                             |
| -------------------- | ------------------------------------------- | ----------------------------------- |
| `--ease-out-quart`   | `cubic-bezier(0.23, 1, 0.32, 1)`            | Entrances and state changes         |
| `--animate-rise`     | `rise 520ms var(--ease-out-quart) both`     | The hero’s three groups             |
| `--animate-panel-in` | `panel-in 200ms var(--ease-out-quart) both` | A tab panel picked with the pointer |

Reduced motion zeroes every transition listed in the `prefers-reduced-motion: reduce` block of `globals.css`, removes the press scale and the chevron slide, and turns smooth scrolling off. Keyframe entrances use the `motion-safe:` variant.

## Spacing

Spacing primitives (`--space-1` to `--space-32`, a 4px grid) are read only by `@theme`. Components use the semantic tokens; `scripts/check-site-design.mjs` rejects any other spacing value.

| Token                   | Value | Purpose                                                |
| ----------------------- | ----- | ------------------------------------------------------ |
| `--spacing-hair`        | 4px   | Label-to-value pairs and toggle chrome                 |
| `--spacing-inline`      | 8px   | Icon-to-label pairs, button gaps, tight subtext        |
| `--spacing-related`     | 12px  | Related siblings, heading-to-description, compact rows |
| `--spacing-group`       | 16px  | Within a group, default control padding                |
| `--spacing-cluster`     | 24px  | Between sibling groups, row padding, grid gaps         |
| `--spacing-block`       | 32px  | Between major blocks, description-to-action            |
| `--spacing-region`      | 48px  | Headline to body, wide column splits                   |
| `--spacing-inset-xs`    | 8px   | A shell framing a nested panel                         |
| `--spacing-inset-sm`    | 16px  | Insets inside mock windows and code                    |
| `--spacing-inset-md`    | 24px  | Standard inset                                         |
| `--spacing-inset-xl`    | 40px  | The inline comment’s indent in the diff                |
| `--spacing-page-sm`     | 20px  | Phone gutter and anchor scroll margin                  |
| `--spacing-page-md`     | 32px  | Tablet gutter                                          |
| `--spacing-page-lg`     | 48px  | Desktop gutter                                         |
| `--spacing-section-sm`  | 64px  | Phone section rhythm and the header height             |
| `--spacing-section-md`  | 80px  | Tablet section rhythm and root scroll padding          |
| `--spacing-section-lg`  | 96px  | Desktop section rhythm                                 |
| `--spacing-section-xl`  | 112px | The sticky FAQ column offset                           |
| `--spacing-section-2xl` | 128px | The closing band from `lg`                             |

## Layout

`.container-x` caps content at 82rem with a 20, 32, and 48px gutter. Inside it, sections use a 12-column grid from `lg`. The usual split is a 7-column headline and a 4-column description at columns 9–12, bottom-aligned; lists put a label in columns 1–2 or 1–3, a title in the next 5, and detail in the last 4 or 5. Below `lg` everything stacks in source order.

## Components

### Buttons

`.btn` is the chassis: 44px tall, `--radius-sm`, 15px, weight 500, `line-height: 1`. Variants add colour.

| Class            | Fill and ink                                    | Hover (`@media (hover: hover)`)        |
| ---------------- | ----------------------------------------------- | -------------------------------------- |
| `.btn-primary`   | `accent-solid` on `on-accent`                   | `accent-hover`; pressed `accent-press` |
| `.btn-secondary` | `surface` with an inset `line-strong` edge      | `surface-hover`                        |
| `.btn-ghost`     | transparent on `text-secondary`                 | `surface-hover`, ink `text`            |
| `.btn-trailing`  | less padding after, chevron slides 2px on hover |                                        |
| `.btn-leading`   | less padding before                             |                                        |

`Button` and `ButtonLink` in `site/components/button.tsx` compose those classes. `CopyButton` keeps its width while the label swaps to “Copied”, and repeats the confirmation in a sibling `role="status"` region.

### Section and headline

`Section` renders the band (`py-section-sm sm:py-section-md lg:py-section-lg`), the anchored container, and the strong opening rule (`border-t border-line-strong pt-block sm:pt-region`). `SectionHeadline` owns the `h2`. `SectionHeading` places the headline in columns 1–7 and an optional description and action in columns 9–12.

### Opening pair

`site/components/review-pair.tsx` is one `.window` split in two. The left pane, “Files changed”, is a diff of `src/webhooks/intake.ts`: old and new line numbers, a sign column, added lines on `success-soft`, removed lines on `danger-soft`, and a 4px `accent-solid` marker on new lines 148–152, the lines under review. An inline PR Agent comment sits under line 152. The right pane, “Conversation”, holds `ReviewSummaryMock compact`, whose P1 finding names the same lines, and a checks box where the PR Agent Review check fails. A 2px `accent-solid` seam divides the panes: vertical from `lg`, horizontal on a phone.

### Ruled lists

Steps, commands, plans, questions, and install steps are ordered lists with a `border-t border-line` top and `border-b border-line` rows. Rows use the 12-column grid from `lg` and `py-cluster` to `py-region` padding. Commands lead with the command in `text-step` mono royal.

### Examples

`site/components/use-cases.tsx`: a `role="tablist"` of commands (two by two on a phone, four across from `sm`, a column from `lg`) and four panels stacked in one grid cell. Inactive panels are `invisible`, so switching never changes the height. Each panel holds the title, description, a ruled bullet list, a docs link, and the matching GitHub mock in a `rounded-md bg-surface-raised p-inset-sm shadow-ring` well whose `h-112` region scrolls behind a bottom fade.

### Pricing

The `$0` figure takes columns 1–6 in the figure recipe; the headline and description sit at columns 8–12. Plans follow as ruled rows: title, detail, and the price line right-aligned in `accent-text`.

### Comparison

From `md`, a table in a horizontal `ScrollArea`, with the PR Agent column on `accent-soft` under a 2px `accent-solid` top edge. Below `md`, one ruled block per criterion with the PR Agent row on `accent-soft`.

### Closing band

`site/components/cta-banner.tsx`: `.band` full bleed, the headline in the hero recipe, one sentence, and the clone command in a `.window` box with a primary `CopyButton`. Nothing else.

### GitHub output primitives

`site/components/github-output/primitives.tsx` renders bot output the way GitHub does.

| Primitive   | Recipe                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `GhComment` | `overflow-hidden text-xs leading-mock text-text` in `window` or `rounded-sm bg-surface shadow-soft`    |
| `GhTitle`   | `border-b border-line pb-inline text-sm font-semibold text-text`                                       |
| `GhCode`    | `rounded-xs bg-surface-raised px-hair py-0 font-mono text-meta text-text`                              |
| `GhLabel`   | `font-semibold text-text`                                                                              |
| `GhPill`    | `inline-flex h-5 items-center gap-hair rounded-full px-inline text-meta font-medium whitespace-nowrap` |

The four mocks mirror the real renderers; keep their structure in step with what the bot posts.

### Header, menu, and footer

The header is opaque paper at all times and gains a hairline once it sticks. It holds the logo and name, text nav links, the theme toggle, a GitHub link from `sm`, the primary “Deploy”, and a menu button below `md`. The menu is a fixed card under the header with 48px rows, the toggle when the bar is too narrow, and a secondary GitHub button. The footer is paper: brand and blurb in columns 1–4, then Product, For agents, and Documentation, then a legal bar under a hairline.

### 404

`site/components/not-found.tsx`: the figure recipe for `404`, a strong rule, the headline and two buttons in columns 1–5, and the machine-readable files as ruled rows.

## Icons and marks

Every UI icon comes from `site/components/icons.tsx` (above the fold and the footer) or `site/components/icons-deferred.tsx` (below the fold), both wrapping `@hugeicons/react` stroke-rounded glyphs at `strokeWidth={1.5}`. Icons are decorative and `aria-hidden`; text carries the meaning. Never draw a UI icon by hand.

Competitor marks (`site/components/brand-logos.tsx`) come from each company’s brand kit, reduced to `currentColor`. Provider marks (`site/components/provider-logos.tsx`) come from thesvg.org, reduced to `currentColor`, each with `role="img"` and an `aria-label`, on a shared square viewBox centred on the ink. No tile sits behind any mark.

## Content and voice

- AI agents must not edit the main site's human-facing copy without explicit user approval under `AGENTS.md` (Non-negotiables and Public documentation). This includes components, shared constants, metadata, and the landing page's markdown twin. Propose the exact wording and stop until the user approves it. A behaviour change, review finding, or docs rule does not grant permission, and an approval does not authorize future rewrites.
- README, `docs/`, and agent-facing documentation, including `site/lib/llmsKnowledge.ts` and generated `site/public/llms.txt`, stay current with development without separate copy approval.
- Once approved, change page copy in `site/lib/content.ts`, which is shared by the HTML sections, the markdown page (`site/lib/pageMarkdown.ts`), and `renderLlmsTxt` in `site/lib/llmsKnowledge.ts`. Check `site/public/llms.txt` still equals `renderLlmsTxt()` after a build.
- Machine-readable URLs come from `site/lib/agentResources.ts`.
- Operator voice, sentence case, short sentences, no puffery, no em dashes. Real product words: `/review`, `/describe`, `/ask`, `/triage`, `FEATURE_*`, “pull request”, “GitHub App”.
- Competitor claims stay factual and come from each product’s public pages.
- Mock content (the diff, file paths, findings) is a labelled sample of real output shapes. Keep it consistent across the opening pair, the examples, and the triage verdicts.

## Do and don’t

**Do**

- Keep changes literal and minimal. When asked to change one thing, change that thing.
- Let rules and whitespace carry structure; reach for a shadow only for an object from outside the page.
- Reuse `Section`, `SectionHeading`, `SectionHeadline`, the `.btn` chassis, `.window`, `.band`, and the tokens.
- Fix heights that would otherwise move: the example panels share one grid cell and the mock region is `h-112`.
- Give every responsive grid `grid-cols-1` at its base.
- Hide native scrollbars and render the shared overlay bar on the page and on horizontal code and table scrollers (`DocumentScrollBar`, `ScrollArea`).

**Don’t**

- Add eyebrows, badges, tilted pills, glows, card trios, or `01/02` numbering.
- Reach for a primitive colour, a hex value, or a Tailwind stock colour in a component.
- Put a tile, card, or pill behind a logo.
- Use `transition: all`, or animate on page load outside the hero.
- Add a second theme mechanism, a `dark:` variant, or per-component colour overrides.
- Preserve complexity because it already exists.

## Verification

Run these before calling a site change done.

1. Repository gate:

   ```bash
   npm run check:code
   npm run check:site-design
   npm run site:build
   ```

   `check:site-design` (`scripts/check-site-design.mjs`, also in the CI `site` job) scans `site/app` and `site/components` and fails when a rule's count rises above `scripts/baselines/site-design-baseline.json`. Counts may only shrink. It checks raw colours, primitive reads, non-token spacing, `var(--shadow-*)`, arbitrary values, `transition-all`, unguarded hover, token documentation in this file, the Contents order, token table columns, recipes in recipe tables appearing verbatim in source, and role comments on `@theme` tokens. A red rule is a finding: fix the code rather than raise the baseline.

2. Screenshots at 1440, 820, and 390, in light and dark (set `localStorage.theme` to `"dark"` and reload). Start the dev server (`npm run site:dev`, port 3000), note its process id so you stop only what you started, then drive it with Playwright installed into a throwaway directory:

   ```bash
   work="$(mktemp -d)"
   npm --prefix "$work" install --silent playwright
   "$work/node_modules/.bin/playwright" install chromium
   NODE_PATH="$work/node_modules" node -e '
   const { chromium } = require("playwright");
   (async () => {
     const browser = await chromium.launch();
     for (const width of [1440, 820, 390]) {
       const page = await browser.newPage({ viewport: { width, height: 900 } });
       await page.goto("http://127.0.0.1:3000/", { waitUntil: "load" });
       await page.screenshot({ path: `/tmp/site-${width}.png`, fullPage: true });
       const overflow = await page.evaluate(
         () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
       );
       console.log(width, overflow === 0 ? "no horizontal overflow" : `overflow ${overflow}px`);
       await page.close();
     }
     await browser.close();
   })();
   '
   ```

3. `document.documentElement.scrollWidth <= document.documentElement.clientWidth` at every width. Any horizontal overflow is a bug, usually a grid without `grid-cols-1` or a code line missing a scroller.

4. Expected noise: `/_vercel/insights/script.js` returns 404 locally. Ignore that request and nothing else.

5. For copy changes, also read the markdown twin (`curl -H 'Accept: text/markdown' http://127.0.0.1:3000/`).

6. After a change to the hero, regenerate the social card with `npm run site:generate-og` and look at `site/public/og-image.png`.

## File map

| Path                                    | Owns                                                             |
| --------------------------------------- | ---------------------------------------------------------------- |
| `site/app/globals.css`                  | Fonts, primitives, semantic tokens, component classes, utilities |
| `site/app/__root.tsx`                   | Head metadata, theme script, font preload, skip link             |
| `site/app/index.tsx`                    | Section order                                                    |
| `site/components/section.tsx`           | `Section`, `SectionHeadline`, `SectionHeading`                   |
| `site/components/button.tsx`            | `Button`, `ButtonLink`                                           |
| `site/components/header.tsx`            | Sticky header, mobile menu, scrim                                |
| `site/components/theme-toggle.tsx`      | The light and dark switch                                        |
| `site/lib/theme.ts`                     | Storage key, `theme-color` values, the pre-paint theme script    |
| `site/components/hero.tsx`              | Hero headline, support, actions, staggered entrance              |
| `site/components/review-pair.tsx`       | The opening pair: diff, inline comment, review, and checks       |
| `site/components/providers.tsx`         | Provider strip                                                   |
| `site/components/provider-logos.tsx`    | Model provider marks                                             |
| `site/components/features.tsx`          | How it works, as ruled steps                                     |
| `site/components/use-cases.tsx`         | Example tabs and panels                                          |
| `site/components/capabilities.tsx`      | Commands ledger and triage verdict mock                          |
| `site/components/pricing.tsx`           | `$0` figure and plan rows                                        |
| `site/components/alternatives.tsx`      | Comparison table and phone list                                  |
| `site/components/brand-logos.tsx`       | Competitor marks                                                 |
| `site/components/faq.tsx`               | Native accordion                                                 |
| `site/components/quickstart.tsx`        | Installation steps                                               |
| `site/components/code-block.tsx`        | `CodeBlock`                                                      |
| `site/components/copy-button.tsx`       | `CopyButton`                                                     |
| `site/components/cta-banner.tsx`        | The royal closing band                                           |
| `site/components/footer.tsx`            | Footer columns and legal bar                                     |
| `site/components/not-found.tsx`         | 404 page                                                         |
| `site/components/github-output/*.tsx`   | GitHub-styled primitives and the four output mocks               |
| `site/components/deferred-sections.tsx` | Server-rendered islands that hydrate on intent or proximity      |
| `site/lib/content.ts`                   | Every line of page copy                                          |
| `site/lib/agentResources.ts`            | Every machine-readable URL                                       |
| `site/lib/pageMarkdown.ts`              | Markdown twin of the page and the 404                            |
| `site/lib/llmsKnowledge.ts`             | `renderLlmsTxt` and the agent profile                            |
| `site/scripts/generate-og-image.mjs`    | Social card, hand-mirrored tokens and hero layout                |
| `site/scripts/subset-site-fonts.py`     | Subset Allo and Geist Mono `woff2` from the TTF masters          |
| `site/assets/logo-source.png`           | Source of the two brand blues and the social card logo           |
