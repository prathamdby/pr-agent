import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USAGE =
  "Usage: npm run gen:migration -- [--no-transaction] <snake_slug>  (lowercase letters, digits, underscores)";

export function parseGenMigrationArgs(argv) {
  let noTransaction = false;
  let slug = null;

  for (const arg of argv) {
    if (arg === "--no-transaction") {
      if (noTransaction) {
        return { ok: false, error: `Duplicate --no-transaction flag.\n${USAGE}` };
      }
      noTransaction = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}\n${USAGE}` };
    }
    if (slug !== null) {
      return { ok: false, error: `Unexpected extra argument: ${arg}\n${USAGE}` };
    }
    slug = arg;
  }

  if (slug === null || !/^[a-z][a-z0-9_]*$/.test(slug)) {
    return { ok: false, error: USAGE };
  }

  return { ok: true, slug, noTransaction };
}

export function generateMigration(argv, options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const migrationsDir = options.migrationsDir ?? path.join(rootDir, "migrations");

  const parsed = parseGenMigrationArgs(argv);
  if (!parsed.ok) {
    return parsed;
  }

  const sqlFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql"));
  const numbers = sqlFiles
    .map((f) => f.match(/^(\d{3,})_/)?.[1])
    .filter(Boolean)
    .map(Number)
    .toSorted((a, b) => a - b);

  for (let i = 0; i < numbers.length; i += 1) {
    if (numbers[i] !== i + 1) {
      return {
        ok: false,
        error: `Migration numbering has a gap at ${String(i + 1).padStart(3, "0")}; fix it before minting.`,
      };
    }
  }

  const nextNum = numbers.length === 0 ? 1 : numbers[numbers.length - 1] + 1;
  const next = String(nextNum).padStart(3, "0");
  const fileName = `${next}_${parsed.slug}.sql`;
  const outPath = path.join(migrationsDir, fileName);

  for (const f of sqlFiles) {
    if (f.endsWith(`_${parsed.slug}.sql`)) {
      return { ok: false, error: `Duplicate slug: ${f} already uses it.` };
    }
  }

  const content = parsed.noTransaction
    ? `-- migration: no-transaction\n-- ${next}_${parsed.slug}\n`
    : `-- ${next}_${parsed.slug}\n`;

  try {
    fs.writeFileSync(outPath, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      return {
        ok: false,
        error: `Collision: ${path.relative(rootDir, outPath)} already exists.`,
      };
    }
    throw error;
  }

  return {
    ok: true,
    fileName,
    filePath: outPath,
    relativePath: path.relative(rootDir, outPath),
    noTransaction: parsed.noTransaction,
  };
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const result = generateMigration(process.argv.slice(2));
  if (!result.ok) {
    console.error(result.error);
    process.exit(1);
  }
  const mode = result.noTransaction ? "no-transaction SQL" : "bare SQL";
  console.log(`Wrote ${result.relativePath} (${mode}).`);
}
