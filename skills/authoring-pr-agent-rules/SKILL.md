---
name: authoring-pr-agent-rules
description: >
  Use when seeding, refreshing, or rebuilding `.pr-agent/*.mdc` repo policy
  rules; when Code Mode, orchestrated review, leases, or loader caps change
  and rules must match current PR Agent; or when asked to author Cursor-style
  `.mdc` preference memory for this repo.
---

# Authoring `.pr-agent` repo policy rules

## When a rule earns its place

A rule earns a slot only when a careful reviewer of this repo would miss
the bug without it. Name the concrete module, constant, or test where the
bug shows. Generic TypeScript or Node advice never earns a slot.

Write the invariant a specialist can check with a literal
`searchWorkspace` and a focused `readWorkspaceFile` across the changed
files. Prefer tokens a literal grep can hit. Keep one concern per file so
the Bound judge can attach one footer.

Each rule cites the guard test or enforcing file that fails when the rule
is broken (`test/...` or `src/...`). A rule without one is prose.

## Scoping globs

Use tight globs on the directories where the bug lives. Reach for
`alwaysApply` only when the bug class is cross-cutting; it dilutes the
Bound judge, which defaults to no. Split a cross-cutting concern into
focused files instead of one broad blob.

## Modes

- **Seed**: inventory existing rules and gaps. Emit new files only. Zero
  new files is a valid result.
- **Refresh**: name the files before you write, then rebuild each one
  from current code. Keep the filename. Re-choose globs from code
  anchors. A refresh is a full rewrite, not a polish of the old
  sentences. Add no file unless a leftover seed gap clears the quality
  bar.

Do not mix modes in one pass.

## Do not

- Put a rule body in `AGENTS.md`, `CONVENTIONS.md`, a policy directory
  without the leading dot, one all-rules blob, or a duplicate file.
- Restate the loader, caps, frontmatter schema, path rules, or validation.
  `scripts/check-agent-context.mjs` owns them and fails on drift.
- Restate the investigation harness (execute cells, guest tools, marshal
  bounds) or other product internals. Product prompts own them.
- Write a sequential native-tool walkthrough. Review, ask, and
  verification read through execute cells.
- Pad slots for volume. Empty slots beat weak rules.

## Shape

Write each rule to `.pr-agent/<kebab-gotcha>.mdc` (leading dot). A rule
is one imperative instruction that names this repo's tokens, scoped by
the globs above.

<Good>
```markdown
---
globs:
  - "src/agent/runtime/**"
---

Feature harnesses call `createFeaturePiSession` → `createPiSession`. Do
not import `piSessionImpl.ts`. Guard: `test/architectureRules.test.ts`.

````
</Good>

<Bad>
```markdown
Always handle async errors properly and follow best practices.
````

</Bad>

## Ablation and bankruptcy

Promote any rule whose invariant can be enforced by `tsrs`, `oxlint`,
`scripts/check-domain-guards.mjs`, or `test/architectureRules.test.ts`, then
delete the `.mdc` file. Rules with broad globs (`src/**/*.ts`) pay token and
precision cost on every pull request and must periodically survive ablation:

1. Pick 1 to 3 broad-glob rules (such as `.pr-agent/settings-knobs.mdc`,
   `.pr-agent/structured-errors.mdc`, or `.pr-agent/module-layout.mdc`).
2. Run 3 representative tasks per rule (add a new config knob, wrap an external
   failure path, add a new module in an existing subsystem) twice: once with the
   `.mdc` file present and once with it removed.
3. Score whether removing the rule causes a missed defect that `npm run check`
   did not already catch.
4. Declare bankruptcy and delete the `.mdc` file if `npm run check` catches the
   defect on its own or if both runs score identically across all tasks.

## Finish

Seed: every emitted rule is new and clears the bar above. Refresh: every
named file is a full rewrite that still clears it.
