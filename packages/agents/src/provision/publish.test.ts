import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import {
  agePostQuantumAvailable,
  findExecutable,
  generateAgeIdentity,
  OpsCrewError,
  shortAgeRecipient,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { EARLIER_POSTGRES_PINS, IMAGES } from "@opscrew/iac-templates";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appPaths } from "../apps/list";
import { noteNewValues } from "../pull-request/new-values";
import { publishRotatedKey } from "../rotate/addons";
import { FAKE_SOPS, FakeSops } from "../secrets/__fixtures__/fake-sops";
import { provisionedFiles, VALUES, writeLocal } from "../secrets/__fixtures__/world";
import { gitClient } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  FakeGitHub,
  projectRunner,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import {
  chooseDeployBranch,
  DEPLOY_SETUP_BRANCH,
  deploySetupPullRequestBody,
  publishDeploySetup,
  type RecoveryCopy,
} from "./publish";

const COPY_FILES = [".gitattributes", "opscrew/.sops.yaml", "opscrew/secrets.sops.json"];
const OPEN = { number: 7, url: "https://github.com/acme/shop/pull/7" };

/** A provisioned project (git, plan, OpsCrew's local files) whose sops is the fake. */
async function provisioned() {
  const project = await createProject();
  const keys = await mkdtemp(join(tmpdir(), "opscrew-publish-keys-"));
  const sops = new FakeSops();
  /** Which approvals the user refuses, and whether git cannot diff the branch against its base. */
  const world = { deny: (_request: { kind: string; title: string }) => false, failDiff: false };
  const handler = new ScriptedApprovalHandler((request) => !world.deny(request));
  const inner = sops.runner(projectRunner());
  const runner: CommandRunner = {
    run: (command, args, options) =>
      world.failDiff && args.includes("merge-base") && !args.includes("--is-ancestor")
        ? Promise.resolve({ exitCode: 128, stdout: "", stderr: "fatal: no merge base" })
        : inner.run(command, args, options),
  };
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: { OPSCREW_HOME: join(project.root, ".home-opscrew"), OPSCREW_SOPS_BIN: FAKE_SOPS },
    runner,
    approvalHandler: handler,
  });
  await writeLocal(deps, provisionedFiles());
  const github = new FakeGitHub();
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const workflowPath = plan.cicd.workflowPath;
  const publish = (
    options: {
      keyOut?: string;
      recipient?: string;
      paths?: string[];
      recoveryCopy?: RecoveryCopy;
      secretsStored?: boolean;
      agentNote?: string;
    } = {},
  ) =>
    publishDeploySetup(deps, {
      git: gitClient(deps),
      github: { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
      plan,
      paths: options.paths ?? ["opscrew/plan.yaml"],
      push: true,
      ...(options.keyOut !== undefined ? { recovery: { keyOut: async () => options.keyOut } } : {}),
      ...(options.recipient !== undefined
        ? { recovery: { recipient: async () => options.recipient } }
        : {}),
      ...(options.recoveryCopy !== undefined ? { recoveryCopy: options.recoveryCopy } : {}),
      ...(options.secretsStored !== undefined ? { secretsStored: options.secretsStored } : {}),
      ...(options.agentNote !== undefined ? { agentNote: options.agentNote } : {}),
    });
  /** Writes the deploy workflow (`content`), which the first setup adds. */
  const writeWorkflow = async (content = "name: deploy\n") => {
    await mkdir(join(project.root, ".github", "workflows"), { recursive: true });
    await writeFile(join(project.root, workflowPath), content);
  };
  /** The first setup's run: the plan and the deploy workflow. */
  const firstSetup = async (options: Omit<Parameters<typeof publish>[0], "paths"> = {}) => {
    await writeWorkflow();
    return publish({ ...options, paths: ["opscrew/plan.yaml", workflowPath] });
  };
  /** The files of the last commit. */
  const committed = async () =>
    (await project.git(project.root, "show", "--name-only", "--format=", "HEAD")).split("\n");
  /** Merges the deploy branch into main, as merging its pull request does, and leaves it. */
  const merge = async () => {
    await project.git(project.root, "checkout", "-q", "main");
    await project.git(project.root, "merge", "-q", DEPLOY_SETUP_BRANCH);
    await project.git(project.root, "branch", "-q", "-D", DEPLOY_SETUP_BRANCH);
    github.pulls.length = 0;
  };
  /**
   * After the first setup is merged, a run that adds the runbook opens its pull request on
   * `-2` (the merged branch is still on GitHub), which then stays open.
   */
  const openRunbookPull = async () => {
    await firstSetup();
    await merge();
    await writeFile(join(project.root, "opscrew", "RUNBOOK.md"), "# Runbook\n");
    const { branch } = await publish({ paths: ["opscrew/RUNBOOK.md"] });
    expect(branch).toBe(`${DEPLOY_SETUP_BRANCH}-2`);
    expect(github.pulls.map((pull) => pull.title)).toEqual([
      "OpsCrew: the runbook and reports for shop",
    ]);
    github.openPulls.set(branch, OPEN);
    return branch;
  };
  /** A further run on the open pull request's branch that adds `opscrew/.sops.yaml`. */
  const addSopsConfig = () =>
    publish({
      paths: ["opscrew/RUNBOOK.md"],
      recoveryCopy: {
        files: [{ path: "opscrew/.sops.yaml", content: "creation_rules: []\n", kind: "doc" }],
      },
    });
  return {
    ...project,
    deps,
    keys,
    sops,
    handler,
    github,
    plan,
    world,
    workflowPath,
    publish,
    writeWorkflow,
    firstSetup,
    committed,
    merge,
    openRunbookPull,
    addSopsConfig,
  };
}

type Provisioned = Awaited<ReturnType<typeof provisioned>>;

/** The first setup's title, body and commit message. */
async function expectFirstSetup(p: Provisioned) {
  expect(p.github.pulls[0]?.title).toBe("OpsCrew: deployment infrastructure for shop");
  expect(p.github.pulls[0]?.body).toContain(
    "This pull request adds the deployment setup that OpsCrew generated from `opscrew/plan.yaml` for **shop**",
  );
  expect(await p.git(p.root, "log", "-1", "--format=%s")).toBe(
    "chore(opscrew): deployment infrastructure for shop",
  );
}

