// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and GitHub Actions syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { ACTIONS } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import type { RuntimeContext } from "../runtime";
import { cloudflarePlan, pagesPlan } from "../serverless/__fixtures__/plans";
import {
  inEnvironment,
  localhostPlan,
  serverPlan,
  withBuild,
  withPlan,
} from "./__fixtures__/plans";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { buildReads } from "./build";
import { renderWorkflow } from "./index";
import { MAX_RUN_LENGTH } from "./long-runs";

type Step = { id?: string; name?: string; uses?: string; with?: Record<string, unknown> };
type Job = {
  name: string;
  needs?: string | string[];
  if?: string;
  "runs-on": string | string[];
  environment?: unknown;
  defaults?: { run?: { shell?: string } };
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps: (Step & { run?: string; env?: Record<string, string> })[];
};
type Workflow = {
  on: { push?: { paths: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};

const flow = (plan: DeployPlan, ctx: Partial<RuntimeContext> = {}) =>
  parse(renderWorkflow(plan, testContext(ctx)).content) as Workflow;
const changesOf = (plan: DeployPlan, ctx: Partial<RuntimeContext> = {}) =>
  flow(plan, ctx).jobs.changes as Job;
const step = (job: Job, id: string) => job.steps.find((s) => s.id === id);

/** The build files of a `.dockerignore` at the repository root with `text`, as provision reads them. */
const ignoreFile = (text: string, path = ".dockerignore") => ({
  buildIgnore: { path, sha256: sha256Hex(text.replaceAll("\r", "")), text },
});

/** Exits 0 when awk counts the line it reads (`é`) as one character under C.UTF-8. */
const UTF8_PROBE = "LC_ALL=C.UTF-8 awk '{ exit length($0) != 1 }'";

/** The rules the check step writes for awk, one `<kind><+|-> <expression>` per line. */
function rulesOf(job: Job): string[] {
  const script = step(job, "check")?.run ?? "";
  const start = script.indexOf("<< 'RULES'\n");
  const end = script.indexOf("\nRULES\n", start);
  return script.slice(script.indexOf("\n", start) + 1, end).split("\n");
}

/** A plain PHP app on a hosting account behind a panel. */
function hostingPlan(): DeployPlan {
  const base = serverPlan();
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "hosting",
      panel: "cpanel",
      app: "php",
      webRoot: "public",
      php: { version: "8.3", via: "handler" },
    },
    services: [],
    externalServices: [],
    dns: { ...base.dns, proxied: false },
    security: { ...base.security, httpAllowedFrom: "any" },
  });
}

/** The server plan on Forgejo Actions, with Forgejo's registry. */
function forgejoPlan(): DeployPlan {
  return DeployPlanSchema.parse({
    ...serverPlan(),
    cicd: {
      ...serverPlan().cicd,
      workflowPath: undefined,
      provider: "forgejo-actions",
      registry: "forgejo-registry",
    },
  });
}

