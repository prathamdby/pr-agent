# Landing site

This file covers `site/`. The root [AGENTS.md](../AGENTS.md) still applies, including the copy approval gate. Run every `npm` command from the repository root.

Read [DESIGN.md](DESIGN.md) before UI work. Build from the existing components and tokens: `Section`, `SectionHeading`, `SectionTitle`, `Eyebrow`, `Button`, `ButtonLink`, `CopyButton`, `.btn`, `.card`, `.chip`, `.window`, `.wash`, and the `@theme` tokens in `app/globals.css`.

Before you add or change markup, a style, or client-side interaction under `site/`, run `DISABLE_TELEMETRY=1 npx -y modern-web-guidance@latest search "<2-5 word query>"`, then `retrieve` on a matching id. Do not run `install`, `uninstall`, or `update`. Do not copy the guide into this repo. If the CLI cannot run, say so and continue; do not invent a guide. A zero result is not a backlog. A guide does not override this file, `DESIGN.md`, or the copy gate in the root `AGENTS.md`.

## Tokens and recipes

- Name a token by purpose, not by hue or value, and keep existing names.
- No product words in token names.
- A token earns its place when its role repeats in two places or someone would change it site-wide.
- A one-off layout offset, a content value, math between tokens, and brand art stay plain values.
- A repeated class recipe gets one owner: a component in `components/` or a class in `@layer components`. Callers keep their own padding, layout, and ink.
- When the same correction comes up twice, make it a token, a recipe, or a check rule instead of a note.

## Changing what renders

- An identical-value swap replaces a literal with a token that holds exactly that value. It needs no approval, but prove it with a 0 px screenshot diff.
- Any other visible change to a shipped section is the maintainer's call. Propose it with before and after screenshots and wait. Copy changes stay behind the root copy gate.

## Verify

1. `npm run check:code`, `npm run check:site-design`, and `npm run site:build`.
2. Screenshots at 1440, 820, and 390, as DESIGN.md Verification describes.
3. Never raise a baseline count to make a rule pass.
4. Prove a new rule fails on a planted violation before it lands. Do not commit the fixture.
5. The check reads source text. Verify contrast, behaviour, and runtime class names in the browser.
