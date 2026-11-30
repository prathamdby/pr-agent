import { transformSync } from "@babel/core";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("babel emit", () => {
  it("rewrites relative TypeScript imports and drops type-only imports", () => {
    const result = transformSync(
      [
        'import type { Foo } from "./types.ts";',
        'import { bar } from "./bar.ts";',
        "export const value = bar;",
        "",
      ].join("\n"),
      {
        filename: path.join(process.cwd(), "src/probe.ts"),
        configFile: path.join(process.cwd(), "babel.config.js"),
        babelrc: false,
        sourceMaps: true,
      },
    );
    expect(result?.code).toContain('from "./bar.js"');
    expect(result?.code).not.toContain("./types");
    expect(result?.code).not.toContain("import type");
    expect(result?.map).toBeTruthy();
  });
});
