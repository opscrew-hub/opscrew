import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { CICD_PROVIDERS, type CicdProvider, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { DEPLOY_SETUP_BRANCH } from "../provision/publish";
import { willMergeTriggerDeploy } from "../provision/push-paths";
import { isRecoveryCopyPath } from "../pull-request/files";
import { SOPS_CONFIG_PATH } from "../secrets/store";
import { gitClient } from "../shared/github";
import {
  createProject,
  createTestPhaseDeps,
  FakeGitHub,
  projectRunner,
  testPlan,
} from "../testing";
import {
  decideRedeploy,
  type InspectedPullRequest,
  inspectOpenPullRequests,
  redeployApprovalLines,
  valuesNextStepNote,
} from "./redeploy";

const CICD: Record<CicdProvider, Partial<ReturnType<typeof testPlan>["cicd"]>> = {
  "github-actions": { registry: "ghcr" },
  "gitlab-ci": { registry: "gitlab-registry" },
  "forgejo-actions": { registry: "forgejo-registry" },
  "gitea-actions": { registry: "gitea-registry" },
  "azure-pipelines": { registry: "acr", registryHost: "acmeshop.azurecr.io" },
  "bitbucket-pipelines": { registry: "bitbucket-packages" },
};

function planOn(provider: CicdProvider, extra: Partial<ReturnType<typeof testPlan>> = {}) {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    ...extra,
    cicd: {
      provider,
      branch: "main",
      ...CICD[provider],
      ...(extra.cicd ?? {}),
    },
  });
}

describe("isRecoveryCopyPath", () => {
  it("matches copy path, .sops.yaml, and .gitattributes only", () => {
    const copy = "opscrew/secrets.sops.json";
    expect(isRecoveryCopyPath(copy, copy)).toBe(true);
    expect(isRecoveryCopyPath(SOPS_CONFIG_PATH, copy)).toBe(true);
    expect(isRecoveryCopyPath(".gitattributes", copy)).toBe(true);
    expect(isRecoveryCopyPath("opscrew/plan.yaml", copy)).toBe(false);
    expect(isRecoveryCopyPath("src/index.ts", copy)).toBe(false);
  });
});

describe("willMergeTriggerDeploy", () => {
  const OLD_WORKFLOW_PATHS = [
    "**",
    "!opscrew/**",
    "!.github/workflows/opscrew-deploy*.yml",
    "!.github/workflows/opscrew-preview*.yml",
    "Dockerfile",
    "opscrew/runtime/compose.yaml",
    ".github/workflows/opscrew-deploy.yml",
    "opscrew/secrets.sops.json",
  ];
  const NEW_WORKFLOW_PATHS = [
    ...OLD_WORKFLOW_PATHS.slice(0, -2),
    "opscrew/plan.yaml",
    ".github/workflows/opscrew-deploy.yml",
    "opscrew/secrets.sops.json",
  ];

  it("always returns true for hosts without push path filters", () => {
    for (const provider of ["gitlab-ci", "azure-pipelines", "bitbucket-pipelines"] as const) {
      expect(
        willMergeTriggerDeploy({
          plan: planOn(provider),
          workflowPaths: OLD_WORKFLOW_PATHS,
          changedPaths: ["opscrew/plan.yaml"],
        }),
        provider,
      ).toBe(true);
    }
  });

  it("detects older vs updated workflows for plan.yaml-only PRs on path-filtered hosts", () => {
    for (const provider of ["github-actions", "forgejo-actions", "gitea-actions"] as const) {
      const plan = planOn(provider);
      expect(
        willMergeTriggerDeploy({
          plan,
          workflowPaths: OLD_WORKFLOW_PATHS,
          changedPaths: ["opscrew/plan.yaml"],
        }),
        `${provider} old`,
      ).toBe(false);
      expect(
        willMergeTriggerDeploy({
          plan,
          workflowPaths: NEW_WORKFLOW_PATHS,
          changedPaths: ["opscrew/plan.yaml"],
        }),
        `${provider} new`,
      ).toBe(true);
    }
  });

  it("treats a PR that modifies the workflow file itself as deploying on merge (FR-12105)", () => {
    const plan = planOn("github-actions");
    expect(
      willMergeTriggerDeploy({
        plan,
        workflowPaths: ["src/**"],
        changedPaths: [plan.cicd.workflowPath, "opscrew/plan.yaml"],
      }),
    ).toBe(true);
  });
});

