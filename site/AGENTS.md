# Landing site

This file covers `site/`. The root [AGENTS.md](../AGENTS.md) still applies, including the copy approval gate. `site/` is a standalone Bun package: run its commands with `bun run --cwd site <script>` from the repository root, and run the root checks with npm.

Read [DESIGN.md](DESIGN.md) before UI work. Build from the existing components and tokens: `Section`, `SectionHeading`, `SectionTitle`, `Eyebrow`, `Button`, `ButtonLink`, `CopyButton`, `.btn`, `.card`, `.chip`, `.window`, `.wash`, and the `:root` tokens in `app/globals.css`. Component styles live in StyleX (`site/components/**`, `site/styles/**`); global classes stay in `app/globals.css`. Import `.stylex` files by relative path without an extension.

The site stack is pinned in `site/package.json`: Vite 8.4.4 + Rolldown, React/ReactDOM 19.3.1, React Compiler 1.0.0 via `reactCompilerPreset`, TypeScript 7.1.2 strict, TanStack Router 1.171.0 + router-plugin 1.170.1, StyleX 0.19.2 extracted CSS, TanStack Redact 0.3.1 default, and Bun 1.5.0 stable with its built-in check, lint, and fmt commands over the TypeScript and oxlint/oxfmt configs; built-in lint evaluates the `typeAware` rules itself without `oxlint-tsgolint`. Keep standard React imports; the React DOM comparison build is `SITE_RENDERER=react-dom bun run --cwd site build`. Below-the-fold sections stay static HTML islands (`components/deferred-sections.tsx`, `lib/section-chunks.ts`, `lib/progressive-enhancements.ts`) using native controls and document-delegated enhancements. Production `/` loads no section chunk, and other routes prefetch chunks on link intent; the critical entry chunk is grouped in `vite.config.ts`. StyleX must stay on `runtimeInjection: false` with `useCSSLayers: true`. Never pass global class strings to `sx()`; use `cx("class", sx(style))`. StyleX drops `border` shorthands: use `borderWidth`, `borderStyle`, and `borderColor`; keep media conditions on properties, not top-level keys.

Before you add or change markup, a style, or client-side interaction under `site/`, run `DISABLE_TELEMETRY=1 npx -y modern-web-guidance@latest search "<2-5 word query>"`, then `retrieve` on a matching id. Do not run `install`, `uninstall`, or `update`. Do not copy the guide into this repo. If the CLI cannot run, say so and continue; do not invent a guide. A zero result is not a backlog. A guide does not override this file, `DESIGN.md`, or the copy gate in the root `AGENTS.md`.

## Tokens and recipes

- Name a token by purpose, not by hue or value, and keep existing names.
- No product words in token names.
- A token earns its place when its role repeats in two places or someone would change it site-wide.
- A one-off layout offset, a content value, math between tokens, and brand art stay plain values.
- A repeated recipe gets one owner: a StyleX style in `components/`/`styles/`, or a global class in `app/globals.css`. Callers keep their own padding, layout, and ink.
- When the same correction comes up twice, make it a token, a recipe, or a check rule instead of a note.

## Changing what renders

- An identical-value swap replaces a literal with a token that holds exactly that value. It needs no approval, but prove it with a 0 px screenshot diff.
- Any other visible change to a shipped section is the maintainer's call. Propose it with before and after screenshots and wait. Copy changes stay behind the root copy gate.
- Do not change human-facing wording (`lib/content.ts`, component copy, metadata, or the landing markdown twin) without explicit approval. Agent-facing `llmsKnowledge.ts` updates and `npm run gen:surfaces` regeneration of `lib/generatedRegistry.json` and `public/llms.txt` are allowed in the same change when facts change.

## Verify

1. `bun ci --cwd site`, `bun run --cwd site lint`, `bun run --cwd site fmt:check`, `bun run --cwd site check`, `bun run --cwd site build`, `bun run --cwd site test`, and `npm run check:site-design`.
2. Screenshots at 1440, 820, and 390, in light and dark, as DESIGN.md Verification describes. Check real 404 status/HTML, prerendered content with JavaScript disabled, and head metadata.
3. Never raise a baseline count to make a rule pass.
4. Prove a new rule fails on a planted violation before it lands. Do not commit the fixture.
5. The check reads source text. Verify contrast, behaviour, and runtime class names in the browser.
