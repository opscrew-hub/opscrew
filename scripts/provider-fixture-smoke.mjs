#!/usr/bin/env node
// Offline smoke test of a provider package alone adding a cloud server provider (ADR 0041, D12).
//
// In a temporary Git worktree of HEAD (under OPSCREW_TEST_TMP, or the system temp folder) it copies
// in the fixture provider `fixturecloud` (scripts/__fixtures__/provider-fixture/) and its guide
// page, regenerates (and writes Alloy's masking snapshots again), and checks that only generated
// files, those snapshots and the lockfile change. It then runs the typecheck and the provider
// tests, builds the CLI and checks that `fixturecloud` shows up in the catalogue, the interview, a
// designed plan, the MCP server and the JSON schemas. Last, it removes the fixture again, writes
// the snapshots again, and checks that the worktree equals HEAD.
//
// It uses no network: pnpm installs from its store only, and the CLI runs without credentials.
// The fixture's module is never initialised by OpenTofu or Terraform, since that would download
// a Terraform provider.
//
// Usage: node scripts/provider-fixture-smoke.mjs [--keep]   (--keep leaves the worktree in place)

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(root, "scripts", "__fixtures__", "provider-fixture");
const keep = process.argv.includes("--keep");
const ID = "fixturecloud";

/** Paths the fixture may change, besides the README's and guides' generated blocks. */
const ALLOWED = [
  /^packages\/providers\/fixturecloud\//,
  /^docs\/guide\/fixturecloud\.md$/,
  /^packages\/contracts\/src\/generated\//,
  /^packages\/providers\/registry\/src\/generated\//,
  /^packages\/providers\/registry\/package\.json$/,
  /^packages\/controllers\/src\/generated\/pool-bundle\.ts$/,
  /^packages\/plan-schema\/schemas\/[^/]+\.schema\.json$/,
  /^plugin\/\.codex-plugin\/plugin\.json$/,
  /^plugin\/\.claude-plugin\/plugin\.json$/,
  /^plugin\/\.antigravity-plugin\/plugin\.json$/,
  /^plugin\/mcpb\/manifest\.json$/,
  /^pnpm-lock\.yaml$/,
  // A provider's redaction entries reach Alloy's masking stages, which these snapshots hold.
  /^packages\/iac-templates\/src\/addons\/__snapshots__\/(?:alloy|addons)\.test\.ts\.snap$/,
];
/** The tests whose snapshots hold Alloy's masking stages, run in iac-templates with `-u`. */
const SNAPSHOT_TESTS = ["src/addons/alloy.test.ts", "src/addons/addons.test.ts"];
/** Renders the managed load balancer of every provider that declares one (126, SC-12601). */
const BALANCER_TEST = "src/load-balancer/every-provider.test.ts";
const ALLOY_SNAPSHOT = "packages/iac-templates/src/addons/__snapshots__/alloy.test.ts.snap";
/** Shared Markdown the fixture may change only inside `<!-- opscrew:generated … -->` blocks. */
const BLOCKS_ONLY = [
  "README.md",
  ...[
    "index",
    "mcp-clients",
    "credential-rotation",
    "retarget",
    "advise",
    "databases",
    "mail-server",
    "snapshots",
  ].map((n) => `docs/guide/${n}.md`),
];
const GENERATED_BLOCK = /(<!-- opscrew:generated [^>]*-->)[\s\S]*?(<!-- \/opscrew:generated -->)/g;

const failures = [];
const check = (ok, message) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

/** No telemetry or update checks from turbo and pnpm. */
const toolEnv = {
  ...process.env,
  TURBO_TELEMETRY_DISABLED: "1",
  DO_NOT_TRACK: "1",
  npm_config_update_notifier: "false",
};

/** Runs a command and returns its result; `.cmd` shims (pnpm) need a shell on Windows. */
function run(command, args, cwd, env = toolEnv) {
  const shell = process.platform === "win32" && command !== process.execPath;
  const quoted = shell ? args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)) : args;
  return spawnSync(command, quoted, { cwd, env, encoding: "utf8", shell, maxBuffer: 1 << 28 });
}