describe("decideRedeploy", () => {
  const plan = planOn("github-actions");
  const recoveryPr: InspectedPullRequest = {
    branch: DEPLOY_SETUP_BRANCH,
    url: "https://github.com/acme/shop/pull/10",
    number: 10,
    base: "main",
    changed: ["opscrew/secrets.sops.json", SOPS_CONFIG_PATH, ".gitattributes"],
    recoveryCopyOnly: true,
  };
  const planPr: InspectedPullRequest = {
    branch: DEPLOY_SETUP_BRANCH,
    url: "https://github.com/acme/shop/pull/11",
    number: 11,
    base: "main",
    changed: ["opscrew/plan.yaml"],
    recoveryCopyOnly: false,
  };
  const unfetchedPr: InspectedPullRequest = {
    branch: DEPLOY_SETUP_BRANCH,
    url: "https://github.com/acme/shop/pull/12",
    number: 12,
    base: "main",
    recoveryCopyOnly: false,
    unreadableReason: "unfetched",
  };

  it("deploys right away when existing name changes and only a recovery-copy PR is open", () => {
    const d = decideRedeploy({
      plan,
      redeploy: true,
      redeployNow: false,
      planWillChange: false,
      copyWillChange: true,
      planPath: "opscrew/plan.yaml",
      copyPath: "opscrew/secrets.sops.json",
      openPrs: [recoveryPr],
      workflowPaths: undefined,
    });
    expect(d.mode).toBe("deploy-now");
    expect(d.forced).toBe(false);
    expect(d.waitingPrs).toEqual([]);
  });

  it("waits when plan.yaml changes, an open PR has non-recovery changes, is unfetched, or several PRs are open", () => {
    for (const [label, patch, reason] of [
      ["plan changes", { planWillChange: true, openPrs: [] }, "plan-changed"],
      ["waiting PR", { planWillChange: false, openPrs: [planPr] }, "open-pr-changes"],
      ["unfetched PR", { planWillChange: false, openPrs: [unfetchedPr] }, "open-pr-unfetched"],
      [
        "multiple PRs",
        {
          planWillChange: false,
          openPrs: [recoveryPr, { ...planPr, branch: `${DEPLOY_SETUP_BRANCH}-2` }],
        },
        "multiple-open-prs",
      ],
    ] as const) {
      const d = decideRedeploy({
        plan,
        redeploy: true,
        redeployNow: false,
        copyWillChange: false,
        planPath: "opscrew/plan.yaml",
        copyPath: "opscrew/secrets.sops.json",
        workflowPaths: undefined,
        ...patch,
      });
      expect(d.mode, label).toBe("wait-for-pr");
      expect(d.forced, label).toBe(false);
      expect(d.reasons, label).toContain(reason);
    }
  });

  it("forces deploy-now when --redeploy-now is set despite waiting changes", () => {
    const d = decideRedeploy({
      plan,
      redeploy: false,
      redeployNow: true,
      planWillChange: true,
      copyWillChange: false,
      planPath: "opscrew/plan.yaml",
      copyPath: "opscrew/secrets.sops.json",
      openPrs: [planPr],
      workflowPaths: undefined,
    });
    expect(d.mode).toBe("deploy-now");
    expect(d.forced).toBe(true);
    expect(d.waitingPrs).toEqual([planPr]);
  });
});