describe.skipIf(!findExecutable("git"))("publishDeploySetup's pull request text", () => {
  it("the first setup keeps its title, body and commit message", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await expectFirstSetup(p);
  });

  it("is the first setup's when main has the plan already, as `opscrew adapt` commits it", async () => {
    const p = await provisioned();
    await p.git(p.root, "add", "opscrew/plan.yaml");
    await p.git(p.root, "commit", "-q", "-m", "adapt");
    await p.firstSetup();
    expect(await p.committed()).toEqual([p.workflowPath]);
    await expectFirstSetup(p);
  });

  it("a run that adds only the recovery copy's keys says so, never the first setup's text", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    await writeFile(join(p.root, ".gitattributes"), "* text=auto\n");
    await p.git(p.root, "add", ".gitattributes");
    await p.git(p.root, "commit", "-q", "-m", "attributes");
    await p.publish({
      recoveryCopy: {
        files: [
          { path: "opscrew/.sops.yaml", content: "creation_rules: []\n", kind: "doc" },
          {
            path: ".gitattributes",
            content: "* text=auto\nopscrew/secrets.sops.json -text\nopscrew/.sops.yaml -text\n",
            kind: "doc",
          },
        ],
      },
    });
    expect((await p.committed()).sort()).toEqual([".gitattributes", "opscrew/.sops.yaml"]);
    const pull = p.github.pulls[0];
    expect(pull?.title).toBe("OpsCrew: the recovery copy's keys for shop");
    expect(pull?.body).toContain("- **Recovery copy:** the keys that open it change\n");
    expect(pull?.body).not.toContain("adds the deployment setup");
    expect(pull?.body).not.toContain("infrastructure code");
    expect(pull?.body).not.toContain("Review checklist");
    expect(await p.git(p.root, "log", "-1", "--format=%s")).toBe(
      "chore(opscrew): the recovery copy's keys for shop",
    );
  });

  it("a second run with an open pull request pushes to it and updates its title and body", async () => {
    const p = await provisioned();
    const branch = await p.openRunbookPull();

    const published = await p.addSopsConfig();
    expect(published).toMatchObject({ branch, pushed: true, prUrl: OPEN.url });
    // No new branch and no new pull request: the open one has both runs' files.
    expect(p.github.pulls).toHaveLength(1);
    expect(await p.git(p.root, "branch", "--list", `${DEPLOY_SETUP_BRANCH}*`)).toBe(`* ${branch}`);
    expect(await p.git(p.bare, "show", "--name-only", "--format=", branch)).toBe(
      "opscrew/.sops.yaml",
    );
    expect(p.github.pullUpdates).toHaveLength(1);
    const update = p.github.pullUpdates[0];
    expect(update?.number).toBe(7);
    expect(update?.title).toBe("OpsCrew: update the deployment of shop");
    expect(update?.body).toContain("- **Recovery copy:** the keys that open it change\n");
    expect(update?.body).toContain("- **Files OpsCrew writes:** the runbook and reports change");
    expect(p.handler.requests.at(-1)).toMatchObject({
      kind: "pull-request",
      title: `Update the open pull request ${OPEN.url} to "OpsCrew: update the deployment of shop"`,
    });
    expect(p.deps.audit.entries).toContainEqual(
      expect.objectContaining({
        kind: "git",
        action: "pull-request-update",
        target: OPEN.url,
        decision: "approved",
      }),
    );
    expect(await p.git(p.root, "log", "-1", "--format=%s")).toBe(
      "chore(opscrew): the recovery copy's keys for shop",
    );
  });

  it("counts the user's own files on the branch, never as OpsCrew's", async () => {
    const p = await provisioned();
    await p.openRunbookPull();
    await mkdir(join(p.root, ".github", "workflows"), { recursive: true });
    await writeFile(join(p.root, ".github", "workflows", "ci.yml"), "name: ci\n");
    await writeFile(join(p.root, "README.md"), "# Shop\n");
    await p.git(p.root, "add", ".github/workflows/ci.yml", "README.md");
    await p.git(p.root, "commit", "-q", "-m", "user's own");

    await p.addSopsConfig();
    const body = p.github.pullUpdates[0]?.body;
    expect(body).toContain("- **Other files:** 2 that OpsCrew doesn't write change too\n");
    expect(body).toContain("- **Files OpsCrew writes:** the runbook and reports change");
    expect(body).not.toContain("the deploy pipeline change");
    expect(body).not.toContain("Checked by OpsCrew");
  });

  it("names the variables a run adds, and keeps what the user wrote around its part", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    const withVariables = (...names: string[]) =>
      writeArtifact("plan", p.deps.paths.files.plan, {
        ...p.plan,
        app: {
          ...p.plan.app,
          env: [
            ...p.plan.app.env,
            ...names.map((name) => ({ name, secret: true, source: "user" as const })),
          ],
        },
      });
    await withVariables("APP_OAUTH_CLIENT_ID", "APP_OAUTH_CLIENT_SECRET");
    const { branch } = await p.publish();
    const pull = p.github.pulls[0];
    expect(pull?.title).toBe("OpsCrew: add 2 environment variables for shop");
    expect(pull?.body).toContain(
      "**What changes**\n- **Environment variables added:** `APP_OAUTH_CLIENT_ID` (secret), `APP_OAUTH_CLIENT_SECRET` (secret)\n\nMerging this deploys the app.\n",
    );
    expect(await p.git(p.root, "log", "-1", "--format=%s")).toBe(
      "chore(opscrew): add 2 environment variables for shop",
    );

    const text = `Ask the team first.\n\n${pull?.body}\n\nSee the ticket.`;
    p.github.openPulls.set(branch, { ...OPEN, title: "Sign-in for the shop", body: text });
    await withVariables("APP_OAUTH_CLIENT_ID", "APP_OAUTH_CLIENT_SECRET", "APP_OAUTH_ISSUER");
    await p.publish();
    const update = p.github.pullUpdates.at(-1);
    expect(update?.title).toBe("Sign-in for the shop");
    expect(update?.body.startsWith("Ask the team first.\n\n<!-- opscrew:begin")).toBe(true);
    expect(update?.body.endsWith("<!-- opscrew:end -->\n\nSee the ticket.")).toBe(true);
    expect(update?.body).toContain("`APP_OAUTH_ISSUER` (secret)");
    expect(update?.body.match(/opscrew:begin/g)).toHaveLength(1);
  });

  it("keeps the open pull request's title and body when the update is refused", async () => {
    const p = await provisioned();
    await p.openRunbookPull();
    p.world.deny = (request) => request.title.startsWith("Update the open pull request");

    const published = await p.addSopsConfig();
    expect(published).toMatchObject({ pushed: true, prUrl: OPEN.url });
    expect(p.github.pullUpdates).toEqual([]);
    expect(p.deps.reporter.text()).toContain(
      `Pushed to the open pull request ${OPEN.url}; its title and body stay as they were.`,
    );
    expect(p.deps.audit.entries.map((entry) => entry.action)).not.toContain("pull-request-update");
  });

  it("an open first setup keeps its recovery copy line when a later run updates it", async () => {
    const p = await provisioned();
    await p.firstSetup({ keyOut: join(p.keys, "age-key.txt") });
    p.github.openPulls.set(DEPLOY_SETUP_BRANCH, OPEN);
    await writeFile(join(p.root, "opscrew", "RUNBOOK.md"), "# Runbook\n");
    await p.publish({ paths: ["opscrew/plan.yaml", p.workflowPath, "opscrew/RUNBOOK.md"] });
    expect(await p.committed()).toEqual(["opscrew/RUNBOOK.md"]);
    const update = p.github.pullUpdates[0];
    expect(update?.title).toBe("OpsCrew: deployment infrastructure for shop");
    expect(update?.body).toContain(
      "- `opscrew/secrets.sops.json`: an encrypted copy of what OpsCrew keeps on your computer for this app",
    );
  });

  it("a later run says which kinds of files change, with the pinned-actions check for a workflow", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    await mkdir(join(p.root, "opscrew/infra/prod"), { recursive: true });
    await writeFile(join(p.root, "opscrew/infra/prod/main.tf"), "terraform {}\n");
    await mkdir(join(p.root, "opscrew/runtime"), { recursive: true });
    await writeFile(join(p.root, "opscrew/runtime/compose.yaml"), "services: {}\n");
    await writeFile(join(p.root, "opscrew/RUNBOOK.md"), "# Runbook\n");
    await p.writeWorkflow("name: deploy v2\n");
    await p.publish({
      paths: [
        "opscrew/infra/prod/main.tf",
        "opscrew/runtime/compose.yaml",
        "opscrew/RUNBOOK.md",
        p.workflowPath,
      ],
    });
    const pull = p.github.pulls[0];
    expect(pull?.title).toBe("OpsCrew: update the deployment of shop");
    expect(pull?.body).toContain(
      "- **Files OpsCrew writes:** the deploy pipeline, the infrastructure code, the files the app runs with and the runbook and reports change; no setting changes\n\nMerging this deploys the app.\n",
    );
    expect(pull?.body).not.toContain("`opscrew/infra/prod/main.tf`");
    // The test workflow uses no action: nothing to pin, no owner to trust.
    expect(pull?.body).toContain(
      "Checked by OpsCrew:\n- [x] Every action the workflow uses is pinned to a commit SHA.",
    );
    expect(pull?.body).not.toContain("For you to check");
    expect(pull?.body).not.toContain("firewall");
    expect(await p.git(p.root, "log", "-1", "--format=%s")).toBe(
      "chore(opscrew): update the deployment of shop",
    );
  });

  it("describes the branch against main as last fetched from GitHub, not a stale local main", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    // This clone fetched main with the first setup, but its own main is still behind it.
    await p.git(p.root, "update-ref", "refs/remotes/origin/main", "main");
    await p.git(p.root, "checkout", "-q", "-b", `${DEPLOY_SETUP_BRANCH}-2`);
    await p.git(p.root, "branch", "-q", "-f", "main", "main~1");
    await writeFile(join(p.root, "opscrew", "RUNBOOK.md"), "# Runbook\n");
    await p.publish({ paths: ["opscrew/plan.yaml", p.workflowPath, "opscrew/RUNBOOK.md"] });
    expect(p.github.pulls[0]?.title).toBe("OpsCrew: the runbook and reports for shop");
    expect(p.github.pulls[0]?.body).not.toContain(p.workflowPath);
  });

  it("when git cannot diff the branch, a new pull request says what this commit changes", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    p.world.failDiff = true;
    await writeFile(join(p.root, "opscrew", "RUNBOOK.md"), "# Runbook\n");
    const published = await p.publish({ paths: ["opscrew/RUNBOOK.md"] });
    expect(published).toMatchObject({ pushed: true, prUrl: OPEN.url });
    expect(p.github.pulls[0]?.title).toBe("OpsCrew: the runbook and reports for shop");
    expect(p.deps.reporter.text()).toContain(
      `OpsCrew could not tell what ${DEPLOY_SETUP_BRANCH}-2 changes since it left main (git merge-base failed: fatal: no merge base).`,
    );
  });

  it("when git cannot diff the branch, an open pull request keeps its title and body", async () => {
    const p = await provisioned();
    await p.openRunbookPull();
    p.world.failDiff = true;
    const published = await p.addSopsConfig();
    expect(published).toMatchObject({ pushed: true, prUrl: OPEN.url });
    expect(p.github.pullUpdates).toEqual([]);
    expect(p.deps.reporter.text()).toContain(
      `Pushed to the open pull request ${OPEN.url}; its title and body stay as they were.`,
    );
  });
});