describe("the changes job", () => {
  it("runs on a push and a values-only rollout, on the build's runner, before the build, with no environment", () => {
    const workflow = flow(serverPlan());
    const ids = Object.keys(workflow.jobs);
    expect(ids.slice(0, 4)).toEqual(["branch", "changes", "paused", "build"]);
    const job = workflow.jobs.changes as Job;
    expect(job.if).toBe(
      "${{ github.event_name == 'push' || (inputs.values_only && !inputs.digest) }}",
    );
    expect(job.needs).toBeUndefined();
    expect(job["runs-on"]).toBe(workflow.jobs.build?.["runs-on"]);
    expect(job.environment).toBeUndefined();
    expect(job.outputs).toEqual({
      decision: "${{ steps.check.outputs.decision }}",
      image: "${{ steps.check.outputs.image }}",
      digest: "${{ steps.check.outputs.digest }}",
    });
    // The build waits for it, and runs unless it said skip or gave a values-only rollout its
    // digest: also after a failed or skipped one.
    expect(workflow.jobs.build?.needs).toBe("changes");
    expect(workflow.jobs.build?.if).toBe(
      "${{ github.ref == 'refs/heads/main' && (!cancelled() && !(inputs.rollback || inputs.digest || (inputs.values_only && needs.changes.outputs.digest)) && needs.changes.outputs.decision != 'skip') }}",
    );
  });

  it("runs on a push only in Portainer's and Forgejo's workflows, which take no values_only", () => {
    for (const plan of [portainerTestPlan(), forgejoPlan()]) {
      const workflow = flow(plan);
      const job = workflow.jobs.changes as Job;
      expect(job.if).toBe("${{ github.event_name == 'push' }}");
      expect(job.outputs?.digest).toBeUndefined();
      expect(step(job, "check")?.env).not.toHaveProperty("DIGEST");
      expect(step(job, "check")?.run).not.toContain("workflow_dispatch");
      // No input: the build's and verify's values-only part is always empty there.
      expect(renderWorkflow(plan, testContext()).content).not.toContain("values_only:");
    }
  });

  it("checks out at depth 1 without keeping the token, logs in to the registry, then reads the running commit", () => {
    const job = changesOf(serverPlan());
    expect(job.steps.map((s) => s.id ?? s.name ?? s.uses)).toEqual([
      ACTIONS.checkout.split(" #")[0],
      "Log in to GitHub Container Registry",
      "running",
      "check",
    ]);
    expect(job.steps[0]?.with).toEqual({ "persist-credentials": false });
    expect(job.steps[1]?.with).toMatchObject({ registry: "ghcr.io" });
    expect(step(job, "check")?.env).toEqual({
      RUNNING: "${{ steps.running.outputs.commit }}",
      DIGEST: "${{ steps.running.outputs.digest }}",
      TOKEN: "${{ secrets.GITHUB_TOKEN }}",
    });
    // The token reaches git for the one fetch through its environment, never its arguments.
    const script = step(job, "check")?.run ?? "";
    expect(script).toContain(
      'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$GITHUB_SERVER_URL/.extraheader" GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" git fetch -q --no-tags --depth=1 origin "$RUNNING"',
    );
  });

  it("runs on the arm64 runner and on the environment's own runner as the build does", () => {
    const arm = testPlan({ provider: "own", arch: "arm64" });
    expect(changesOf(arm)["runs-on"]).toBe("ubuntu-24.04-arm");
    const own = inEnvironment(localhostPlan(), {
      name: "dev",
      runner: "local",
      build: "runner",
      secrets: "prefixed",
    });
    const local = { localhost: { hostname: "shop.localhost" } };
    const job = changesOf(own, local);
    expect(job["runs-on"]).toEqual(flow(own, local).jobs.build?.["runs-on"]);
    expect(job["runs-on"]).toEqual(["self-hosted", "opscrew-shop-dev"]);
    expect(job.defaults?.run?.shell).toBe("bash");
    // The job's registry login stays in its own Docker settings, as the build's does.
    expect(job.steps[0]?.name).toBe("Keep this job's Docker login and builder to itself");
  });

  it("is in Portainer's workflow, and the stack template counts as read by the deploy", () => {
    const portainer = flow(portainerTestPlan(), ignoreFile("docs\n"));
    expect(Object.keys(portainer.jobs).slice(0, 3)).toEqual(["branch", "changes", "paused"]);
    expect(rulesOf(portainer.jobs.changes as Job)).toContain(
      "d+ ^(opscrew/runtime/compose[.]yaml)(/.*)?$",
    );
  });

  it("is not in a promoted environment's, a hosting account's, Workers' or Pages' workflow", () => {
    const promoted = inEnvironment(serverPlan(), {
      deploySource: { from: "promote", source: "staging" },
    });
    const ctx = testContext({ builderBranch: "main", cloudflare: testCloudflare() });
    for (const plan of [promoted, hostingPlan(), cloudflarePlan(), pagesPlan()]) {
      const workflow = parse(renderWorkflow(plan, ctx).content) as Workflow;
      expect(Object.keys(workflow.jobs)).not.toContain("changes");
    }
  });

  it("SC-7705: holds only contents: read and packages: read, and no other job's permissions change", () => {
    const plan = withPlan(serverPlan(), {
      supplyChain: { sign: true },
      deployTags: { enabled: true },
    });
    const workflow = flow(plan);
    expect(workflow.permissions).toEqual({ contents: "read" });
    const permissions = Object.fromEntries(
      Object.entries(workflow.jobs).map(([id, job]) => [id, job.permissions]),
    );
    expect(permissions).toEqual({
      branch: {},
      changes: { contents: "read", packages: "read" },
      paused: {},
      build: { contents: "read", packages: "write" },
      verify: { actions: "read", packages: "read" },
      deploy: { contents: "read", packages: "read" },
      sign: { "id-token": "write", packages: "write" },
      tag: { contents: "write" },
      prune: { actions: "read", packages: "write" },
      label: { packages: "write" },
    });
  });

  it("gives awk the rules as data in a file, never through -v or the program", () => {
    const script = step(changesOf(serverPlan(), ignoreFile("docs\n")), "check")?.run ?? "";
    expect(script).toContain(`cat > "$RUNNER_TEMP/opscrew-rules" << 'RULES'\n`);
    expect(script).toContain(`"$RUNNER_TEMP/opscrew-rules" "$changed"`);
    expect(script).not.toMatch(/awk[^\n]* -v/);
    expect(script).not.toContain("^(docs)(/.*)?$'");
  });

  it("writes the image's rules, then what the deploy reads", () => {
    const job = changesOf(serverPlan(), ignoreFile("docs\n*.md\n!README.md\n"));
    expect(rulesOf(job)).toEqual([
      "i+ ^.*$",
      "i- ^(docs)(/.*)?$",
      "i- ^([^/]*[.]md)(/.*)?$",
      "i+ ^(README[.]md)(/.*)?$",
      "i+ ^Dockerfile$",
      "i+ ^[.]dockerignore$",
      "i+ ^Dockerfile[.]dockerignore$",
      "d+ ^(Dockerfile)(/.*)?$",
      "d+ ^([.]dockerignore)(/.*)?$",
      "d+ ^(Dockerfile[.]dockerignore)(/.*)?$",
      "d+ ^(opscrew/runtime/compose[.]yaml)(/.*)?$",
      "d+ ^(opscrew/runtime/edge/.*)(/.*)?$",
      "d+ ^(opscrew/plan[.]yaml)(/.*)?$",
      "d+ ^(opscrew/deploy-steps/.*)(/.*)?$",
      "d+ ^([.]github/workflows/opscrew-deploy[.]yml)(/.*)?$",
      "d+ ^(opscrew/secrets[.]sops[.]json)(/.*)?$",
    ]);
  });

  it("counts a shared folder, and the whole repository for a shared root, as read by the deploy", () => {
    const shared = (paths: string[]) =>
      DeployPlanSchema.parse({
        ...serverPlan(),
        app: { ...serverPlan().app, buildContext: "apps/web", sharedPaths: paths },
      });
    expect(rulesOf(changesOf(shared(["packages/ui"])))).toContain("d+ ^(packages/ui)(/.*)?$");
    expect(rulesOf(changesOf(shared(["."])))).toContain("d+ ^(.*)(/.*)?$");
  });

  it("holds the ignore file's and railpack.json's SHA-256, or that there was none", () => {
    const sha = sha256Hex("docs\n");
    const dockerfile = step(changesOf(serverPlan(), ignoreFile("docs\n")), "check")?.run ?? "";
    expect(dockerfile).toContain(`if [ "$(fingerprint '.dockerignore')" != '${sha}' ]; then`);
    // The Dockerfile's own ignore file, which BuildKit would read first, wasn't there.
    const own = `if [ "$(fingerprint 'Dockerfile.dockerignore')" != 'absent' ]; then`;
    expect(dockerfile).toContain(own);
    const withOwn = changesOf(serverPlan(), ignoreFile("docs\n", "Dockerfile.dockerignore"));
    expect(step(withOwn, "check")?.run).not.toContain(own);
    const railpack = step(
      changesOf(withBuild(serverPlan(), "railpack"), {
        buildIgnore: { path: ".dockerignore", absent: true },
        railpackConfig: { sha256: sha },
      }),
      "check",
    )?.run;
    expect(railpack).toContain(`if [ "$(fingerprint '.dockerignore')" != 'absent' ]; then`);
    expect(railpack).toContain(`if [ "$(fingerprint 'railpack.json')" != '${sha}' ]; then`);
    expect(railpack).not.toContain("Dockerfile.dockerignore");
  });

  it("writes the skip decision last, after the summary", () => {
    const script = step(changesOf(serverPlan(), ignoreFile("docs\n")), "check")?.run ?? "";
    expect(script.indexOf('echo "decision=skip"')).toBeGreaterThan(
      script.indexOf('} >> "$GITHUB_STEP_SUMMARY"'),
    );
  });

  it("leaves out an ignore file whose rules make the step too long for GitHub: the whole context counts", () => {
    const text = Array.from({ length: 2000 }, (_, i) => `generated/folder-${i}/*.cache`).join("\n");
    const job = changesOf(serverPlan(), ignoreFile(text));
    expect((step(job, "check")?.run ?? "").length).toBeLessThanOrEqual(MAX_RUN_LENGTH);
    expect(rulesOf(job).filter((rule) => rule.startsWith("i"))).toEqual(["i+ ^.*$"]);
    // The fingerprint still catches a change to the file.
    expect(step(job, "check")?.run).toContain(`'${sha256Hex(text)}'`);
  });

  it("the build reads the ignore file for Dockerfile and Railpack builds, and the push filter has it", () => {
    const ignore = { path: "apps/web/.dockerignore", absent: true as const };
    // A Dockerfile build also reads the Dockerfile's own ignore file once one is there.
    expect(buildReads(serverPlan(), { buildIgnore: ignore })).toEqual([
      "Dockerfile",
      "apps/web/.dockerignore",
      "Dockerfile.dockerignore",
    ]);
    const own = { path: "Dockerfile.dockerignore", absent: true as const };
    expect(buildReads(serverPlan(), { buildIgnore: own })).toEqual([
      "Dockerfile",
      "Dockerfile.dockerignore",
    ]);
    expect(buildReads(withBuild(serverPlan(), "railpack"), { buildIgnore: ignore })).toEqual([
      "apps/web/.dockerignore",
    ]);
    expect(buildReads(withBuild(serverPlan(), "buildpacks"), {})).toEqual([]);
    expect(buildReads(serverPlan())).toEqual(["Dockerfile"]);
    const paths = flow(serverPlan(), { buildIgnore: ignore }).on.push?.paths ?? [];
    expect(paths.indexOf("apps/web/.dockerignore")).toBe(paths.indexOf("Dockerfile") + 1);
  });

  it("uses the instance's registry on Forgejo and Gitea", () => {
    const job = changesOf(forgejoPlan());
    expect(job.steps[1]?.with).toMatchObject({ registry: "codeberg.org" });
    expect(step(job, "running")?.run).toContain('name="codeberg.org/');
  });
});