describe.skipIf(!findExecutable("git"))("inspectOpenPullRequests", () => {
  async function setupGitRepo(plan = testPlan({ deployed: true })) {
    const project = await createProject(plan);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
      runner: projectRunner(),
    });
    const github = new FakeGitHub();
    return { project, deps, git: gitClient(deps), github, plan };
  }

  it("ignores other-environment PRs, other-app branches, and detects recovery-copy-only (including .gitattributes), non-recovery, unfetched, and multiple PRs", async () => {
    const { project, deps, git, github, plan } = await setupGitRepo();
    const repo = { api: github, owner: "acme", repo: "shop", defaultBranch: "main" };

    // 1. Recovery-copy-only PR (secrets.sops.json + .sops.yaml + .gitattributes) on deploy-setup.
    await project.git(project.root, "checkout", "-q", "-b", DEPLOY_SETUP_BRANCH);
    await mkdir(dirname(join(project.root, "opscrew/secrets.sops.json")), { recursive: true });
    await writeFile(join(project.root, "opscrew/secrets.sops.json"), '{"sops":{}}\n');
    await writeFile(join(project.root, SOPS_CONFIG_PATH), "creation_rules: []\n");
    await writeFile(join(project.root, ".gitattributes"), "opscrew/secrets.sops.json -text\n");
    await project.git(
      project.root,
      "add",
      "-f",
      "--",
      "opscrew/secrets.sops.json",
      SOPS_CONFIG_PATH,
      ".gitattributes",
    );
    await project.git(project.root, "commit", "-q", "-m", "recovery copy");
    await project.git(project.root, "push", "-q", "origin", DEPLOY_SETUP_BRANCH);
    github.openPulls.set(DEPLOY_SETUP_BRANCH, {
      number: 1,
      url: "https://github.com/acme/shop/pull/1",
      head: DEPLOY_SETUP_BRANCH,
      base: "main",
    });

    // 2. Another app's branch (`opscrew/deploy-setup-api`) must be filtered out strictly.
    await project.git(project.root, "checkout", "-q", "main");
    await project.git(project.root, "checkout", "-q", "-b", `${DEPLOY_SETUP_BRANCH}-api`);
    await writeFile(join(project.root, "README.md"), "api\n");
    await project.git(project.root, "add", "-A");
    await project.git(project.root, "commit", "-q", "-m", "api app");
    await project.git(project.root, "push", "-q", "origin", `${DEPLOY_SETUP_BRANCH}-api`);
    github.openPulls.set(`${DEPLOY_SETUP_BRANCH}-api`, {
      number: 2,
      url: "https://github.com/acme/shop/pull/2",
      head: `${DEPLOY_SETUP_BRANCH}-api`,
      base: "main",
    });

    // 3. Another environment's PR targeting `deploy/staging` must be ignored for `main`.
    await project.git(project.root, "checkout", "-q", "main");
    await project.git(project.root, "checkout", "-q", "-b", `${DEPLOY_SETUP_BRANCH}-2`);
    await writeFile(join(project.root, "staging.txt"), "staging\n");
    await project.git(project.root, "add", "-A");
    await project.git(project.root, "commit", "-q", "-m", "staging");
    await project.git(project.root, "push", "-q", "origin", `${DEPLOY_SETUP_BRANCH}-2`);
    github.openPulls.set(`${DEPLOY_SETUP_BRANCH}-2`, {
      number: 3,
      url: "https://github.com/acme/shop/pull/3",
      head: `${DEPLOY_SETUP_BRANCH}-2`,
      base: "deploy/staging",
    });
    await project.git(project.root, "checkout", "-q", "main");

    const firstPass = await inspectOpenPullRequests(deps, git, repo, plan);
    expect(firstPass).toHaveLength(1);
    expect(firstPass[0]).toMatchObject({
      branch: DEPLOY_SETUP_BRANCH,
      url: "https://github.com/acme/shop/pull/1",
      recoveryCopyOnly: true,
    });
    expect(firstPass[0]?.changed).toEqual(
      expect.arrayContaining(["opscrew/secrets.sops.json", SOPS_CONFIG_PATH, ".gitattributes"]),
    );

    // 4. Add a second open PR into `main` with a non-recovery change AND make its commit unfetched.
    await project.git(project.root, "checkout", "-q", "-b", `${DEPLOY_SETUP_BRANCH}-3`);
    await writeFile(join(project.root, "app.ts"), "export const x = 1;\n");
    await project.git(project.root, "add", "--", "app.ts");
    await project.git(project.root, "commit", "-q", "-m", "code change");
    await project.git(project.root, "push", "-q", "origin", `${DEPLOY_SETUP_BRANCH}-3`);
    await project.git(project.root, "checkout", "-q", "main");
    github.openPulls.set(`${DEPLOY_SETUP_BRANCH}-3`, {
      number: 4,
      url: "https://github.com/acme/shop/pull/4",
      head: `${DEPLOY_SETUP_BRANCH}-3`,
      base: "main",
    });

    const both = await inspectOpenPullRequests(deps, git, repo, plan);
    expect(both.map((pr) => pr.url)).toEqual([
      "https://github.com/acme/shop/pull/1",
      "https://github.com/acme/shop/pull/4",
    ]);
    expect(both[1]).toMatchObject({ recoveryCopyOnly: false, changed: ["app.ts"] });

    // Create a brand-new commit directly on the bare remote that this clone has never fetched.
    const remoteHead = await project.git(
      project.bare,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit-tree",
      `${DEPLOY_SETUP_BRANCH}-3^{tree}`,
      "-p",
      `${DEPLOY_SETUP_BRANCH}-3`,
      "-m",
      "remote only commit",
    );
    await project.git(
      project.bare,
      "update-ref",
      `refs/heads/${DEPLOY_SETUP_BRANCH}-3`,
      remoteHead,
    );
    const withUnfetched = await inspectOpenPullRequests(deps, git, repo, plan);
    expect(withUnfetched[1]).toMatchObject({
      branch: `${DEPLOY_SETUP_BRANCH}-3`,
      url: "https://github.com/acme/shop/pull/4",
      recoveryCopyOnly: false,
      unreadableReason: "unfetched",
    });
  });
});