describe.skipIf(!findExecutable("git"))("publishDeploySetup and the plan's records", () => {
  /** What `opscrew verify` and `opscrew provision` record after the first deploy. */
  const record = (p: Provisioned) =>
    writeArtifact("plan", p.deps.paths.files.plan, {
      ...p.plan,
      updatedAt: "2026-11-08T10:00:00.000Z",
      deployment: {
        ...p.plan.deployment,
        firstDeployAt: "2026-11-08T09:00:00.000Z",
        lastApplyAt: "2026-11-08T08:00:00.000Z",
      },
    });

  it("opens no pull request when only the plan's records changed; they go with the next change", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    const head = await p.git(p.root, "rev-parse", "HEAD");
    await record(p);

    const published = await p.publish();
    expect(published).toMatchObject({ published: false, pushed: false, branch: "main" });
    expect(p.github.pulls).toEqual([]);
    expect(await p.git(p.root, "rev-parse", "HEAD")).toBe(head);
    expect(await p.git(p.root, "diff", "--cached", "--name-only")).toBe("");
    expect(p.deps.reporter.text()).toContain(
      "Only the plan's records changed (such as when the app was first deployed), so OpsCrew opened no pull request: opscrew/plan.yaml goes with the next change.",
    );
    // This computer keeps the record, so verify and status read it as before.
    const onDisk = await readArtifact("plan", p.deps.paths.files.plan);
    expect(onDisk.deployment.firstDeployAt).toBe("2026-11-08T09:00:00.000Z");

    // The next change takes the plan file with it.
    await writeFile(join(p.root, "opscrew", "RUNBOOK.md"), "# Runbook\n");
    await p.publish({ paths: ["opscrew/plan.yaml", "opscrew/RUNBOOK.md"] });
    expect((await p.committed()).sort()).toEqual(["opscrew/RUNBOOK.md", "opscrew/plan.yaml"]);
    expect(p.github.pulls[0]?.body).toContain("- **OpsCrew's records:** brought up to date\n");
  });

  it("still pushes an earlier commit whose push was refused", async () => {
    const p = await provisioned();
    p.world.deny = (request) => request.kind === "git-push";
    await p.firstSetup();
    expect(p.github.pulls).toEqual([]);
    p.world.deny = () => false;
    await record(p);

    const published = await p.publish();
    expect(published).toMatchObject({ branch: DEPLOY_SETUP_BRANCH, pushed: true });
    // The refused commit goes out with the records' own.
    expect(
      (await p.git(p.bare, "log", "-2", "--format=%s", DEPLOY_SETUP_BRANCH)).split("\n"),
    ).toEqual([
      "chore(opscrew): the deployment plan for shop",
      "chore(opscrew): deployment infrastructure for shop",
    ]);
    expect(p.github.pulls.map((pull) => pull.title)).toEqual([
      "OpsCrew: deployment infrastructure for shop",
    ]);
  });

  it("opens one for deployment.webPortsOpenTo, which a second computer reads there, when the committed plan doesn't say the same (108)", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    await writeArtifact("plan", p.deps.paths.files.plan, {
      ...p.plan,
      deployment: { ...p.plan.deployment, webPortsOpenTo: "cloudflare" },
    });
    await p.publish();
    expect(await p.committed()).toEqual(["opscrew/plan.yaml"]);
    expect(p.github.pulls).toHaveLength(1);
  });

  it("opens one when the plan changed beyond its records", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    await writeArtifact("plan", p.deps.paths.files.plan, {
      ...p.plan,
      app: { ...p.plan.app, port: 8080 },
    });
    await p.publish();
    expect(await p.committed()).toEqual(["opscrew/plan.yaml"]);
    expect(p.github.pulls[0]?.title).toBe("OpsCrew: the deployment plan for shop");
  });
});