/** Runs a command that must succeed and returns its stdout; a failure throws with its output. */
function must(command, args, cwd, env) {
  const result = run(command, args, cwd, env);
  if (result.status !== 0) {
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split("\n").slice(-40);
    throw new Error(`\`${command} ${args.join(" ")}\` failed:\n${output.join("\n")}`);
  }
  return result.stdout;
}

/** Runs one step that must succeed, and prints it. */
function step(message, command, args, cwd) {
  must(command, args, cwd);
  check(true, message);
}

const lf = (text) => text.replace(/\r\n/g, "\n");
const git = (cwd, ...args) => lf(must("git", args, cwd));
const withoutBlocks = (text) => lf(text).replace(GENERATED_BLOCK, "$1$2");

if (git(root, "status", "--porcelain").trim() !== "") {
  console.error(
    "FAIL the working tree has changes. Commit or stash them, then run the smoke test again.",
  );
  process.exit(1);
}

const base = process.env.OPSCREW_TEST_TMP || tmpdir();
mkdirSync(base, { recursive: true });
if (run("git", ["rev-parse", "--is-inside-work-tree"], base).status === 0) {
  console.error(
    `FAIL ${base} is inside a Git checkout. Point OPSCREW_TEST_TMP at a folder outside one.`,
  );
  process.exit(1);
}
const runDir = mkdtempSync(join(base, "opscrew-provider-smoke-"));
const wt = join(runDir, "worktree");
const cli = join(wt, "packages", "cli", "dist", "opscrew.js");

/**
 * The bundled CLI's environment: no credentials, its own home, no colours, and a proxy that
 * refuses every connection, so a request it might make fails instead of reaching the network.
 */
const home = join(runDir, "home");
const cliEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP)$/i.test(name),
    ),
  ),
  HOME: home,
  USERPROFILE: home,
  OPSCREW_HOME: join(home, ".opscrew"),
  NO_COLOR: "1",
  NODE_USE_ENV_PROXY: "1",
  HTTP_PROXY: "http://127.0.0.1:9",
  HTTPS_PROXY: "http://127.0.0.1:9",
};
const opscrew = (app, ...args) => must(process.execPath, [cli, ...args], app, cliEnv);

/** The `cloud-server` ids of `opscrew providers --json`, and the fixture's entry. */
function catalogue(app) {
  const servers = JSON.parse(opscrew(app, "providers", "--json")).providers.filter(
    (p) => p.kind === "cloud-server",
  );
  return { ids: servers.map((p) => p.id), entry: servers.find((p) => p.id === ID) };
}

/** Every deploy-target `enum` of a plan schema that names a built-in provider. */
function targetEnums(schema, inTarget = false) {
  if (Array.isArray(schema)) return schema.flatMap((item) => targetEnums(item, inTarget));
  if (schema === null || typeof schema !== "object") return [];
  return Object.entries(schema).flatMap(([key, value]) =>
    inTarget && key === "enum" && Array.isArray(value) && value.includes("hetzner")
      ? [value]
      : targetEnums(value, inTarget || key === "target"),
  );
}