describe("valuesNextStepNote & redeployApprovalLines", () => {
  it("evaluates willMergeTriggerDeploy against the waiting PR diff when nothing was published", () => {
    const plan = planOn("github-actions");
    const waitingPr: InspectedPullRequest = {
      branch: DEPLOY_SETUP_BRANCH,
      url: "https://github.com/acme/shop/pull/5",
      number: 5,
      base: "main",
      changed: ["opscrew/plan.yaml"],
      recoveryCopyOnly: false,
    };
    const oldPaths = ["**", "!opscrew/**", ".github/workflows/opscrew-deploy.yml"];
    const decision = decideRedeploy({
      plan,
      redeploy: true,
      redeployNow: false,
      planWillChange: false,
      copyWillChange: false,
      planPath: "opscrew/plan.yaml",
      copyPath: "opscrew/secrets.sops.json",
      openPrs: [waitingPr],
      workflowPaths: oldPaths,
    });
    const note = valuesNextStepNote({
      plan,
      branch: "main",
      flags: "",
      environment: "prod",
      noun: "pull request",
      decision,
      workflowPaths: oldPaths,
      planChanged: false,
      copyChanged: false,
      planPath: "opscrew/plan.yaml",
      copyPath: "opscrew/secrets.sops.json",
    });
    expect(note.waitingForPr).toBe(true);
    expect(note.deployAfterMergeCommand).toBe("gh workflow run opscrew-deploy.yml --ref main");
    expect(note.lines.join("\n")).toContain("gh workflow run opscrew-deploy.yml --ref main");
    expect(note.lines.join("\n")).toContain("Run workflow");
    expect(note.lines.join("\n")).toContain("opscrew workflows update");
    expect(note.lines.join("\n")).toContain(
      "at the merge or the next deploy of main, whichever comes first",
    );
  });

  it("gives a command for the deploy after the merge only where the host has one", () => {
    for (const provider of ["github-actions", "forgejo-actions", "gitea-actions"] as const) {
      const plan = planOn(provider);
      const waiting = {
        plan,
        planWillChange: true,
        planPath: "opscrew/plan.yaml",
        copyPath: "opscrew/secrets.sops.json",
        workflowPaths: ["**", "!opscrew/**"],
      };
      const decision = decideRedeploy({
        ...waiting,
        redeploy: true,
        redeployNow: false,
        copyWillChange: false,
        openPrs: [],
      });
      const note = valuesNextStepNote({
        ...waiting,
        branch: "main",
        flags: "",
        environment: "prod",
        noun: "pull request",
        decision,
        planChanged: true,
        copyChanged: false,
      });
      expect(note.lines.join("\n"), provider).toContain("Run workflow");
      expect("deployAfterMergeCommand" in note, provider).toBe(provider === "github-actions");
    }
  });

  it("warns on early unset removal in wait mode, no-redeploy mode, and --redeploy-now", () => {
    const plan = planOn("github-actions");
    for (const [redeploy, redeployNow] of [
      [true, false],
      [false, false],
      [false, true],
    ] as const) {
      const decision = decideRedeploy({
        plan,
        redeploy,
        redeployNow,
        planWillChange: true,
        copyWillChange: false,
        planPath: "opscrew/plan.yaml",
        copyPath: "opscrew/secrets.sops.json",
        openPrs: [],
        workflowPaths: undefined,
      });
      const lines = redeployApprovalLines({
        plan,
        branch: "main",
        environment: "prod",
        noun: "pull request",
        workflowLabel: "opscrew-deploy.yml",
        deploys: "deploys the app with them",
        decision,
        unsetNames: ["OLD_KEY"],
        planPath: "opscrew/plan.yaml",
        flags: "",
      });
      expect(lines.join("\n")).toContain("Warning:");
      expect(lines.join("\n")).toContain("OLD_KEY");
    }
  });

  it("names the app and environment in the workflow update it asks for before the approval", () => {
    const plan = planOn("github-actions");
    for (const redeploy of [true, false]) {
      const decision = decideRedeploy({
        plan,
        redeploy,
        redeployNow: false,
        planWillChange: true,
        copyWillChange: false,
        planPath: "opscrew/plan.yaml",
        copyPath: "opscrew/secrets.sops.json",
        openPrs: [],
        workflowPaths: ["**", "!opscrew/**"],
      });
      const lines = redeployApprovalLines({
        plan,
        branch: "main",
        environment: "staging",
        noun: "pull request",
        workflowLabel: "opscrew-deploy.yml",
        deploys: "deploys the app with them",
        decision,
        unsetNames: [],
        planPath: "opscrew/plan.yaml",
        flags: " --env staging",
      });
      expect(lines.join("\n")).toContain("`opscrew workflows update --env staging`");
    }
  });

  it("explains unfetched open PR wait reason and concrete unblock steps", () => {
    const plan = planOn("github-actions");
    const unfetchedPr: InspectedPullRequest = {
      branch: DEPLOY_SETUP_BRANCH,
      url: "https://github.com/acme/shop/pull/9",
      number: 9,
      base: "main",
      recoveryCopyOnly: false,
      unreadableReason: "unfetched",
    };
    const decision = decideRedeploy({
      plan,
      redeploy: true,
      redeployNow: false,
      planWillChange: false,
      copyWillChange: false,
      planPath: "opscrew/plan.yaml",
      copyPath: "opscrew/secrets.sops.json",
      openPrs: [unfetchedPr],
      workflowPaths: undefined,
    });
    const note = valuesNextStepNote({
      plan,
      branch: "main",
      flags: "",
      environment: "prod",
      noun: "pull request",
      decision,
      planChanged: false,
      copyChanged: false,
      planPath: "opscrew/plan.yaml",
      copyPath: "opscrew/secrets.sops.json",
    });
    const text = note.lines.join("\n");
    expect(text).toContain("could not inspect the files in https://github.com/acme/shop/pull/9");
    expect(text).toContain(`git fetch origin ${DEPLOY_SETUP_BRANCH}`);
    expect(text).toContain("--redeploy-now");
  });

  it("omits [skip ci] when a forced --redeploy-now PR includes non-recovery files (B1)", () => {
    const plan = planOn("github-actions");
    const decision = decideRedeploy({
      plan,
      redeploy: true,
      redeployNow: true,
      planWillChange: true,
      copyWillChange: false,
      planPath: "opscrew/plan.yaml",
      copyPath: "opscrew/secrets.sops.json",
      openPrs: [
        {
          branch: DEPLOY_SETUP_BRANCH,
          url: "https://github.com/acme/shop/pull/7",
          number: 7,
          base: "main",
          changed: ["opscrew/runtime/compose.yaml"],
          recoveryCopyOnly: false,
        },
      ],
      workflowPaths: ["opscrew/plan.yaml"],
    });
    const note = valuesNextStepNote({
      plan,
      branch: "main",
      flags: "",
      environment: "prod",
      noun: "pull request",
      decision,
      published: {
        branch: DEPLOY_SETUP_BRANCH,
        base: "main",
        published: true,
        pushed: true,
        prUrl: "https://github.com/acme/shop/pull/7",
        changed: ["opscrew/runtime/compose.yaml", "opscrew/plan.yaml"],
      },
      runUrl: "https://github.com/acme/shop/actions/runs/99",
      planChanged: true,
      copyChanged: false,
      planPath: "opscrew/plan.yaml",
      copyPath: "opscrew/secrets.sops.json",
    });
    const text = note.lines.join("\n");
    expect(text).not.toContain("[skip ci]");
    expect(text).toContain("pull request's other changes");
  });

  it("works cleanly across all 6 CicdProviders with host nouns and no hardcoded branches", () => {
    for (const provider of CICD_PROVIDERS) {
      const noun = gitPlatformByCicdProvider(provider)?.texts.changeRequestNoun ?? "pull request";
      const plan = planOn(provider);
      const decision = decideRedeploy({
        plan,
        redeploy: true,
        redeployNow: false,
        planWillChange: true,
        copyWillChange: false,
        planPath: "opscrew/plan.yaml",
        copyPath: "opscrew/secrets.sops.json",
        openPrs: [],
        workflowPaths: undefined,
      });
      const note = valuesNextStepNote({
        plan,
        branch: "main",
        flags: "",
        environment: "prod",
        noun,
        decision,
        published: {
          branch: DEPLOY_SETUP_BRANCH,
          base: "main",
          published: true,
          pushed: true,
          prUrl: "https://host.example/acme/shop/pr/1",
          changed: ["opscrew/plan.yaml"],
        },
        planChanged: true,
        copyChanged: false,
        planPath: "opscrew/plan.yaml",
        copyPath: "opscrew/secrets.sops.json",
      });
      expect(note.lines.join("\n"), provider).toContain(noun);
      expect(note.lines.join("\n"), provider).toContain(
        "at the merge or the next deploy of main, whichever comes first",
      );
    }
  });
});