describe.skipIf(!findExecutable("git"))("another command on the first setup's branch", () => {
  /** An open first setup with a recovery copy, whose key `rotate` then replaces. */
  async function rotated(
    options: {
      forget?: boolean;
      recorded?: boolean;
      merged?: boolean;
      before?: (p: Provisioned) => Promise<void>;
    } = {},
  ) {
    const p = await provisioned();
    await p.firstSetup({
      keyOut: join(p.keys, "age-key.txt"),
      secretsStored: false,
    });
    const [first] = p.github.pulls;
    if (options.merged === true) await p.merge();
    else p.github.openPulls.set(DEPLOY_SETUP_BRANCH, { ...OPEN, ...first });
    if (options.forget === true) {
      await rm(join(p.deps.paths.projectHomeDir, "pull_request_notes.json"));
    }
    if (options.recorded === true) {
      await writeFile(
        p.deps.paths.files.deploySecrets,
        JSON.stringify({ host: "203.0.113.10", repo: "acme/shop", names: ["OPSCREW_HOST"] }),
      );
    }
    await options.before?.(p);
    await publishRotatedKey(p.deps, {
      git: gitClient(p.deps),
      repository: { api: p.github, owner: "acme", repo: "shop", defaultBranch: "main" },
      plan: p.plan,
      keyOut: join(p.keys, "new.txt"),
      backup: null,
    });
    return { first, update: p.github.pullUpdates.at(-1), opened: p.github.pulls[0] };
  }

  it("adds its own words above the setup's, which stay whole", async () => {
    const { first, update } = await rotated();
    expect(update?.title).toBe("OpsCrew: deployment infrastructure for shop");
    const body = update?.body ?? "";
    expect(body).toContain(
      "moves the encrypted recovery copy of this app's secrets to a new age key. The backup key is dropped.",
    );
    expect(body).toContain("Older commits of opscrew/secrets.sops.json can still be opened");
    expect(body).toContain(
      "**Before merging, run `opscrew provision` in a terminal in the project directory.**",
    );
    // Every line the first setup had is still there.
    for (const line of (first?.body ?? "").split("\n")) expect(body).toContain(line);
  });

  it("says to run provision first on a computer that doesn't know whether the secrets are stored", async () => {
    const { update } = await rotated({ forget: true });
    expect(update?.body).toContain(
      "This pull request adds the deployment setup that OpsCrew generated from `opscrew/plan.yaml` for **shop**",
    );
    expect(update?.body).toContain(
      "**Before merging, run `opscrew provision` in a terminal in the project directory.**",
    );
  });

  it("takes this computer's record of the deploy secrets where the notes are gone", async () => {
    const needed = "OpsCrew has no record of storing the deploy secrets";
    const open = await rotated({ forget: true, recorded: true });
    expect(open.update?.body).toContain("and the deploy secrets are stored in GitHub Actions");
    expect(open.update?.body).not.toContain(needed);

    // So does a later pull request, whose branch has no provision's notes.
    const unknown = await rotated({ merged: true });
    expect(unknown.opened?.title).toBe("Rotate the recovery copy's key");
    expect(unknown.opened?.body).toContain(needed);
    expect(unknown.opened?.body).toContain("**Before merging, run `opscrew provision` in a");
    const known = await rotated({ merged: true, recorded: true });
    expect(known.opened?.title).toBe("Rotate the recovery copy's key");
    expect(known.opened?.body).not.toContain("Before merging");
  });

  it("checks the files the branch changes now, never repeating an earlier run's answer", async () => {
    const secret = fakeSecret("stripe-live-key", "publish");
    const { first, update } = await rotated({
      before: async (p) => {
        await writeFile(join(p.root, "pay.js"), `const key = "${secret}";\n`);
        await p.git(p.root, "add", "pay.js");
        await p.git(p.root, "commit", "-q", "-m", "user's own");
      },
    });
    const clean = "OpsCrew's secret rules found no secret value";
    expect(first?.body).toContain(clean);
    expect(update?.body).not.toContain(clean);
    expect(update?.body).toMatch(/- \[ \] OpsCrew's secret rules flagged `[^`]+` in `pay\.js`/);
    expect(update?.body).not.toContain(secret);
  });

  it("keeps what an earlier run said of OpsCrew's agent", async () => {
    const p = await provisioned();
    await p.firstSetup({ agentNote: "It installs OpsCrew's read-only agent." });
    p.github.openPulls.set(DEPLOY_SETUP_BRANCH, { ...OPEN, ...p.github.pulls[0] });
    await writeFile(join(p.root, "opscrew", "RUNBOOK.md"), "# Runbook\n");
    await p.publish({ paths: ["opscrew/RUNBOOK.md"] });
    expect(p.github.pullUpdates.at(-1)?.body).toContain("It installs OpsCrew's read-only agent.");
  });

  it("names the first setup of another environment, with what it needs before the merge", async () => {
    const p = await provisioned();
    await p.firstSetup();
    p.github.openPulls.set(DEPLOY_SETUP_BRANCH, { ...OPEN, ...p.github.pulls[0] });
    const workflowPath = ".github/workflows/opscrew-deploy-staging.yml";
    const staging = DeployPlanSchema.parse({
      ...p.plan,
      app: { ...p.plan.app, name: "shop-staging" },
      environment: { name: "staging", deploySource: { from: "main" }, runner: "github" },
      cicd: { ...p.plan.cicd, workflowPath },
    });
    const deps = { ...p.deps, paths: appPaths(p.deps.paths, undefined, "staging") };
    await writeArtifact("plan", deps.paths.files.plan, staging);
    await writeFile(join(p.root, workflowPath), "name: deploy staging\n");
    await publishDeploySetup(deps, {
      git: gitClient(deps),
      github: { api: p.github, owner: "acme", repo: "shop", defaultBranch: "main" },
      plan: staging,
      paths: ["opscrew/environments/staging/plan.yaml", workflowPath],
      push: true,
      secretsStored: false,
    });
    expect(p.github.pullUpdates.at(-1)?.body).toContain(
      "This pull request is the first setup of `prod` too.",
    );

    // And the other way around, with what staging still needs.
    await writeFile(join(p.root, "opscrew", "RUNBOOK.md"), "# Runbook\n");
    await p.publish({ paths: ["opscrew/RUNBOOK.md"] });
    const body = p.github.pullUpdates.at(-1)?.body;
    expect(body).toContain("This pull request is the first setup of `staging` too.");
    expect(body).toContain("**Before merging, run `opscrew provision --env staging` in a terminal");
  });
});

describe.skipIf(!findExecutable("git"))("publishDeploySetup while deploys may be paused", () => {
  const PAUSED = JSON.stringify({
    "shop/prod": { reason: "move", since: "2026-10-11T12:00:00.000Z" },
  });

  /** A later run after the merged first setup, which opens a new pull request. */
  async function later(prepare: (github: FakeGitHub) => void) {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    prepare(p.github);
    await p.writeWorkflow("name: deploy v2\n");
    const published = await p.publish({ paths: [p.workflowPath] });
    return { ...p, published, body: p.github.pulls[0]?.body };
  }

  it("says so instead of that the merge deploys, whichever command publishes", async () => {
    const { body, published } = await later((github) => {
      github.variables.set("OPSCREW_DEPLOY_PAUSED", PAUSED);
    });
    expect(published.paused).toMatchObject({ reason: "move" });
    expect(body).toContain("The deploys of `prod` are paused for a move's maintenance window.");
    expect(body).not.toContain("Merging this deploys the app");
  });

  it("publishes and warns once when GitHub can't say", async () => {
    let reads = 0;
    const { body, published, deps } = await later((github) => {
      github.getRepoVariable = async () => {
        reads += 1;
        throw new OpsCrewError("PROVIDER_ERROR", "GitHub answered 502.");
      };
    });
    expect(published).toMatchObject({ pushed: true, paused: "unknown" });
    expect(reads).toBe(1);
    expect(body).toContain("Merging this deploys the app, unless its deploys are paused.");
    expect(
      deps.reporter.lines.filter(({ message }) => message.includes("whether the deploys are")),
    ).toEqual([
      {
        level: "warn",
        message:
          'OpsCrew could not read whether the deploys are paused (GitHub answered 502), so it says "unless its deploys are paused".',
      },
    ]);
  });

  it("says it without a warning when the token may not read it", async () => {
    const { body, deps } = await later((github) => {
      github.getRepoVariable = async () => {
        throw new OpsCrewError("CREDENTIALS_INVALID", "no Variables: read");
      };
    });
    expect(body).toContain("Merging this deploys the app, unless its deploys are paused.");
    expect(deps.reporter.text()).not.toContain("whether the deploys are paused");
  });
});

describe.skipIf(!findExecutable("git"))("publishDeploySetup and new values", () => {
  const NEW = "New values for";
  const values = (app: Record<string, string>) => ({ app, build: {} });

  it("names them once, in the commit that carries the recovery copy", async () => {
    const p = await provisioned();
    await p.firstSetup();
    await p.merge();
    await noteNewValues(p.deps, values({ API_KEY: "a" }), values({ API_KEY: "b" }));

    // A commit without the copy brings no value: nothing is said, and the name waits.
    await writeFile(join(p.root, "opscrew", "RUNBOOK.md"), "# Runbook\n");
    const { branch } = await p.publish({ paths: ["opscrew/RUNBOOK.md"] });
    expect(await p.git(p.root, "log", "-1", "--format=%B")).not.toContain("OpsCrew-New-Values");
    expect(p.github.pulls[0]?.body).not.toContain(NEW);

    p.github.openPulls.set(branch, { ...OPEN, ...p.github.pulls[0] });
    await p.publish({ keyOut: join(p.keys, "age-key.txt") });
    expect(await p.git(p.root, "log", "-1", "--format=%B")).toContain(
      "OpsCrew-New-Values: prod: API_KEY",
    );
    expect(p.github.pullUpdates.at(-1)?.body).toMatch(/New values for[^\n]*`API_KEY`/);

    // A further run brings none, and the pull request still names the first one's.
    await writeFile(join(p.root, "opscrew", "RUNBOOK.md"), "# Runbook v2\n");
    await p.publish({ paths: ["opscrew/RUNBOOK.md"] });
    expect(await p.git(p.root, "log", "-1", "--format=%B")).not.toContain("OpsCrew-New-Values");
    expect(p.github.pullUpdates.at(-1)?.body).toMatch(/New values for[^\n]*`API_KEY`/);
  });
});

describe.skipIf(!findExecutable("git"))("publishDeploySetup and the recovery copy", () => {
  it("commits the copy, .sops.yaml and .gitattributes with the deployment files when the copy changed", async () => {
    const p = await provisioned();
    const keyOut = join(p.keys, "age-key.txt");
    const published = await p.publish({ keyOut });
    expect(published).toMatchObject({ branch: DEPLOY_SETUP_BRANCH, pushed: true });
    expect((await p.committed()).sort()).toEqual([...COPY_FILES, "opscrew/plan.yaml"].sort());

    const push = p.handler.requests.find((r) => r.kind === "git-push");
    for (const file of COPY_FILES) expect(push?.details).toContain(`  ${file}`);
    expect(p.github.pulls[0]?.body).toContain(
      "- **Deployment plan:** `opscrew/plan.yaml` is new\n- **Recovery copy:** added\n",
    );
    expect(p.deps.reporter.text()).toContain(`OpsCrew wrote your new age key to ${keyOut}.`);

    // Only the key file holds the key; nothing shown, audited or committed has it or a value.
    const identity = (await readFile(keyOut, "utf8")).split("\n")[2] as string;
    const committedText = (
      await Promise.all(COPY_FILES.map((file) => readFile(join(p.root, file), "utf8")))
    ).join("\n");
    const shown = [
      p.deps.reporter.text(),
      JSON.stringify(p.deps.audit.entries),
      JSON.stringify(p.handler.requests),
      JSON.stringify(p.github.pulls),
      committedText,
    ].join("\n");
    for (const secret of [identity, ...Object.values(VALUES)]) expect(shown).not.toContain(secret);

    // Nothing changed since: the next commit has no copy, and no key is asked for.
    await p.git(p.root, "checkout", "-q", "main");
    await p.git(p.root, "merge", "-q", DEPLOY_SETUP_BRANCH);
    await p.git(p.root, "branch", "-q", "-D", DEPLOY_SETUP_BRANCH);
    p.github.pulls.length = 0;
    await writeFile(join(p.root, "opscrew", "RUNBOOK.md"), "# Runbook\n");
    await p.publish({ paths: ["opscrew/RUNBOOK.md"] });
    expect(await p.committed()).toEqual(["opscrew/RUNBOOK.md"]);
    expect(p.github.pulls[0]?.body).not.toContain("opscrew/secrets.sops.json");
    expect(p.sops.calls).toHaveLength(1);
  });

  it("names a legacy own key whole", async () => {
    const p = await provisioned();
    const own = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
    await p.publish({ recipient: own });
    expect(p.deps.reporter.text()).toContain(
      `The recovery copy of this app's secrets is encrypted to your own age key ${own}; only that key (or your backup key) opens it.`,
    );
  });

  it.skipIf(!agePostQuantumAvailable())(
    "names a post-quantum own key short, never its first 18 characters (needs Node.js 24.15 or later)",
    async () => {
      const p = await provisioned();
      const own = generateAgeIdentity(undefined, { postQuantum: true }).recipient;
      await p.publish({ recipient: own });
      const said = p.deps.reporter.text();
      expect(said).toContain(
        `The recovery copy of this app's secrets is encrypted to your own age key ${shortAgeRecipient(own)}; only that key (or your backup key) opens it.`,
      );
      expect(said).not.toContain(own.slice(0, 18));
      // The files keep the full key.
      expect(await readFile(join(p.root, "opscrew", ".sops.yaml"), "utf8")).toContain(own);
    },
  );

  it("without a file for the first key: the deployment files go out alone, with a warning", async () => {
    const p = await provisioned();
    await p.publish();
    expect(await p.committed()).toEqual(["opscrew/plan.yaml"]);
    expect(p.deps.reporter.lines).toContainEqual({
      level: "warn",
      message: expect.stringContaining(
        "OpsCrew has made no encrypted recovery copy of this app's secrets yet",
      ),
    });
    expect(p.sops.calls).toEqual([]);
  });

  it("stops before committing anything when another computer updated the copy", async () => {
    const p = await provisioned();
    await writeFile(join(p.root, "opscrew", "secrets.sops.json"), "{}\n");
    const before = await p.git(p.root, "rev-parse", "HEAD");
    await expect(p.publish({ keyOut: join(p.keys, "age-key.txt") })).rejects.toMatchObject({
      code: "SECRETS_COPY_CHANGED_ELSEWHERE",
    });
    expect(await p.git(p.root, "rev-parse", "HEAD")).toBe(before);
    expect(p.github.pulls).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("publishDeploySetup and the user's checkout", () => {
  it("commits only OpsCrew's paths, keeps the user's changes, and says how to get back", async () => {
    const p = await provisioned();
    await writeFile(join(p.root, "notes.txt"), "staged draft\n");
    await p.git(p.root, "add", "notes.txt");
    await writeFile(join(p.root, "Dockerfile"), "FROM node:24-alpine\nUSER node\n");

    await p.publish();
    expect(await p.committed()).toEqual(["opscrew/plan.yaml"]);
    const pushed = await p.git(p.bare, "show", "--name-only", "--format=", DEPLOY_SETUP_BRANCH);
    expect(pushed).toBe("opscrew/plan.yaml");
    // The user's staged file stays staged and their edit stays in the working tree.
    expect(await p.git(p.root, "diff", "--cached", "--name-only")).toBe("notes.txt");
    expect(await p.git(p.root, "diff", "--name-only")).toBe("Dockerfile");
    expect(await p.git(p.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe(DEPLOY_SETUP_BRANCH);
    expect(p.deps.reporter.text()).toContain(
      `Your checkout is on ${DEPLOY_SETUP_BRANCH}, where these files are. After the pull request is merged, run \`git switch main && git pull\` before you commit anything else.`,
    );
  });

  it("commits nothing when only the user's own changes are staged", async () => {
    const p = await provisioned();
    await p.publish();
    await p.git(p.root, "checkout", "-q", "main");
    await p.git(p.root, "merge", "-q", DEPLOY_SETUP_BRANCH);
    const before = await p.git(p.root, "rev-parse", "HEAD");
    await writeFile(join(p.root, "notes.txt"), "staged draft\n");
    await p.git(p.root, "add", "notes.txt");
    p.github.pulls.length = 0;
    const published = await p.publish();
    expect(published.published).toBe(false);
    expect(await p.git(p.root, "rev-parse", "HEAD")).toBe(before);
    expect(await p.git(p.root, "diff", "--cached", "--name-only")).toBe("notes.txt");
  });
});

describe.skipIf(!findExecutable("git"))("publishDeploySetup and the provider lock files", () => {
  const roots = ["opscrew/infra/prod", "opscrew/infra/prod-storage"];
  const lock = (root: string) => `${root}/.terraform.lock.hcl`;

  it("commits each initialised folder's lock file beside its IaC, and a changed one again", async () => {
    const p = await provisioned();
    for (const root of roots) {
      await mkdir(join(p.root, root), { recursive: true });
      await writeFile(join(p.root, root, "main.tf"), "terraform {}\n");
      await writeFile(join(p.root, lock(root)), "# lock v1\n");
    }
    // A folder OpsCrew has not initialised yet has no lock file to commit.
    await mkdir(join(p.root, "opscrew/infra/staging"), { recursive: true });
    await writeFile(join(p.root, "opscrew/infra/staging/main.tf"), "terraform {}\n");
    const paths = [...roots, "opscrew/infra/staging"].map((root) => `${root}/main.tf`);
    await p.publish({ paths });
    expect((await p.committed()).filter(Boolean).sort()).toEqual(
      [...paths, ...roots.map(lock)].sort(),
    );
    const push = p.handler.requests.find((r) => r.kind === "git-push");
    for (const root of roots) expect(push?.details).toContain(`  ${lock(root)}`);

    // A later provision whose init changed one lock file commits that change.
    await p.git(p.root, "checkout", "-q", "main");
    await p.git(p.root, "merge", "-q", DEPLOY_SETUP_BRANCH);
    await p.git(p.root, "branch", "-q", "-D", DEPLOY_SETUP_BRANCH);
    p.github.pulls.length = 0;
    await writeFile(join(p.root, lock("opscrew/infra/prod")), "# lock v2\n");
    await p.publish({ paths });
    expect((await p.committed()).filter(Boolean)).toEqual([lock("opscrew/infra/prod")]);
  });
});

describe("managed-cloud pull request text (061)", () => {
  const managedPlan = (
    target:
      | {
          provider: "aws";
          mode: "aws-managed";
          region: string;
          preset: "balanced";
          compute: "ecs-fargate";
          components: Record<string, unknown>;
        }
      | {
          provider: "azure";
          mode: "azure-managed";
          region: string;
          preset: "balanced";
          compute: "container-apps";
          components: Record<string, unknown>;
        }
      | {
          provider: "gcp";
          mode: "gcp-managed";
          region: string;
          preset: "balanced";
          compute: "cloud-run";
          components: Record<string, unknown>;
        },
  ) =>
    DeployPlanSchema.parse({
      ...testPlan(),
      dns: { provider: "none", proxied: false },
      target,
    });

  const CASES = [
    {
      name: "AWS",
      plan: () =>
        managedPlan({
          provider: "aws",
          mode: "aws-managed",
          region: "eu-central-1",
          preset: "balanced",
          compute: "ecs-fargate",
          components: {},
        }),
      expected: ["OPSCREW_AWS_DEPLOY_ROLE_ARN", "deploy_role_arn"],
    },
    {
      name: "Azure",
      plan: () =>
        managedPlan({
          provider: "azure",
          mode: "azure-managed",
          region: "westeurope",
          preset: "balanced",
          compute: "container-apps",
          components: {},
        }),
      expected: ["AZURE_CLIENT_ID", "deploy_client_id", "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID"],
    },
    {
      name: "Google Cloud",
      plan: () =>
        managedPlan({
          provider: "gcp",
          mode: "gcp-managed",
          region: "europe-west3",
          preset: "balanced",
          compute: "cloud-run",
          components: {},
        }),
      expected: [
        "GCP_WIF_PROVIDER",
        "wif_provider",
        "GCP_DEPLOY_SERVICE_ACCOUNT",
        "deploy_service_account",
        "GCP_PROJECT_ID",
      ],
    },
  ] as const;

  it.each(CASES)(
    "lists required GitHub Actions OIDC repository variables before merging for $name",
    ({ plan, expected }) => {
      const body = deploySetupPullRequestBody(plan(), "0.2.14", { secretsStored: false });
      expect(body).toContain("Before merging, add these GitHub Actions repository variables");
      for (const token of expected) expect(body).toContain(token);
      expect(body).not.toContain("**Merging this pull request deploys the app");
      expect(body).not.toContain("deploy secrets are stored in GitHub Actions");
    },
  );

  it("says what the app still needs before its first deploy", () => {
    const note = "Turn TLS on in the app's Redis client.";
    for (const { plan } of CASES) {
      expect(deploySetupPullRequestBody(plan(), "0.2.14", { appNote: note })).toContain(note);
    }
    const aws = CASES[0].plan();
    const target = { ...aws.target, compute: "ec2-compose" };
    const onHost = DeployPlanSchema.parse({ ...aws, target });
    expect(deploySetupPullRequestBody(onHost, "0.2.14", { appNote: note })).toContain(note);
  });

  it.skipIf(!findExecutable("git"))(
    "names the variables to add when an environment deployed before gets names of its own",
    async () => {
      const aws = CASES[0].plan();
      const plan = DeployPlanSchema.parse({
        ...aws,
        app: { ...aws.app, name: `${aws.app.name}-staging` },
        environment: { name: "staging" },
      });
      const project = await createProject(plan);
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: { OPSCREW_HOME: join(project.root, ".home-opscrew") },
        runner: projectRunner(),
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      const github = new FakeGitHub();
      const wf = plan.cicd.workflowPath;
      await mkdir(join(project.root, ".github", "workflows"), { recursive: true });
      await writeFile(join(project.root, wf), "name: deploy v1\n");
      await project.git(project.root, "add", "-A");
      await project.git(project.root, "commit", "-q", "-m", "deployed before");
      await project.git(project.root, "push", "-q", "origin", "main");
      await writeFile(join(project.root, wf), "name: deploy v2\n");
      await publishDeploySetup(deps, {
        git: gitClient(deps),
        github: { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
        plan,
        paths: [wf],
        push: true,
        secretsStored: false,
      });
      const body = github.pulls[0]?.body ?? "";
      expect(body).toContain("**What changes**");
      expect(body).toContain(
        "- `OPSCREW_STAGING_AWS_DEPLOY_ROLE_ARN`: from infrastructure output `deploy_role_arn`.",
      );
      expect(body).toContain(
        "Leave `OPSCREW_AWS_DEPLOY_ROLE_ARN` as it is: that name is for the first app's prod.",
      );
    },
  );

  it.skipIf(!findExecutable("git"))(
    "does not claim deploy secrets are stored on a later managed-cloud update pull request",
    async () => {
      const awsPlan = CASES[0].plan();
      const project = await createProject(awsPlan);
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: { OPSCREW_HOME: join(project.root, ".home-opscrew") },
        runner: projectRunner(),
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      const github = new FakeGitHub();
      const wf = awsPlan.cicd.workflowPath;
      await mkdir(join(project.root, ".github", "workflows"), { recursive: true });
      await writeFile(join(project.root, wf), "name: deploy v1\n");
      await publishDeploySetup(deps, {
        git: gitClient(deps),
        github: { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
        plan: awsPlan,
        paths: ["opscrew/plan.yaml", wf],
        push: true,
        secretsStored: false,
      });
      expect(github.pulls[0]?.body).toContain("OPSCREW_AWS_DEPLOY_ROLE_ARN");

      // Merge first setup, then publish an update PR.
      await project.git(project.root, "checkout", "-q", "main");
      await project.git(project.root, "merge", "-q", DEPLOY_SETUP_BRANCH);
      await project.git(project.root, "branch", "-q", "-D", DEPLOY_SETUP_BRANCH);
      github.pulls.length = 0;

      await writeFile(join(project.root, wf), "name: deploy v2\n");
      await publishDeploySetup(deps, {
        git: gitClient(deps),
        github: { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
        plan: awsPlan,
        paths: [wf],
        push: true,
        secretsStored: false,
      });
      const updateBody = github.pulls[0]?.body ?? "";
      expect(updateBody).toContain("OPSCREW_AWS_DEPLOY_ROLE_ARN");
      expect(updateBody).not.toContain("deploy secrets are stored in GitHub Actions");
      expect(updateBody).not.toContain("run `opscrew provision");
    },
  );

  it("describes the host's registry and rollback accurately for GitLab, Bitbucket and Azure Pipelines (#659)", () => {
    const base = testPlan();
    const gitlab = DeployPlanSchema.parse({
      ...base,
      cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
    });
    const gitlabBody = deploySetupPullRequestBody(gitlab, "0.2.18");
    expect(gitlabBody).toContain(
      "pushes it to GitLab's container registry and deploys it on every push to `main`, rolling back to the previous version when the deploy fails or is cancelled.",
    );
    expect(gitlabBody).not.toContain("GitHub Container Registry");

    const bitbucket = DeployPlanSchema.parse({
      ...base,
      cicd: { provider: "bitbucket-pipelines", registry: "bitbucket-packages", branch: "main" },
    });
    const bitbucketBody = deploySetupPullRequestBody(bitbucket, "0.2.18");
    expect(bitbucketBody).toContain(
      "pushes it to Bitbucket Packages and deploys it on every push to `main`, rolling back to the previous version when the deploy or health check fails.",
    );
    expect(bitbucketBody).not.toContain("GitHub Container Registry");

    const azure = DeployPlanSchema.parse({
      ...base,
      cicd: {
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
        branch: "main",
      },
    });
    const azureBody = deploySetupPullRequestBody(azure, "0.2.18");
    expect(azureBody).toContain(
      "pushes it to Azure Container Registry and deploys it on every push to `main`, rolling back to the previous version when the deploy fails or is canceled.",
    );
    expect(azureBody).not.toContain("GitHub Container Registry");
  });
});

describe.skipIf(!findExecutable("git"))("chooseDeployBranch UX (#717)", () => {
  it("uses options.again in stop hints instead of defaulting to `opscrew provision`", async () => {
    const p = await provisioned();
    await p.git(p.root, "push", "-q", "origin", "main");
    const ahead = await p.git(p.root, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "upstream");
    await p.git(p.root, "push", "-q", "origin", `${ahead}:refs/heads/main`);

    await expect(
      chooseDeployBranch(
        p.deps,
        gitClient(p.deps),
        { api: p.github, owner: "acme", repo: "shop", defaultBranch: "main" },
        p.plan,
        "provision",
        { again: "opscrew values set" },
      ),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: "Run `git pull`, then run `opscrew values set` again.",
    });
  });

  it("summarizes multiple stale local deploy-setup branches in one concise line while preserving single-branch wording", async () => {
    const single = await provisioned();
    await single.git(single.root, "push", "-q", "origin", "main");
    await single.git(single.root, "branch", DEPLOY_SETUP_BRANCH);

    const singleChosen = await chooseDeployBranch(
      single.deps,
      gitClient(single.deps),
      { api: single.github, owner: "acme", repo: "shop", defaultBranch: "main" },
      single.plan,
    );
    expect(singleChosen.branch).toBe(`${DEPLOY_SETUP_BRANCH}-2`);
    const singleInfos = single.deps.reporter.lines.filter((line) => line.level === "info");
    expect(singleInfos).toHaveLength(1);
    expect(singleInfos[0]?.message).toBe(
      `${DEPLOY_SETUP_BRANCH} is only in this clone, from an earlier run, and you are not on it, so OpsCrew leaves it alone.`,
    );

    const multi = await provisioned();
    await multi.git(multi.root, "push", "-q", "origin", "main");
    for (const suffix of ["", "-2", "-3", "-4", "-5"]) {
      await multi.git(multi.root, "branch", `${DEPLOY_SETUP_BRANCH}${suffix}`);
    }

    const multiChosen = await chooseDeployBranch(
      multi.deps,
      gitClient(multi.deps),
      { api: multi.github, owner: "acme", repo: "shop", defaultBranch: "main" },
      multi.plan,
    );
    expect(multiChosen.branch).toBe(`${DEPLOY_SETUP_BRANCH}-6`);
    const multiInfos = multi.deps.reporter.lines.filter((line) => line.level === "info");
    expect(multiInfos).toHaveLength(1);
    expect(multiInfos[0]?.message).toContain("5 local branches from earlier runs");
    expect(multiInfos[0]?.message).toContain(DEPLOY_SETUP_BRANCH);
  });

  it("skips an open PR targeting a different base branch and picks the next free branch (T12103)", async () => {
    const p = await provisioned();
    await p.git(p.root, "push", "-q", "origin", "main");
    await p.git(p.root, "checkout", "-q", "-b", DEPLOY_SETUP_BRANCH);
    await p.git(p.root, "push", "-q", "origin", DEPLOY_SETUP_BRANCH);
    await p.git(p.root, "checkout", "-q", "main");
    p.github.openPulls.set(DEPLOY_SETUP_BRANCH, {
      number: 21,
      url: "https://github.com/acme/shop/pull/21",
      head: DEPLOY_SETUP_BRANCH,
      base: "deploy/staging",
    });

    const chosen = await chooseDeployBranch(
      p.deps,
      gitClient(p.deps),
      { api: p.github, owner: "acme", repo: "shop", defaultBranch: "main" },
      p.plan,
    );
    expect(chosen.branch).toBe(`${DEPLOY_SETUP_BRANCH}-2`);
    expect(chosen.pullRequest).toBeUndefined();
    expect(p.deps.reporter.text()).toContain("into deploy/staging");
  });

  describe("a service's new image (124)", () => {
    const earlier = EARLIER_POSTGRES_PINS[0] as string;
    const compose = (image: string) =>
      `services:\n  db:\n    image: ${image}\n    restart: unless-stopped\n`;
    const PATHS = ["compose.yaml", "data-2/compose.yaml", "portainer-stack.yaml"].map(
      (name) => `opscrew/runtime/${name}`,
    );
    const write = async (p: Provisioned, image: string) => {
      for (const path of PATHS) {
        await mkdir(dirname(join(p.root, path)), { recursive: true });
        await writeFile(join(p.root, path), compose(image));
      }
    };
    /** The first setup with `image`, merged. */
    const merged = async (p: Provisioned, image: string) => {
      await write(p, image);
      await p.writeWorkflow();
      await p.publish({ paths: ["opscrew/plan.yaml", p.workflowPath, ...PATHS] });
      expect(p.github.pulls[0]?.body).not.toContain("new image");
      await p.merge();
    };
    const LINES = [
      "**These services get a new image and restart once, at the deploy after the merge.** The app can't reach them until they are up again. Their data stays where it is:",
      "",
      ...PATHS.map((path) => `- PostgreSQL \`db\` (\`${path}\`): 17.11 to 17.12`),
      "",
      "What to know before: https://docs.opscrew.dev/supply-chain/#when-an-image-changes",
    ].join("\n");

    it("is in a new pull request, and stays when a later run updates it", async () => {
      const p = await provisioned();
      await merged(p, earlier);
      await write(p, IMAGES.postgres.ref);
      const { branch } = await p.publish({ paths: PATHS });
      expect(p.github.pulls[0]?.body).toContain(LINES);

      p.github.openPulls.set(branch, OPEN);
      await writeFile(join(p.root, "opscrew/RUNBOOK.md"), "# Runbook\n");
      await p.publish({ paths: ["opscrew/RUNBOOK.md"] });
      expect(await p.committed()).toEqual(["opscrew/RUNBOOK.md"]);
      expect(p.github.pullUpdates.at(-1)?.body).toContain(LINES);
    });

    it("is there too when git cannot diff the branch", async () => {
      const p = await provisioned();
      await merged(p, earlier);
      await write(p, IMAGES.postgres.ref);
      p.world.failDiff = true;
      await p.publish({ paths: PATHS });
      expect(p.github.pulls[0]?.body).toContain(LINES);
    });

    it("is not there when the files change and no image does", async () => {
      const p = await provisioned();
      await merged(p, IMAGES.postgres.ref);
      for (const path of PATHS) {
        await writeFile(join(p.root, path), `# New.\n${compose(IMAGES.postgres.ref)}`);
      }
      await p.publish({ paths: PATHS });
      expect(p.github.pulls[0]?.body).toContain("**What changes**");
      expect(p.github.pulls[0]?.body).not.toMatch(/new image|restart/);
    });
  });
});
