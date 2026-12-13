import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HostFactsSchema, planHost, planTeardown } from "@opscrew/connector-ssh-host";
import type { CommandResult } from "@opscrew/contracts";
import { legacyProjectIdFor, PROJECT_ID_MARKER, projectIdFor, Redactor } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appPaths } from "../apps/list";
import { environmentPaths } from "../environments/paths";
import { ownerFile, requireOwnLocalApp } from "../localhost/services";
import { senderPlan } from "../network/__fixtures__/plans";
import { monitoringOwner } from "../network/owner";
import { firstAppPaths } from "../shares/reference";
import { MemoryReporter, ScriptedApprovalHandler, testPlan } from "../testing";
import { freshFacts } from "../testing/own";
import { buildPhaseDeps } from "./phase-deps";

let tmp: string;
let emptyGitConfig: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "opscrew-phase-deps-"));
  emptyGitConfig = path.join(tmp, "empty-gitconfig");
  await writeFile(emptyGitConfig, "");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function runGit(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyGitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("buildPhaseDeps project home migration and ownership preservation (#274 B1)", () => {
  it("preserves the legacy projectId on migrated homes so server and localhost ownership checks keep matching", async () => {
    const repo = path.join(tmp, "shop");
    await mkdir(repo, { recursive: true });
    runGit(repo, ["init"]);
    runGit(repo, ["remote", "add", "origin", "https://github.com/example/shop.git"]);
    await writeFile(path.join(repo, "README.md"), "# shop\n");
    runGit(repo, ["add", "README.md"]);
    runGit(repo, ["commit", "-m", "init"]);

    const home = path.join(tmp, "opscrew-home");
    const legacyId = legacyProjectIdFor(repo);
    const repoId = projectIdFor(repo);
    expect(repoId).not.toBe(legacyId);

    // Pre-upgrade state: legacy path-keyed home + localhost owner file naming legacyId.
    const legacyDir = path.join(home, "projects", legacyId);
    await mkdir(legacyDir, { recursive: true });
    await writeFile(path.join(legacyDir, "deploy_key"), "synthetic-key\n");

    const plan = testPlan();
    const appName = plan.app.name;
    const localOwner = ownerFile({ homeDir: home }, plan);
    await mkdir(path.dirname(localOwner), { recursive: true });
    await writeFile(localOwner, `${legacyId}\n`);

    const deps = buildPhaseDeps({
      root: repo,
      env: { OPSCREW_HOME: home },
      reporter: new MemoryReporter(),
      redactor: new Redactor(),
      approvalHandler: new ScriptedApprovalHandler([]),
      runner: {
        async run(): Promise<CommandResult> {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      fetch: async () => new Response(null, { status: 404 }),
      clock: { now: () => new Date("2026-12-12T00:00:00Z") },
      interactive: false,
      version: "0.2.15",
    });

    // Folder moved to the repo-keyed id, while paths.projectId stays the legacy id via marker.
    expect(deps.paths.projectHomeDir).toBe(path.join(home, "projects", repoId));
    expect(deps.paths.projectId).toBe(legacyId);
    expect(
      (await readFile(path.join(home, "projects", repoId, PROJECT_ID_MARKER), "utf8")).trim(),
    ).toBe(legacyId);

    // Sibling environment and app paths preserve both the migrated folder id and legacy projectId.
    const demoPaths = environmentPaths(deps.paths, "demo");
    expect(demoPaths.projectHomeDir).toBe(
      path.join(home, "projects", repoId, "environments", "demo"),
    );
    expect(demoPaths.projectId).toBe(legacyId);
    const docsPaths = appPaths(deps.paths, "docs");
    expect(docsPaths.projectHomeDir).toBe(path.join(home, "projects", repoId, "apps", "docs"));
    expect(docsPaths.projectId).toBe(legacyId);

    // Localhost deploy and destroy ownership checks both treat the app as this project's.
    await expect(requireOwnLocalApp(deps.paths, plan, "deploy")).resolves.toBeUndefined();
    await expect(requireOwnLocalApp(deps.paths, plan, "remove")).resolves.toBeUndefined();

    // Server teardown plan with a record naming legacyId treats the app as this project's
    // (no app-name-taken finding, non-empty teardown steps).
    const baseFacts = freshFacts();
    const facts = HostFactsSchema.parse({
      ...baseFacts,
      apps: [
        {
          name: appName,
          file: `/etc/opscrew/apps/${appName}.json`,
          state: "ok",
          record: {
            schemaVersion: 1,
            app: appName,
            projectId: legacyId,
            access: "public",
            hostnames: ["shop.example.com"],
            folders: { app: `/srv/apps/${appName}`, data: `/srv/apps/${appName}/data` },
            composeProject: appName,
            services: [],
            memoryMb: 512,
            deployKey: `opscrew-${appName}`,
            state: "active",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        },
      ],
      dirs: [
        { path: `/srv/apps/${appName}`, kind: "dir", entries: 1 },
        { path: `/srv/apps/${appName}/data`, kind: "dir", entries: 0 },
      ],
      containers: [{ name: `${appName}-web`, project: appName, ports: "", running: true }],
    });
    const teardown = planTeardown(
      facts,
      {
        app: appName,
        projectId: deps.paths.projectId,
        deleteData: false,
      },
      "opscrew destroy",
    );
    expect(teardown.findings.find((f) => f.code === "app-name-taken")).toBeUndefined();
    expect(teardown.steps.length).toBeGreaterThan(0);

    // Contrast: passing the new repoId instead of the preserved legacyId would refuse teardown.
    const mismatched = planTeardown(
      facts,
      {
        app: appName,
        projectId: repoId,
        deleteData: false,
      },
      "opscrew destroy",
    );
    expect(mismatched.findings.find((f) => f.code === "app-name-taken")).toBeDefined();
    expect(mismatched.steps).toEqual([]);

    // Server setup plan (provision lookup, N2) with a record naming legacyId matches this project
    // (no app-name-taken finding), whereas repoId is rejected as another project's app.
    const setupInput = {
      app: appName,
      projectId: deps.paths.projectId,
      repositoryUrl: "https://github.com/example/shop.git",
      access: "public" as const,
      hostnames: ["shop.example.com"],
      services: [],
      memoryMb: 512,
      admin: { user: "root", isRoot: true },
      deploy: {
        user: "deploy" as const,
        publicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForHostPlanTest00000000000000000001 opscrew-${appName}`,
      },
      sshPort: 22,
      hostKeyType: "ssh-ed25519" as const,
    };
    const setupOk = planHost(facts, setupInput, "opscrew provision");
    expect(setupOk.findings.find((f) => f.code === "app-name-taken")).toBeUndefined();
    const setupWrong = planHost(facts, { ...setupInput, projectId: repoId }, "opscrew provision");
    expect(setupWrong.findings.find((f) => f.code === "app-name-taken")).toBeDefined();
  });

  it("firstAppPaths migrates a pre-upgrade first-app home and monitoringOwner preserves marker projectId (#274 B1)", async () => {
    const repoA = path.join(tmp, "first-app");
    await mkdir(repoA, { recursive: true });
    runGit(repoA, ["init"]);
    runGit(repoA, ["remote", "add", "origin", "https://github.com/example/first-app.git"]);
    await writeFile(path.join(repoA, "README.md"), "# first\n");
    runGit(repoA, ["add", "README.md"]);
    runGit(repoA, ["commit", "-m", "init"]);

    const home = path.join(tmp, "opscrew-home");
    const legacyA = legacyProjectIdFor(repoA);
    const repoIdA = projectIdFor(repoA);
    const legacyDirA = path.join(home, "projects", legacyA);
    await mkdir(legacyDirA, { recursive: true });
    await writeFile(path.join(legacyDirA, "deploy_key"), "first-app-key\n");
    await writeFile(path.join(legacyDirA, "known_hosts"), "198.51.100.1 ssh-ed25519 AAAA\n");

    // Second app calls firstAppPaths before any command has run in repoA after the upgrade.
    const resolvedA = firstAppPaths({ homeDir: home }, { root: repoA, environment: "prod" });
    expect(resolvedA.projectHomeDir).toBe(path.join(home, "projects", repoIdA));
    expect(resolvedA.projectId).toBe(legacyA);
    expect(await readFile(resolvedA.files.deployKey, "utf8")).toBe("first-app-key\n");
    expect(await readFile(resolvedA.files.knownHosts, "utf8")).toBe(
      "198.51.100.1 ssh-ed25519 AAAA\n",
    );

    // monitoringOwner forwards both the migrated folder id and the preserved marker projectId.
    const sender = senderPlan();
    const monitoring = sender.observability?.monitoring;
    if (monitoring === undefined) throw new Error("senderPlan missing observability.monitoring");
    const owner = monitoringOwner(resolvedA, {
      observability: {
        monitoring: {
          ...monitoring,
          enabled: true,
          where: {
            kind: "shared",
            owner: { plan: "opscrew/environments/staging/plan.yaml", server: "monitor" },
          },
        },
      },
    });
    expect(owner?.paths.projectHomeDir).toBe(
      path.join(home, "projects", repoIdA, "environments", "staging"),
    );
    expect(owner?.paths.projectId).toBe(legacyA);
  });
});