async function smoke() {
  console.log(`Creating a worktree of HEAD in ${wt}...`);
  git(root, "worktree", "add", "--detach", wt, "HEAD");
  const head = git(wt, "rev-parse", "HEAD").trim();

  // Adding the fixture.
  const pkg = join(wt, "packages", "providers", ID);
  const guide = join(wt, "docs", "guide", `${ID}.md`);
  cpSync(fixture, pkg, { recursive: true, filter: (from) => !from.endsWith("guide.md") });
  cpSync(join(fixture, "guide.md"), guide);
  check(true, `copied the fixture to packages/providers/${ID}/ and docs/guide/${ID}.md`);
  const install = ["install", "--offline", "--no-frozen-lockfile"];
  step("pnpm install --offline", "pnpm", install, wt);
  // The first run writes the lists and the registry's new dependency, then stops at the step that
  // loads the registry and asks for `pnpm install`; after the install it runs to the end.
  const first = run("pnpm", ["gen:providers"], wt);
  check(
    first.status === 0 || first.stdout.includes("run `pnpm install`, then commit pnpm-lock.yaml"),
    "pnpm gen:providers writes the lists and asks for pnpm install",
  );
  step("pnpm install --offline (the registry's new dependency)", "pnpm", install, wt);
  step("pnpm gen:providers (after the install)", "pnpm", ["gen:providers"], wt);
  // As a provider's pull request does: Alloy's snapshots take the fixture's token stage.
  const snapshots = ["--filter", "@opscrew/iac-templates", "exec", "vitest", "run"];
  step("Alloy's snapshots, written again", "pnpm", [...snapshots, ...SNAPSHOT_TESTS, "-u"], wt);
  check(
    readFileSync(join(wt, ALLOY_SNAPSHOT), "utf8").includes(`<opscrew:${ID}-token>`),
    `Alloy's snapshots mask the ${ID} token`,
  );

  const changed = git(wt, "status", "--porcelain", "--untracked-files=all")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3));
  const stray = changed.filter(
    (path) => !ALLOWED.some((allowed) => allowed.test(path)) && !BLOCKS_ONLY.includes(path),
  );
  check(stray.length === 0, `every changed path is allowed (${changed.length} changed)`);
  for (const path of stray) console.log(`  not allowed: ${path}`);
  for (const path of BLOCKS_ONLY.filter((p) => changed.includes(p))) {
    const before = git(wt, "show", `HEAD:${path}`);
    const after = readFileSync(join(wt, path), "utf8");
    check(
      withoutBlocks(before) === withoutBlocks(after),
      `${path} changed only in generated blocks`,
    );
  }

  // Checks with the fixture. Turbo caches in the run folder, not in the main checkout's cache.
  const cache = `--cache-dir=${join(runDir, "turbo-cache")}`;
  step("pnpm turbo run typecheck", "pnpm", ["turbo", "run", "typecheck", cache], wt);
  step(
    "the registry's and plan-schema's tests",
    "pnpm",
    ["turbo", "run", "test", "--filter=@opscrew/providers", "--filter=@opscrew/plan-schema", cache],
    wt,
  );
  step(
    `the CLI's provider-entry-points test, with ${ID}`,
    "pnpm",
    ["--filter", "opscrew", "exec", "vitest", "run", "src/provider-entry-points.test.ts"],
    wt,
  );
  const balancers = run("pnpm", [...snapshots, BALANCER_TEST], wt);
  check(
    balancers.status === 0 && `${balancers.stdout}`.includes("passed"),
    "the managed load balancer's rendering, for every provider with one",
  );
  check(
    readFileSync(
      join(wt, "packages", "contracts", "src", "generated", "cloud-providers.ts"),
      "utf8",
    ).includes(`"${ID}-lb"`),
    `${ID}'s load balancer is declared by its package alone`,
  );
  step("pnpm --filter opscrew build", "pnpm", ["--filter", "opscrew", "build"], wt);

  const app = join(runDir, "app");
  cpSync(join(wt, "examples", "express-api"), app, { recursive: true });
  const listed = catalogue(app);
  check(
    listed.entry?.capabilities !== undefined,
    `providers --json lists ${ID} with its capabilities`,
  );

  const cliRequire = createRequire(join(wt, "packages", "cli", "package.json"));
  const yaml = cliRequire("yaml");
  const artefact = (name) => yaml.parse(readFileSync(join(app, "opscrew", name), "utf8"));
  opscrew(app, "analyze", "--no-ai");
  const answers = join(runDir, "answers.yaml");
  writeFileSync(
    answers,
    "expectedMonthlyUsers: <1k\nbudgetMonthly: 20 EUR\nregion: eu-central\nuptime: standard\ndataCriticality: important\n",
  );
  opscrew(app, "interview", "--target", ID, "--answers", answers);
  check(
    artefact("requirements.yaml").provider === ID,
    `interview --target ${ID} --answers writes requirements.yaml with provider ${ID}`,
  );
  opscrew(app, "design");
  check(
    artefact("plan.yaml").target?.provider === ID,
    `design writes plan.yaml with target.provider ${ID}`,
  );
  // The app has no Git remote, so `status` reads only the local files.
  const status = opscrew(app, "status");
  check(
    status.includes("Components (from opscrew/plan.yaml)") && status.includes(`${ID}-single-`),
    `status reads the ${ID} plan back`,
  );
  const unknown = run(process.execPath, [cli, "interview", "--target", "nosuchcloud"], app, cliEnv);
  check(
    unknown.status !== 0 && /nosuchcloud/.test(unknown.stderr),
    "interview --target nosuchcloud is refused",
  );

  const { Client } = cliRequire("@modelcontextprotocol/client");
  const { StdioClientTransport } = cliRequire("@modelcontextprotocol/client/stdio");
  const client = new Client({ name: "opscrew-provider-smoke", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp"],
      cwd: app,
      env: cliEnv,
      stderr: "pipe",
    }),
  );
  try {
    const placement = await client.callTool({
      name: "opscrew_placement_estimate",
      arguments: { service: "db", provider: ID, location: "any" },
    });
    check(
      !JSON.stringify(placement.content).includes("has no provider called"),
      `mcp over stdio: opscrew_placement_estimate accepts ${ID} as its provider`,
    );
  } finally {
    await client.close();
  }

  const schemas = join(wt, "packages", "plan-schema", "schemas");
  const planEnums = targetEnums(
    JSON.parse(readFileSync(join(schemas, "plan.schema.json"), "utf8")),
  );
  check(
    planEnums.length > 0 && planEnums.every((values) => values.includes(ID)),
    `plan.schema.json's provider enums hold ${ID}`,
  );
  const requirementsSchema = JSON.parse(
    readFileSync(join(schemas, "requirements.schema.json"), "utf8"),
  );
  check(
    requirementsSchema.properties.provider.enum.includes(ID),
    `requirements.schema.json's provider enum holds ${ID}`,
  );

  // Removing the fixture.
  rmSync(pkg, { recursive: true, force: true });
  rmSync(guide);
  check(true, "removed the fixture's two copies");
  step("pnpm gen:providers", "pnpm", ["gen:providers"], wt);
  step("pnpm install --offline", "pnpm", install, wt);
  // Written again without the fixture: a snapshot stale at HEAD would leave a change here.
  step("Alloy's snapshots, written again", "pnpm", [...snapshots, ...SNAPSHOT_TESTS, "-u"], wt);
  const left = git(wt, "status", "--porcelain", "--untracked-files=all").trim();
  check(left === "" && git(wt, "rev-parse", "HEAD").trim() === head, "the worktree equals HEAD");
  if (left !== "") console.log(left);
  step("pnpm --filter opscrew build (again)", "pnpm", ["--filter", "opscrew", "build"], wt);
  check(!catalogue(app).ids.includes(ID), `providers --json has no ${ID} after the rebuild`);
}

const started = Date.now();
try {
  await smoke();
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
  console.error(`FAIL ${failures.at(-1)}`);
} finally {
  if (keep) console.log(`Kept ${runDir}`);
  else {
    // Node deletes the folder first: `git worktree remove` stops at pnpm's linked node_modules on
    // Windows, while Node removes links without following them. Git then forgets the worktree.
    rmSync(runDir, { recursive: true, force: true, maxRetries: 3 });
    run("git", ["worktree", "prune"], root);
    const listed = lf(run("git", ["worktree", "list", "--porcelain"], root).stdout);
    check(!listed.includes(wt.replace(/\\/g, "/")), "removed the temporary worktree");
  }
}

const seconds = Math.round((Date.now() - started) / 1000);
if (failures.length > 0) {
  console.error(
    `\nProvider fixture smoke test failed (${failures.length} problem(s), ${seconds}s).`,
  );
  process.exit(1);
}
console.log(
  `\nProvider fixture smoke test passed in ${seconds}s: the ${ID} package alone added the provider, and removing it left HEAD. Its module was never initialised by OpenTofu or Terraform (that would download a Terraform provider).`,
);
