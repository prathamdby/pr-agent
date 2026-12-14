import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(BENCH_DIR, "..", "..");
const BASELINE_PATH = join(BENCH_DIR, "baseline.sha256");

const { prepareLocalPrWorkspace } = await import(
  join(REPO_ROOT, "src/prWorkspace/localPrWorkspace.ts")
);
const { createPinnedRepositoryReader, createWritableRepositoryReader, gitGrepWorkspace } =
  await import(join(REPO_ROOT, "src/prWorkspace/repositoryReader.ts"));
const { createCachedPrDiffIndex } = await import(
  join(REPO_ROOT, "src/prWorkspace/reviewDiffIndex.ts")
);
const { buildWorkspaceTools } = await import(
  join(REPO_ROOT, "src/agent/tools/workspaceToolset.ts")
);

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function sha256Json(value) {
  const payload = JSON.stringify(canonicalize(value));
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function summarizeMs(times) {
  const sorted = times.toSorted((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const q1 = sorted[Math.floor(sorted.length * 0.25)];
  const q3 = sorted[Math.floor(sorted.length * 0.75)];
  return {
    median,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    iqr: q3 - q1,
  };
}

function gitSync(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function createTimedRepo(root) {
  const bareDir = join(root, "timed-bare.git");
  const workDir = join(root, "timed-work");
  execFileSync("git", ["init", "--bare", bareDir], { stdio: "ignore" });
  execFileSync("git", ["init", workDir], { stdio: "ignore" });
  gitSync(workDir, ["config", "user.email", "bench@example.com"]);
  gitSync(workDir, ["config", "user.name", "Bench"]);

  const numDirs = 80;
  const filesPerDir = 50;
  for (let d = 0; d < numDirs; d += 1) {
    const dir = join(workDir, `src/pkg_${String(d).padStart(2, "0")}`);
    await mkdir(dir, { recursive: true });
    await Promise.all(
      Array.from({ length: filesPerDir }, (_, f) => {
        const id = d * filesPerDir + f;
        const lines = [
          `export interface Config_${id} { readonly enabled: boolean; readonly retries: number; }`,
          `export function handleRequest_${id}(cfg: Config_${id}): number {`,
          `  if (!cfg.enabled) return 0;`,
          `  return cfg.retries + ${id};`,
          `}`,
          d === 65 && f === 37
            ? `export const RARE_TOKEN = "pr_agent_target_token";`
            : `export const tag_${id} = "normal";`,
          d % 20 === 0 && f === 10
            ? `export const audit_${id} = "shared_audit_marker alpha_term beta_term";`
            : `export const routine_${id} = "module_${id}";`,
          d === 40 && f === 10
            ? `export const quad_${id} = "gamma_term delta_term alpha_term beta_term";`
            : ``,
        ].join("\n");
        return writeFile(join(dir, `module_${String(f).padStart(2, "0")}.ts`), `${lines}\n`);
      }),
    );
  }
  await mkdir(join(workDir, ".github/workflows"), { recursive: true });
  await writeFile(
    join(workDir, ".github/workflows/ci.yml"),
    "name: CI\non: [push]\nenv:\n  TOKEN: pr_agent_target_token\n",
  );
  await writeFile(
    join(workDir, ".env.example"),
    "SECRET_TOKEN=pr_agent_target_token\nalpha_term=1\nbeta_term=2\n",
  );
  await writeFile(
    join(workDir, ".npmrc"),
    "//registry.npmjs.org/:_authToken=pr_agent_target_token\n",
  );
  await writeFile(
    join(workDir, "package.json"),
    `${JSON.stringify({ name: "demo", version: "1.0.0", description: "pr_agent_target_token" })}\n`,
  );

  gitSync(workDir, ["add", "."]);
  gitSync(workDir, ["commit", "-m", "initial commit"]);
  const headSha = gitSync(workDir, ["rev-parse", "HEAD"]).trim();
  gitSync(workDir, ["push", bareDir, "HEAD:refs/pull/1/head"]);
  gitSync(workDir, ["push", bareDir, "HEAD:refs/heads/main"]);
  return { bareDir, headSha };
}

async function runTimedSuite(workspace, headSha) {
  const invTools = buildWorkspaceTools(workspace.reader, { headSha });
  const r1 = await invTools.executors.searchWorkspace({
    query: "pr_agent_target_token",
    maxResults: 20,
  });
  const r2 = await invTools.executors.searchWorkspace({
    query: "nonexistent_symbol_xyz_999",
    maxResults: 20,
  });
  const r3 = await invTools.executors.searchWorkspace({
    query: "alpha_term",
    terms: ["beta_term", "gamma_term", "delta_term"],
    maxResults: 20,
  });
  const verTools = buildWorkspaceTools({
    profile: "verification",
    reader: workspace.reader,
  });
  const r4 = await verTools.executors.searchWorkspace({
    query: "pr_agent_target_token",
    maxResults: 20,
  });
  const r5 = await verTools.executors.searchWorkspace({
    query: "nonexistent_symbol_xyz_999",
    maxResults: 20,
  });
  return { r1, r2, r3, r4, r5 };
}

async function runHeldOutSuite(root) {
  const bareDir = join(root, "heldout-bare.git");
  const workDir = join(root, "heldout-work");
  execFileSync("git", ["init", "--bare", bareDir], { stdio: "ignore" });
  execFileSync("git", ["init", workDir], { stdio: "ignore" });
  gitSync(workDir, ["config", "user.email", "bench@example.com"]);
  gitSync(workDir, ["config", "user.name", "Bench"]);

  const dirs = [
    "config",
    "certs",
    "nested",
    "sub",
    ".github/workflows",
    "src/special [1] (a)",
    "src/dir with spaces",
    "src/dash",
    "src/many",
    "src/ties",
    "src/bin",
  ];
  for (const dir of dirs) {
    await mkdir(join(workDir, dir), { recursive: true });
  }

  await writeFile(join(workDir, "config/.env"), "HOLD=heldout_needle_common\n");
  await writeFile(join(workDir, "config/.env.production"), "HOLD=heldout_needle_common\n");
  await writeFile(join(workDir, "certs/server.key"), "KEY=heldout_needle_common\n");
  await writeFile(join(workDir, "certs/ca.pem"), "PEM=heldout_needle_common\n");
  await writeFile(join(workDir, "nested/secrets.yaml"), "SECRET: heldout_needle_common\n");
  await writeFile(join(workDir, "sub/.npmrc"), "TOKEN=heldout_needle_common\n");
  await writeFile(
    join(workDir, ".github/workflows/deploy.yml"),
    "name: deploy\nrun: echo heldout_needle_control\n",
  );
  await writeFile(
    join(workDir, ".github/workflows/other.yaml"),
    "name: other\nrun: echo heldout_needle_control\n",
  );
  await writeFile(join(workDir, "Dockerfile"), "FROM node:24\nRUN echo heldout_needle_control\n");
  await writeFile(
    join(workDir, "Dockerfile.prod"),
    "FROM node:24\nRUN echo heldout_needle_control\n",
  );
  await writeFile(
    join(workDir, "package.json"),
    '{"name":"heldout","note":"heldout_needle_control"}\n',
  );
  await writeFile(join(workDir, "tsconfig.json"), '{"note":"heldout_needle_control"}\n');
  await writeFile(
    join(workDir, "src/special [1] (a)/file*name?.ts"),
    'export const special = "heldout_needle_special";\n',
  );
  await writeFile(
    join(workDir, "src/dir with spaces/caf\u00e9.ts"),
    'export const unicode = "heldout_needle_special";\n',
  );
  await writeFile(
    join(workDir, "src/dash/-weird.ts"),
    'export const dash = "heldout_needle_special";\n',
  );
  await writeFile(
    join(workDir, "src/bin/data.bin"),
    Buffer.from([0x00, 0x01, 0x02, ...Buffer.from("heldout_needle_common\n")]),
  );

  for (let i = 0; i < 320; i += 1) {
    const padded = String(i).padStart(3, "0");
    const extra = i < 30 ? `export const trunc_${padded} = "heldout_trunc_needle";\n` : "";
    const common = i === 150 ? `export const ok = "heldout_needle_common";\n` : "";
    await writeFile(
      join(workDir, `src/many/f_${padded}.ts`),
      `export const v_${padded} = ${i};\n${extra}${common}`,
    );
  }

  await writeFile(join(workDir, "src/ties/b.ts"), "t_one\nt_two\n");
  await writeFile(join(workDir, "src/ties/a.ts"), "t_one\nt_two\n");
  await writeFile(join(workDir, "src/ties/c.ts"), "t_one\nt_two\nt_three\n");
  await writeFile(join(workDir, "src/ties/d.ts"), "t_one\nt_one\nt_two\n");

  gitSync(workDir, ["add", "."]);
  gitSync(workDir, ["commit", "-m", "heldout commit"]);
  const headSha = gitSync(workDir, ["rev-parse", "HEAD"]).trim();
  gitSync(workDir, ["push", bareDir, "HEAD:refs/pull/2/head"]);
  gitSync(workDir, ["push", bareDir, "HEAD:refs/heads/main"]);

  const ws = await prepareLocalPrWorkspace({
    owner: "test",
    repo: "heldout",
    prNumber: 2,
    headSha,
    installationToken: "ghs_fake_token_heldout",
    prFiles: {
      files: [
        {
          filename: "src/many/f_000.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: "@@ -1,1 +1,2 @@\n+export const changed = 1;\n",
        },
      ],
      truncated: false,
      omittedCountLowerBound: 0,
      totalChanges: 1,
      headSha,
    },
    remoteUrlOverride: `file://${bareDir}`,
    baseSha: headSha,
    includePolicySnapshot: false,
  });

  try {
    const invTools = buildWorkspaceTools(ws.reader, { headSha });
    const invCommon = await invTools.executors.searchWorkspace({
      query: "heldout_needle_common",
      maxResults: 50,
    });
    const invSpecial = await invTools.executors.searchWorkspace({
      query: "heldout_needle_special",
      maxResults: 50,
    });
    const invTruncated = await invTools.executors.searchWorkspace({
      query: "heldout_trunc_needle",
      maxResults: 5,
    });
    const invTies = await invTools.executors.searchWorkspace({
      query: "t_one",
      terms: ["t_two", "t_three", "t_one"],
      maxResults: 20,
    });

    const verTools = buildWorkspaceTools({
      profile: "verification",
      reader: ws.reader,
      findingPaths: [".github/workflows/deploy.yml", "Dockerfile.prod"],
    });
    const verControl = await verTools.executors.searchWorkspace({
      query: "heldout_needle_control",
      maxResults: 50,
    });
    const verCommon = await verTools.executors.searchWorkspace({
      query: "heldout_needle_common",
      maxResults: 50,
    });
    const verSpecial = await verTools.executors.searchWorkspace({
      query: "heldout_needle_special",
      maxResults: 50,
    });

    const directSubset = await gitGrepWorkspace(
      { privateGitDir: ws.privateGitDir, agentCwd: ws.agentCwd },
      {
        query: "heldout_trunc_needle",
        maxResults: 50,
        timeoutMs: 30_000,
        paths: ws.reader.sortedCheckoutPaths.filter((p) => p.startsWith("src/many/")),
      },
    );
    const directEmpty = await gitGrepWorkspace(
      { privateGitDir: ws.privateGitDir, agentCwd: ws.agentCwd },
      {
        query: "heldout_trunc_needle",
        maxResults: 50,
        timeoutMs: 30_000,
        paths: [],
      },
    );

    const symOutside = join(root, "outside-secret.txt");
    await writeFile(symOutside, "escaped=heldout_symlink_secret\n");
    const symRepo = join(root, "sym-repo");
    await mkdir(join(symRepo, "src"), { recursive: true });
    execFileSync("git", ["init", symRepo], { stdio: "ignore" });
    gitSync(symRepo, ["config", "user.email", "bench@example.com"]);
    gitSync(symRepo, ["config", "user.name", "Bench"]);
    await writeFile(
      join(symRepo, "src/safe.ts"),
      'export const safe = "heldout_symlink_secret";\n',
    );
    await symlink(symOutside, join(symRepo, "src/escape.ts"));
    gitSync(symRepo, ["add", "."]);
    gitSync(symRepo, ["commit", "-m", "sym"]);
    const symHead = gitSync(symRepo, ["rev-parse", "HEAD"]).trim();
    const symPaths = ["src/escape.ts", "src/safe.ts"];
    const symReader = createPinnedRepositoryReader({
      agentCwd: symRepo,
      privateGitDir: join(symRepo, ".git"),
      headSha: symHead,
      checkoutPaths: new Set(symPaths),
      sortedCheckoutPaths: symPaths,
      checkoutMode: "full",
      changedFiles: [],
      changedFileByPath: new Map(),
      diffIndex: createCachedPrDiffIndex(),
      stats: { truncated: false, totalChanges: 0, fileCount: 0 },
      patchByPath: new Map(),
      patchOmittedByCapPaths: new Set(),
      symbolIndex: null,
    });
    const verSymTools = buildWorkspaceTools({
      profile: "verification",
      reader: symReader.reader,
    });
    const verSym = await verSymTools.executors.searchWorkspace({
      query: "heldout_symlink_secret",
      maxResults: 20,
    });

    const triageReader = createWritableRepositoryReader(workDir);
    const triageTools = buildWorkspaceTools({
      profile: "triage",
      reader: triageReader,
    });
    const triageControl = await triageTools.executors.searchWorkspace({
      query: "heldout_needle_control",
      maxResults: 50,
    });
    const triageCommon = await triageTools.executors.searchWorkspace({
      query: "heldout_needle_common",
      maxResults: 50,
    });

    symReader.dispose();

    return {
      invCommon,
      invSpecial,
      invTruncated,
      invTies,
      verControl,
      verCommon,
      verSpecial,
      directSubset,
      directEmpty,
      verSym,
      triageControl,
      triageCommon,
    };
  } finally {
    await ws.cleanup();
  }
}

async function main() {
  const recordBaseline = process.argv.includes("--record-baseline");
  const root = await mkdtemp(join(tmpdir(), "wish-bench-workspace-search-"));
  try {
    const { bareDir, headSha } = await createTimedRepo(root);
    const ws = await prepareLocalPrWorkspace({
      owner: "test",
      repo: "demo",
      prNumber: 1,
      headSha,
      installationToken: "ghs_fake_token_timed",
      prFiles: {
        files: [
          {
            filename: "src/pkg_00/module_00.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            changes: 1,
            patch: "@@ -1,1 +1,2 @@\n+const a = 1;\n",
          },
        ],
        truncated: false,
        omittedCountLowerBound: 0,
        totalChanges: 1,
        headSha,
      },
      remoteUrlOverride: `file://${bareDir}`,
      baseSha: headSha,
      includePolicySnapshot: false,
    });

    let timedOutput;
    const times = [];
    try {
      await runTimedSuite(ws, headSha);
      await runTimedSuite(ws, headSha);
      for (let i = 0; i < 7; i += 1) {
        const t0 = performance.now();
        timedOutput = await runTimedSuite(ws, headSha);
        times.push(performance.now() - t0);
      }
    } finally {
      await ws.cleanup();
    }

    const heldOutOutput = await runHeldOutSuite(root);
    const timedHash = sha256Json(timedOutput);
    const heldOutHash = sha256Json(heldOutOutput);
    const summary = summarizeMs(times);
    const hashesText = `${timedHash}  timed_suite.json\n${heldOutHash}  heldout_suite.json\n`;

    if (recordBaseline) {
      await writeFile(BASELINE_PATH, hashesText, "utf8");
      process.stdout.write(`recorded baseline: timed=${timedHash} heldout=${heldOutHash}\n`);
      process.stdout.write(
        `metric=${summary.median.toFixed(1)}ms min=${summary.min.toFixed(1)}ms max=${summary.max.toFixed(1)}ms iqr=${summary.iqr.toFixed(1)}ms equivalence=PASS\n`,
      );
      return;
    }

    const expected = await readFile(BASELINE_PATH, "utf8");
    const equivalence = expected === hashesText ? "PASS" : "FAIL";
    process.stdout.write(
      `metric=${summary.median.toFixed(1)}ms min=${summary.min.toFixed(1)}ms max=${summary.max.toFixed(1)}ms iqr=${summary.iqr.toFixed(1)}ms equivalence=${equivalence}\n`,
    );
    if (equivalence !== "PASS") {
      process.stderr.write(`Equivalence mismatch!\nExpected:\n${expected}Actual:\n${hashesText}`);
      process.exitCode = 1;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await main();