/** The recorded seal build's provenance (running-commit.test.ts), and the commit it names. */
const SEALED = readFileSync(
  new URL("./__fixtures__/provenance/sealed.json", import.meta.url),
  "utf8",
);
const SEALED_COMMIT = "0cc57aaf1001c4c682ed928e38dc3be9571de8b6";
const DIGEST = `sha256:${"ab".repeat(32)}`;

/** The fake `docker`: prints $WORK/inspect.out and exits with $WORK/inspect.status. */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'cat "$WORK/inspect.out"',
  'exit "$(cat "$WORK/inspect.status")"',
].join("\n");

/** A file's lines `key=value` as an object. */
const outputsOf = (text: string) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

describe.skipIf(!shWorks())(
  "the changes job's shell, on a Git repository",
  { timeout: 120_000 },
  () => {
    let work: string;
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-changes-")).replaceAll("\\", "/");
      fakeBin(work, { docker: FAKE_DOCKER });
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    function git(cwd: string, ...args: string[]): string {
      const result = spawnSync(
        "git",
        ["-c", "user.name=OpsCrew test", "-c", "user.email=test@example.com", ...args],
        { cwd, encoding: "utf8" },
      );
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    }

    /**
     * A remote `origin` whose `main` holds the commit `running` (its files) and on it the commit
     * `head` (files written over it, `null` deleted), and the head checked out from it at depth 1 as
     * actions/checkout does, in $WORK/checkout, with CRLF line ends when `crlf` (`core.autocrlf`, as
     * on a Windows runner). Returns the running commit.
     */
    function repository(
      running: Record<string, string>,
      head: Record<string, string | null> = {},
      crlf = false,
    ): string {
      git(work, "init", "-q", "--bare", "origin.git");
      git(work, "init", "-q", "source");
      const source = `${work}/source`;
      git(source, "config", "core.autocrlf", "false");
      for (const [path, content] of Object.entries(running)) write(`${source}/${path}`, content);
      git(source, "add", "-A");
      git(source, "commit", "-q", "-m", "running");
      const commit = git(source, "rev-parse", "HEAD");
      for (const [path, content] of Object.entries(head)) {
        if (content === null) rmSync(`${source}/${path}`);
        else write(`${source}/${path}`, content);
      }
      git(source, "add", "-A");
      git(source, "commit", "-q", "--allow-empty", "-m", "head");
      git(source, "push", "-q", pathToFileURL(`${work}/origin.git`).href, "HEAD:refs/heads/main");
      git(
        work,
        "-c",
        `core.autocrlf=${crlf}`,
        "clone",
        "-q",
        "--depth",
        "1",
        "--branch",
        "main",
        pathToFileURL(`${work}/origin.git`).href,
        "checkout",
      );
      return commit;
    }

    /** Runs `job`'s step `id` in the checkout as the runner does, with `env` for its env. */
    function runStep(job: Job, id: string, env: Record<string, string>) {
      write(`${work}/output`, "");
      write(`${work}/summary`, "");
      const result = runSh(
        ['cd "$WORK/checkout" || exit 1', ...(step(job, id)?.run ?? "").split("\n")],
        [],
        {
          WORK: work,
          GITHUB_OUTPUT: `${work}/output`,
          GITHUB_STEP_SUMMARY: `${work}/summary`,
          GITHUB_EVENT_NAME: "push",
          GITHUB_REPOSITORY: "Acme/Shop",
          GITHUB_SERVER_URL: "https://github.com",
          RUNNER_TEMP: work,
          ...env,
        },
      );
      return {
        ...result,
        outputs: outputsOf(readFileSync(`${work}/output`, "utf8")),
        summary: readFileSync(`${work}/summary`, "utf8"),
      };
    }

    /** The check step of `plan`'s workflow, rendered with `ctx`, for the running commit `running`. */
    function check(running: string, ctx: Partial<RuntimeContext> = {}, plan = serverPlan()) {
      return runStep(changesOf(plan, ctx), "check", { RUNNING: running, TOKEN: "test-token" });
    }

    /** The files of a root app with a Dockerfile, a `.dockerignore` with `ignore`, code and docs. */
    const app = (ignore: string) => ({
      Dockerfile: "FROM scratch\nCOPY . /app\n",
      ".dockerignore": ignore,
      "src/index.ts": "export {};\n",
      "docs/guide.md": "# Guide\n",
      "README.md": "# Shop\n",
    });

    it("skips when only files the ignore file leaves out changed, and says why", () => {
      const running = repository(app("docs\n"), {
        "docs/guide.md": "# Guide, again\n",
        "docs/new.md": "# New\n",
      });
      const result = check(running, ignoreFile("docs\n"));
      expect(result.status, result.output).toBe(0);
      expect(result.outputs).toEqual({ image: "same", decision: "skip" });
      expect(result.summary).toContain(`built from \`${running}\``);
      expect(result.summary).toContain("Files changed since then: 2.");
      expect(result.summary).toContain("docs/guide.md\ndocs/new.md\n");
      expect(result.stdout).toContain(`::notice::Nothing to deploy:`);
      expect(result.output).not.toContain("test-token");
    });

    it("skips when nothing changed since the running commit", () => {
      const running = repository(app("docs\n"));
      const result = check(running, ignoreFile("docs\n"));
      expect(result.outputs).toEqual({ image: "same", decision: "skip" });
      expect(result.summary).toContain("Files changed since then: 0.");
    });

    it("names at most 20 of the changed paths", () => {
      const docs = Object.fromEntries(
        Array.from({ length: 25 }, (_, i) => [`docs/page-${String(i).padStart(2, "0")}.md`, "x\n"]),
      );
      const running = repository(app("docs\n"), docs);
      const { summary, outputs } = check(running, ignoreFile("docs\n"));
      expect(outputs.decision).toBe("skip");
      expect(summary).toContain("Files changed since then: 25.");
      expect(summary).toContain("docs/page-19.md\n```");
      expect(summary).not.toContain("docs/page-20.md");
      expect(summary).toContain("And 5 more.");
    });

    it.each([
      ["a file of the build context", { "src/index.ts": "export const a = 1;\n" }, "docs\n"],
      [
        "the Dockerfile, even when the ignore file lists it",
        { Dockerfile: "FROM busybox\n" },
        "docs\nDockerfile\n",
      ],
      ["README.md after *.md and !README.md", { "README.md": "# Shop!\n" }, "*.md\n!README.md\n"],
    ])("deploys a change to %s", (_what, head, ignore) => {
      const running = repository(app(ignore), head);
      const result = check(running, ignoreFile(ignore));
      expect(result.outputs).toEqual({
        image: "changed",
        decision: "deploy",
        reason: "image-input",
      });
      expect(result.stdout).toContain("and the image reads it");
      expect(result.summary).toBe("");
    });

    it("skips CHANGELOG.md after *.md and !README.md", () => {
      const ignore = "*.md\n!README.md\n";
      const running = repository(app(ignore), { "CHANGELOG.md": "# 1.0\n" });
      expect(check(running, ignoreFile(ignore)).outputs.decision).toBe("skip");
    });

    it("deploys a change to the ignore file the workflow was written with", () => {
      const running = repository(app("docs\n"), { ".dockerignore": "docs\ntmp\n" });
      const result = check(running, ignoreFile("docs\ntmp\n"));
      expect(result.outputs).toMatchObject({ decision: "deploy", reason: "image-input" });
    });

    it.each([
      ["the compose file", "opscrew/runtime/compose.yaml"],
      ["the environment's plan file", "opscrew/plan.yaml"],
      ["the recovery copy", "opscrew/secrets.sops.json"],
      ["the workflow file", ".github/workflows/opscrew-deploy.yml"],
    ])("deploys a change to %s, which triggers a deploy", (_what, path) => {
      const ignore = "opscrew\n.github\n";
      const running = repository({ ...app(ignore), [path]: "a\n" }, { [path]: "b\n" });
      const result = check(running, ignoreFile(ignore));
      expect(result.outputs).toEqual({ image: "same", decision: "deploy", reason: "deploy-input" });
      expect(result.stdout).toContain(`${path} changed`);
      expect(result.stdout).toContain("triggers a deploy");
    });

    it("deploys when the running commit is not in the repository", () => {
      repository(app("docs\n"), { "docs/guide.md": "x\n" });
      const result = check("1".repeat(40), ignoreFile("docs\n"));
      expect(result.status, result.output).toBe(0);
      expect(result.outputs).toEqual({ decision: "deploy", reason: "missing-commit" });
    });

    it.each([
      ["has changed", ignoreFile("docs\n"), { ".dockerignore": "docs\nsrc\n" }],
      ["was absent", { buildIgnore: { path: ".dockerignore", absent: true as const } }, {}],
    ])(
      "deploys, and says to run opscrew provision, when the ignore file %s since the workflow was written",
      (_what, ctx, head) => {
        const running = repository(app("docs\n"), { "docs/guide.md": "x\n", ...head });
        const result = check(running, ctx);
        expect(result.outputs).toEqual({ decision: "deploy", reason: "ignore-changed" });
        expect(result.summary).toContain(".dockerignore changed since this workflow was written");
        expect(result.summary).toContain("Run `opscrew provision`");
      },
    );

    it("skips in a checkout with CRLF line ends when the workflow was written from LF ones", () => {
      const plan = withBuild(serverPlan(), "railpack");
      const config = '{\n  "provider": "node"\n}\n';
      const running = repository(
        { ...app("docs\n"), "railpack.json": config },
        { "docs/guide.md": "x\n" },
        true,
      );
      expect(readFileSync(`${work}/checkout/.dockerignore`, "utf8")).toBe("docs\r\n");
      expect(readFileSync(`${work}/checkout/railpack.json`, "utf8")).toContain("\r\n");
      expect(readFileSync(`${work}/checkout/Dockerfile`, "utf8")).toContain("\r\n");
      expect(check(running, ignoreFile("docs\n")).outputs).toEqual({
        image: "same",
        decision: "skip",
      });
      // railpack.json matches too: with one, Railpack's image reads the whole context (T7705).
      const ctx = { ...ignoreFile("docs\n"), railpackConfig: { sha256: sha256Hex(config) } };
      expect(check(running, ctx, plan).outputs.reason).toBe("image-input");
    });

    it("deploys when a push adds the Dockerfile's own ignore file, which BuildKit reads first", () => {
      const allow = "*\n!src\n";
      const running = repository(
        { ...app(allow), "public/a.css": "a\n" },
        { "Dockerfile.dockerignore": "*\n!public\n", "public/a.css": "b\n" },
      );
      const result = check(running, ignoreFile(allow));
      expect(result.outputs).toEqual({ decision: "deploy", reason: "ignore-changed" });
      expect(result.summary).toContain("Dockerfile.dockerignore changed since");
    });

    it("deploys when a push adds an ignore file beside a Dockerfile outside the context", () => {
      const plan = DeployPlanSchema.parse({
        ...serverPlan(),
        app: { ...serverPlan().app, buildContext: "web", dockerfile: "docker/Dockerfile" },
      });
      const ctx = { buildIgnore: { path: "web/.dockerignore", absent: true as const } };
      const running = repository(
        { "docker/Dockerfile": "FROM scratch\nCOPY . /app\n", "web/index.html": "a\n" },
        { "docker/Dockerfile.dockerignore": "*.html\n" },
      );
      expect(flow(plan, ctx).on.push?.paths).toContain("docker/Dockerfile.dockerignore");
      expect(check(running, ctx, plan).outputs).toEqual({
        decision: "deploy",
        reason: "ignore-changed",
      });
    });

    it("deploys when awk gives no verdict it knows", () => {
      fakeBin(work, { awk: "#!/bin/sh\nexit 0" });
      const running = repository(app("docs\n"), { "docs/guide.md": "x\n" });
      const result = check(running, ignoreFile("docs\n"));
      expect(result.outputs).toEqual({ decision: "deploy", reason: "unknown" });
      expect(result.summary).toBe("");
    });

    it("deploys when railpack.json differs from the one the workflow was written with", () => {
      const plan = withBuild(serverPlan(), "railpack");
      const running = repository(
        { ".dockerignore": "docs\n", "docs/a.md": "a\n" },
        { "docs/a.md": "b\n", "railpack.json": "{}\n" },
      );
      const ctx = { ...ignoreFile("docs\n"), railpackConfig: { absent: true as const } };
      expect(check(running, ctx, plan).outputs).toEqual({
        decision: "deploy",
        reason: "ignore-changed",
      });
      // With the same railpack.json the workflow was written with, its exclusions hold.
      const same = { ...ignoreFile("docs\n"), railpackConfig: { sha256: sha256Hex("{}\n") } };
      expect(check(running, same, plan).outputs.reason).toBe("image-input");
    });

    it("deploys when a changed path has a character git quotes", () => {
      const running = repository(app("docs\n"), { "docs/a\u007fb.md": "x\n" });
      expect(check(running, ignoreFile("docs\n")).outputs).toEqual({
        decision: "deploy",
        reason: "unusual-path",
      });
    });

    it("reads the rules as data: a build context with a ^ in its name", () => {
      const plan = DeployPlanSchema.parse({
        ...serverPlan(),
        app: { ...serverPlan().app, buildContext: "we^b", dockerfile: "we^b/Dockerfile" },
      });
      const ignore = { buildIgnore: { path: "we^b/.dockerignore", absent: true as const } };
      const running = repository({ "we^b/src/index.ts": "a\n" }, { "we^b/src/index.ts": "b\n" });
      expect(check(running, ignore, plan).outputs.reason).toBe("image-input");
    });

    it("matches Docker's ? to one character outside ASCII with a UTF-8 awk, else deploys", () => {
      const running = repository(app("docs\ntemp?\n"), { tempé: "x\n" });
      const result = check(running, ignoreFile("docs\ntemp?\n"));
      // gawk (Git for Windows') reads UTF-8; mawk (Debian's) and busybox's awk count bytes.
      const utf8 =
        spawnSync("sh", ["-c", `printf '\\303\\251\\n' | ${UTF8_PROBE}`], { encoding: "utf8" })
          .status === 0;
      if (utf8) expect(result.outputs.decision, result.output).toBe("skip");
      else expect(result.outputs).toEqual({ decision: "deploy", reason: "non-ascii" });
    });

    /** An awk on PATH that has no UTF-8 locale, as mawk and busybox's awk behave. */
    function byteAwk() {
      const awk = spawnSync("sh", ["-c", "command -v awk"], { encoding: "utf8" }).stdout.trim();
      fakeBin(work, {
        awk: [
          "#!/bin/sh",
          'if [ "$LC_ALL" = C.UTF-8 ]; then exit 1; fi',
          `exec "${awk}" "$@"`,
        ].join("\n"),
      });
    }

    it("deploys a changed path outside ASCII when awk has no UTF-8 locale", () => {
      byteAwk();
      // With bytes, a?? would leave out aé, which Docker sends: a?? is three characters.
      const running = repository(app("docs\na??\n"), { aé: "x\n" });
      const result = check(running, ignoreFile("docs\na??\n"));
      expect(result.outputs).toEqual({ decision: "deploy", reason: "non-ascii" });
      expect(result.stdout).toContain("outside ASCII");
    });

    it("compares paths in ASCII byte by byte when awk has no UTF-8 locale", () => {
      byteAwk();
      const running = repository(app("docs\ntemp?\n"), { tempx: "x\n" });
      expect(check(running, ignoreFile("docs\ntemp?\n")).outputs).toEqual({
        image: "same",
        decision: "skip",
      });
    });

    it.each([
      ["this runner's awk", false],
      ["an awk with no UTF-8 locale", true],
    ])("deploys a changed path that is not valid UTF-8, with %s", (_what, bytes) => {
      if (bytes) byteAwk();
      const running = repository(app("docs\ntemp?\n"));
      // The head commit adds a\351 through the index: no file system has to hold that name.
      const source = `${work}/source`;
      const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: source,
        input: "x\n",
        encoding: "utf8",
      }).stdout.trim();
      const entry = Buffer.concat([
        Buffer.from(`100644 ${blob}\ta`),
        Buffer.from([0xe9]),
        Buffer.from("\n"),
      ]);
      const index = spawnSync("git", ["update-index", "--index-info"], {
        cwd: source,
        input: entry,
      });
      expect(index.status, String(index.stderr)).toBe(0);
      git(source, "commit", "-q", "-m", "odd path");
      git(source, "push", "-q", pathToFileURL(`${work}/origin.git`).href, "HEAD:refs/heads/main");
      // The checkout's branch moves to it; its files stay those of the running commit.
      const checkout = `${work}/checkout`;
      git(checkout, "fetch", "-q", "--depth=1", "origin", "main");
      git(checkout, "reset", "-q", "--soft", "FETCH_HEAD");
      const result = check(running, ignoreFile("docs\ntemp?\n"));
      // gawk under C.UTF-8 matches no rule on that line, not even ^.*$; mawk and busybox count bytes.
      const utf8 =
        !bytes &&
        spawnSync("sh", ["-c", `printf '\\303\\251\\n' | ${UTF8_PROBE}`], { encoding: "utf8" })
          .status === 0;
      expect(result.outputs, result.output).toEqual({
        decision: "deploy",
        reason: utf8 ? "unreadable-path" : "non-ascii",
      });
      expect(result.summary).toBe("");
    });

    describe("in a values-only rollout (a dispatch with values_only)", () => {
      const RUNNING_IMAGE = `ghcr.io/acme/shop@${DIGEST}`;

      /** The check step on a dispatch, the running image `digest`. */
      function rollout(running: string, ctx: Partial<RuntimeContext>, digest = RUNNING_IMAGE) {
        return runStep(changesOf(serverPlan(), ctx), "check", {
          RUNNING: running,
          DIGEST: digest,
          TOKEN: "test-token",
          GITHUB_EVENT_NAME: "workflow_dispatch",
        });
      }

      it.each([
        ["only files the image leaves out changed", { "docs/guide.md": "x\n" }],
        ["nothing changed", {}],
        ["a file only the deploy reads changed", { "opscrew/runtime/compose.yaml": "b\n" }],
      ])("gives the running image's digest when %s, and skips nothing", (_what, head) => {
        const ignore = "docs\nopscrew\n";
        const files = { ...app(ignore), "opscrew/runtime/compose.yaml": "a\n" };
        const running = repository(files, head);
        const result = rollout(running, ignoreFile(ignore));
        expect(result.status, result.output).toBe(0);
        expect(result.outputs).toEqual({ image: "same", digest: DIGEST });
        expect(result.stdout).toContain(`with the running image ${RUNNING_IMAGE}`);
        expect(result.summary).toBe("");
      });

      it("builds when the image reads a changed file", () => {
        const running = repository(app("docs\n"), { "src/index.ts": "export const a = 1;\n" });
        expect(rollout(running, ignoreFile("docs\n")).outputs).toEqual({
          image: "changed",
          decision: "deploy",
          reason: "image-input",
        });
      });

      it("builds when there is no record of the running commit", () => {
        repository(app("docs\n"), { "docs/guide.md": "x\n" });
        expect(rollout("", ignoreFile("docs\n"), "").outputs).toEqual({
          decision: "deploy",
          reason: "no-record",
        });
      });

      it("builds when the running commit is not in the repository", () => {
        repository(app("docs\n"), { "docs/guide.md": "x\n" });
        expect(rollout("1".repeat(40), ignoreFile("docs\n")).outputs).toEqual({
          decision: "deploy",
          reason: "missing-commit",
        });
      });

      it.each([
        ["a short digest", "ghcr.io/acme/shop@sha256:abc"],
        ["no image name", DIGEST],
        ["another registry", `docker.io/acme/shop@${DIGEST}`],
        ["nothing", ""],
      ])("builds when the running digest is %s", (_what, digest) => {
        const running = repository(app("docs\n"), { "docs/guide.md": "x\n" });
        const result = rollout(running, ignoreFile("docs\n"), digest);
        expect(result.outputs).toEqual({ decision: "deploy", reason: "no-digest" });
      });

      it("gives the digest the label's provenance read gave", () => {
        const running = repository(app("docs\n"), { "docs/guide.md": "x\n" });
        write(`${work}/inspect.out`, `${DIGEST}\n${SEALED.replaceAll(SEALED_COMMIT, running)}`);
        write(`${work}/inspect.status`, "0");
        const changes = changesOf(serverPlan(), ignoreFile("docs\n"));
        const read = runStep(changes, "running", {});
        const check = runStep(changes, "check", {
          RUNNING: read.outputs.commit ?? "",
          DIGEST: read.outputs.digest ?? "",
          TOKEN: "t",
          GITHUB_EVENT_NAME: "workflow_dispatch",
        });
        expect(check.outputs).toEqual({ image: "same", digest: DIGEST });
      });
    });

    describe("after the running commit's read", () => {
      /** Runs the running step with docker answering `out` and `status`, then the check. */
      function job(out: string, status = 0) {
        const running = repository(app("docs\n"), { "docs/guide.md": "x\n" });
        write(`${work}/inspect.out`, out.replaceAll(SEALED_COMMIT, running));
        write(`${work}/inspect.status`, String(status));
        const changes = changesOf(serverPlan(), ignoreFile("docs\n"));
        const read = runStep(changes, "running", {});
        return {
          read,
          check: runStep(changes, "check", { RUNNING: read.outputs.commit ?? "", TOKEN: "t" }),
        };
      }

      it("skips with the commit the label's provenance names", () => {
        const { read, check } = job(`${DIGEST}\n${SEALED}`);
        expect(read.outputs.digest).toBe(`ghcr.io/acme/shop@${DIGEST}`);
        expect(check.outputs.decision).toBe("skip");
      });

      it.each([
        ["no label", "ERROR: ghcr.io/acme/shop:opscrew-prod: not found\n", 1],
        [
          "a malformed record",
          `${DIGEST}\n${SEALED.replaceAll(SEALED_COMMIT, `${SEALED_COMMIT}-dirty`)}`,
          0,
        ],
        ["a registry it can't reach", "ERROR: failed to do request: connection refused\n", 1],
      ])("deploys with %s", (_what, out, status) => {
        const { read, check } = job(out, status);
        expect(read.outputs).toEqual({});
        expect(check.outputs).toEqual({ decision: "deploy", reason: "no-record" });
        expect(check.stdout).toContain("no record of the commit");
      });
    });
  },
);
