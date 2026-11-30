import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const prod = process.argv.includes("--prod");
const dirFlag = process.argv.indexOf("--dir");
const root =
  dirFlag !== -1 && process.argv[dirFlag + 1]
    ? path.resolve(process.argv[dirFlag + 1])
    : process.cwd();

const lockPath = path.join(root, "package-lock.json");
const packagePath = path.join(root, "package.json");
const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const packages = lock.packages;

function resolveKey(from, name) {
  let cursor = from;
  for (;;) {
    const candidate = cursor ? `${cursor}/node_modules/${name}` : `node_modules/${name}`;
    if (packages[candidate]) return candidate;
    if (!cursor) return null;
    const index = cursor.lastIndexOf("/node_modules/");
    cursor = index === -1 ? "" : cursor.slice(0, index);
  }
}

const keep = new Set([""]);
const queue = [];
const rootEntry = packages[""];
const roots = {
  ...rootEntry.dependencies,
  ...(prod ? {} : rootEntry.devDependencies),
  ...rootEntry.optionalDependencies,
};
for (const name of Object.keys(roots)) {
  const key = resolveKey("", name);
  if (key) queue.push(key);
}
while (queue.length > 0) {
  const key = queue.pop();
  if (keep.has(key)) continue;
  keep.add(key);
  const entry = packages[key];
  if (!entry || entry.link) continue;
  const deps = { ...entry.dependencies, ...entry.optionalDependencies };
  for (const name of Object.keys(deps)) {
    const next = resolveKey(key, name);
    if (next && !keep.has(next)) queue.push(next);
  }
}
for (const key of Object.keys(packages)) {
  if (!keep.has(key)) delete packages[key];
}
delete packages[""].workspaces;
if (prod) delete packages[""].devDependencies;
writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

const manifest = JSON.parse(readFileSync(packagePath, "utf8"));
delete manifest.workspaces;
if (prod) delete manifest.devDependencies;
writeFileSync(packagePath, `${JSON.stringify(manifest, null, 2)}\n`);
