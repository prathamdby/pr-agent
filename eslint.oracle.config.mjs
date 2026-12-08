import { createRequire, registerHooks } from "node:module";
import oracles from "@tanstack/eslint-plugin-oracles";

const require = createRequire(import.meta.url);
const requireOracles = createRequire(require.resolve("@tanstack/oracles/package.json"));
const compiler = requireOracles.resolve("typescript-for-tanstack-oracles");
const compilerPeer = /\/node_modules\/(?:@typescript-eslint|ts-api-utils)\//;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      specifier === "typescript" && compilerPeer.test(context.parentURL ?? "")
        ? compiler
        : specifier,
      context,
    );
  },
});
const { default: parser } = await import("@typescript-eslint/parser").finally(() =>
  hooks.deregister(),
);

export default [
  oracles.configs.recommended,
  oracles.configs.production,
  { files: ["oracles/**/*.ts", "src/**/*.ts"], languageOptions: { parser } },
];
