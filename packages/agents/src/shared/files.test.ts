import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GitPlatformClient } from "@opscrew/contracts";
import { ApprovalGate, findExecutable, MemoryApprovalStore } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { gitPlatform } from "@opscrew/git-platforms";
import {
  contentDigest,
  joinDashboardBlock,
  parseMarker,
  type RenderedFile,
  stampMarker,
  TEMPLATE_REVISIONS,
} from "@opscrew/iac-templates";
import { DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { publishPlatformDeployment } from "../provision/git-platform";
import { publishDeploySetup } from "../provision/publish";
import {
  createProject,
  createTestPhaseDeps,
  FakeGitHub,
  projectRunner,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import {
  approveAndWriteRenderedFiles,
  diffRenderedFiles,
  requireDashboardPart,
  writeRenderedFiles,
} from "./files";
import { gitClient } from "./github";

const WORKFLOW_PATH = ".github/workflows/opscrew-deploy.yml";
const CHECK_SCRIPT_PATH = "opscrew/check/check.mjs";
const INFRA_PATH = "opscrew/infra/prod/main.tf";

const workflowFile = (extra = ""): RenderedFile => ({
  path: WORKFLOW_PATH,
  kind: "workflow",
  content: [
    "name: Deploy",
    "on: [push]",
    "jobs:",
    "  deploy:",
    `    - uses: actions/checkout@${"a".repeat(40)} # v7.0.1`,
    ...(extra === "" ? [] : [extra]),
    "",
  ].join("\n"),
  template: { id: "gha-deploy", revision: TEMPLATE_REVISIONS["gha-deploy"] },
});

const scriptFile = (): RenderedFile => ({
  path: CHECK_SCRIPT_PATH,
  kind: "runtime",
  content: "#!/usr/bin/env node\nconsole.log('ok');\n",
  template: { id: "check-script", revision: TEMPLATE_REVISIONS["check-script"] },
});

const infraFile = (): RenderedFile => ({
  path: INFRA_PATH,
  kind: "infra",
  content: 'terraform {\n  required_version = ">= 1.6"\n}\n',
});

function withStore(
  deps: Awaited<ReturnType<typeof createTestPhaseDeps>>,
  handler: ScriptedApprovalHandler,
) {
  const store = new MemoryApprovalStore();
  const approvals = new ApprovalGate({
    handler,
    store,
    audit: deps.audit,
    clock: deps.clock,
  });
  return { deps: { ...deps, approvals }, store };
}

describe("approveAndWriteRenderedFiles (feature 061 T6105)", () => {
  it("stamps templated files with deps.version, records artifacts, and writes nothing on a second run (SC-6104)", async () => {
    const project = await createProject();
    const handler = new ScriptedApprovalHandler(() => true);
    const { deps, store } = withStore(
      await createTestPhaseDeps({
        root: project.root,
        approvalHandler: handler,
        version: "0.2.14",
      }),
      handler,
    );

    const files = [workflowFile(), scriptFile(), infraFile()];
    const written = await approveAndWriteRenderedFiles(deps, project.root, files);
    expect(written.map((f) => f.path)).toEqual([WORKFLOW_PATH, CHECK_SCRIPT_PATH, INFRA_PATH]);
    expect(handler.requests).toHaveLength(1);

    const wfOnDisk = await readFile(join(project.root, WORKFLOW_PATH), "utf8");
    const wfMarker = parseMarker(wfOnDisk);
    expect(wfMarker).toEqual({
      generator: "0.2.14",
      template: "gha-deploy",
      revision: TEMPLATE_REVISIONS["gha-deploy"],
      digest: contentDigest(wfOnDisk),
    });

    const jsOnDisk = await readFile(join(project.root, CHECK_SCRIPT_PATH), "utf8");
    expect(jsOnDisk.split("\n")[0]).toBe("#!/usr/bin/env node");
    expect(jsOnDisk.split("\n")[1]).toMatch(
      /^\/\/ opscrew: generator=0\.2\.14 template=check-script@/,
    );

    const tfOnDisk = await readFile(join(project.root, INFRA_PATH), "utf8");
    expect(parseMarker(tfOnDisk)).toBeUndefined();

    // Approval request & persisted ApprovalRecord carry the exact artifacts.
    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(records[0]?.artifacts).toEqual([
      {
        path: WORKFLOW_PATH,
        digest: contentDigest(wfOnDisk),
        template: "gha-deploy",
        revision: TEMPLATE_REVISIONS["gha-deploy"],
      },
      {
        path: CHECK_SCRIPT_PATH,
        digest: contentDigest(jsOnDisk),
        template: "check-script",
        revision: TEMPLATE_REVISIONS["check-script"],
      },
      {
        path: INFRA_PATH,
        digest: contentDigest(tfOnDisk),
      },
    ]);
    expect(handler.requests[0]?.artifacts).toEqual(records[0]?.artifacts);

    // SC-6104: second run writes nothing and asks for zero approvals.
    const second = await approveAndWriteRenderedFiles(deps, project.root, files);
    expect(second).toEqual([]);
    expect(handler.requests).toHaveLength(1);
  });

  it("keeps Dependabot pin bumps unchanged and recognizes legacy unmarked copies", async () => {
    const project = await createProject();
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: handler,
      version: "0.2.14",
    });

    // Unmarked legacy copy matching the current render after a Dependabot pin bump.
    const bumpedLegacy = workflowFile().content.replace(
      `actions/checkout@${"a".repeat(40)} # v7.0.1`,
      `actions/checkout@${"b".repeat(40)} # v7.2.0`,
    );
    await mkdir(dirname(join(project.root, WORKFLOW_PATH)), { recursive: true });
    await writeFile(join(project.root, WORKFLOW_PATH), bumpedLegacy);

    const diff = await diffRenderedFiles(project.root, [workflowFile()], { version: "0.2.14" });
    expect(diff.states?.[WORKFLOW_PATH]).toBe("recognized");

    // Counts as recognized: goes through the normal approval (no per-file diff approval), adds marker, keeps newer pin.
    const written = await approveAndWriteRenderedFiles(deps, project.root, [workflowFile()]);
    expect(written).toHaveLength(1);
    expect(handler.requests).toHaveLength(1);
    expect(handler.requests[0]?.title).toContain("Write the deployment files");
    const onDisk = await readFile(join(project.root, WORKFLOW_PATH), "utf8");
    expect(parseMarker(onDisk)?.generator).toBe("0.2.14");
    expect(onDisk).toContain(`actions/checkout@${"b".repeat(40)} # v7.2.0`);

    // A later run with the same render sees the bumped stamped file as unchanged.
    expect(await approveAndWriteRenderedFiles(deps, project.root, [workflowFile()])).toEqual([]);
    expect(handler.requests).toHaveLength(1);
  });

  it("masks a key in the diff it asks with, its first line outside the diff's hunk", async () => {
    const project = await createProject();
    const handler = new ScriptedApprovalHandler((req) => !req.title.startsWith("Replace "));
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: handler,
      version: "0.2.14",
    });
    const key = fakeSecret("private-key-pem", "replace").split("\n");
    const path = ".github/workflows/opscrew-outside-check.yml";
    await mkdir(dirname(join(project.root, path)), { recursive: true });
    await writeFile(join(project.root, path), `${[...key, "old last line"].join("\n")}\n`);
    const content = `${[...key, "new last line"].join("\n")}\n`;
    const id = "gha-outside-check";
    const template = { id, revision: TEMPLATE_REVISIONS[id] } as const;
    await approveAndWriteRenderedFiles(deps, project.root, [
      { path, kind: "workflow", content, template },
    ]);
    const asked = handler.requests.find((req) => req.title.startsWith("Replace "));
    expect(asked?.details).toContain("+new last line");
    expect(asked?.details).toContain("[REDACTED:");
    for (const line of key.slice(1, -1)) expect(asked?.details).not.toContain(line);
  });

  it("asks per file with a unified diff for edited, unknown and newer copies, and keeps declined files byte for byte", async () => {
    const project = await createProject();
    let allowGuarded = false;
    const handler = new ScriptedApprovalHandler((req) =>
      req.title.startsWith("Replace ") ? allowGuarded : true,
    );
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: handler,
      version: "0.2.14",
    });

    const wf = workflowFile();
    const stampedByUs = stampMarker(
      { ...wf, template: wf.template as NonNullable<RenderedFile["template"]> },
      "0.2.14",
    );
    const editedBytes = `${stampedByUs.content.replace("\n", "\r\n")}# my custom step\r\n`;
    await mkdir(dirname(join(project.root, WORKFLOW_PATH)), { recursive: true });
    await writeFile(join(project.root, WORKFLOW_PATH), editedBytes);

    const unknownPath = "opscrew/check/check.mjs";
    const unknownBytes = "#!/usr/bin/env node\nconsole.log('hand-written');\n";
    await mkdir(dirname(join(project.root, unknownPath)), { recursive: true });
    await writeFile(join(project.root, unknownPath), unknownBytes);

    const newerPath = ".github/workflows/opscrew-outside-check.yml";
    const newerRender: RenderedFile = {
      path: newerPath,
      kind: "workflow",
      content: "name: Outside Check\n",
      template: { id: "gha-outside-check", revision: TEMPLATE_REVISIONS["gha-outside-check"] },
    };
    const newerOnDisk = stampMarker(
      {
        ...newerRender,
        content: "name: Outside Check\n# added in 0.3.0\n",
        template: newerRender.template as NonNullable<RenderedFile["template"]>,
      },
      "0.3.0",
    ).content;
    await writeFile(join(project.root, newerPath), newerOnDisk);

    // 1 created file (infraFile) + 3 guarded files (edited, unknown, newer).
    const files = [infraFile(), wf, scriptFile(), newerRender];
    const written = await approveAndWriteRenderedFiles(deps, project.root, files);
    expect(written.map((f) => f.path)).toEqual([INFRA_PATH]);
    // 1 normal approval for created infra + 3 per-file diff approvals (each requiring confirmPhrase).
    expect(handler.requests).toHaveLength(4);
    expect(handler.requests[0]?.title).toContain("1 new file");
    expect(handler.requests[0]?.confirmPhrase).toBeUndefined();
    expect(handler.requests[1]?.title).toContain(WORKFLOW_PATH);
    expect(handler.requests[1]?.confirmPhrase).toBe(WORKFLOW_PATH);
    expect(handler.requests[1]?.details).toContain("edited by hand");
    expect(handler.requests[1]?.details).toContain("--- a/.github/workflows/opscrew-deploy.yml");
    expect(handler.requests[1]?.details).toContain("-# my custom step");
    expect(handler.requests[1]?.artifacts).toHaveLength(1);
    expect(handler.requests[2]?.title).toContain(unknownPath);
    expect(handler.requests[2]?.confirmPhrase).toBe(unknownPath);
    expect(handler.requests[2]?.details).toContain("unknown");
    expect(handler.requests[2]?.details).toContain("-console.log('hand-written');");
    expect(handler.requests[3]?.title).toContain(newerPath);
    expect(handler.requests[3]?.confirmPhrase).toBe(newerPath);
    expect(handler.requests[3]?.details).toContain("0.3.0");
    expect(handler.requests[3]?.details).toContain("generator=0.3.0");

    // Declined files stay byte-for-byte untouched on disk!
    expect(await readFile(join(project.root, WORKFLOW_PATH), "utf8")).toBe(editedBytes);
    expect(await readFile(join(project.root, unknownPath), "utf8")).toBe(unknownBytes);
    expect(await readFile(join(project.root, newerPath), "utf8")).toBe(newerOnDisk);

    // Approving them replaces them with the stamped renders, and a subsequent run writes nothing.
    allowGuarded = true;
    const replaced = await approveAndWriteRenderedFiles(deps, project.root, files);
    expect(replaced.map((f) => f.path)).toEqual([WORKFLOW_PATH, unknownPath, newerPath]);
    expect(await readFile(join(project.root, WORKFLOW_PATH), "utf8")).toBe(stampedByUs.content);
    expect(await approveAndWriteRenderedFiles(deps, project.root, files)).toEqual([]);
  });

  it("treats a valid copy from an earlier OpsCrew version as unchanged when the template and body match", async () => {
    const project = await createProject();
    const handler = new ScriptedApprovalHandler(() => true);
    const deps014 = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: handler,
      version: "0.2.14",
    });
    const wf = workflowFile();
    await approveAndWriteRenderedFiles(deps014, project.root, [wf]);
    const written014 = await readFile(join(project.root, WORKFLOW_PATH), "utf8");
    expect(parseMarker(written014)?.generator).toBe("0.2.14");

    // Diffing and writing with 0.2.15 sees no change and keeps the 0.2.14 copy untouched.
    const diff = await diffRenderedFiles(project.root, [wf], { version: "0.2.15" });
    expect(diff.created).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.unchanged).toHaveLength(1);

    const deps015 = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: handler,
      version: "0.2.15",
    });
    expect(await approveAndWriteRenderedFiles(deps015, project.root, [wf])).toEqual([]);
    expect(handler.requests).toHaveLength(1);
    expect(await readFile(join(project.root, WORKFLOW_PATH), "utf8")).toBe(written014);
  });

  it("never overwrites a hand-edited file under --yes (no typed confirmation, SC-6103)", async () => {
    const project = await createProject();
    // Simulates --yes: approves without typing the file path confirmation.
    const yesHandler = {
      requests: [] as import("@opscrew/contracts").ApprovalRequest[],
      async request(req: import("@opscrew/contracts").ApprovalRequest) {
        this.requests.push(req);
        return {
          approved: true,
          approver: "--yes flag",
          decidedAt: "2026-10-11T12:00:00.000Z",
        };
      },
    };
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: yesHandler,
      version: "0.2.14",
    });
    const wf = workflowFile();
    const stamped = stampMarker(
      { ...wf, template: wf.template as NonNullable<RenderedFile["template"]> },
      "0.2.14",
    );
    const editedBytes = `${stamped.content}# hand edit\n`;
    await mkdir(dirname(join(project.root, WORKFLOW_PATH)), { recursive: true });
    await writeFile(join(project.root, WORKFLOW_PATH), editedBytes);

    const written = await approveAndWriteRenderedFiles(deps, project.root, [infraFile(), wf]);
    // Normal created file succeeds under --yes; guarded hand-edited file is refused and kept byte-for-byte.
    expect(written.map((f) => f.path)).toEqual([INFRA_PATH]);
    expect(yesHandler.requests).toHaveLength(2);
    expect(yesHandler.requests[1]?.confirmPhrase).toBe(WORKFLOW_PATH);
    expect(await readFile(join(project.root, WORKFLOW_PATH), "utf8")).toBe(editedBytes);
  });

  it.skipIf(!findExecutable("git"))(
    "records one git commit audit entry per repo-write approvalId when normal and guarded writes commit together",
    async () => {
      const project = await createProject();
      const handler = new ScriptedApprovalHandler(() => true);
      const { deps, store } = withStore(
        await createTestPhaseDeps({
          root: project.root,
          runner: projectRunner(),
          approvalHandler: handler,
          version: "0.2.14",
        }),
        handler,
      );
      const plan = await readArtifact("plan", deps.paths.files.plan);
      const wf = workflowFile();
      const stamped = stampMarker(
        { ...wf, template: wf.template as NonNullable<RenderedFile["template"]> },
        "0.2.14",
      );
      await mkdir(dirname(join(project.root, WORKFLOW_PATH)), { recursive: true });
      await writeFile(join(project.root, WORKFLOW_PATH), `${stamped.content}# hand edit\n`);

      // 1 normal approval (scriptFile) + 1 guarded per-file approval (workflowFile).
      await approveAndWriteRenderedFiles(deps, project.root, [scriptFile(), wf]);
      const approvals = await store.list();
      expect(approvals).toHaveLength(2);
      const [normalApproval, guardedApproval] = approvals;

      const result = await publishDeploySetup(deps, {
        git: gitClient(deps),
        github: { api: new FakeGitHub(), owner: "acme", repo: "shop", defaultBranch: "main" },
        plan,
        paths: ["opscrew/plan.yaml", CHECK_SCRIPT_PATH, WORKFLOW_PATH],
        push: false,
      });
      expect(result.commit).toBeDefined();

      const commitAudits = deps.audit.entries.filter(
        (entry) => entry.kind === "git" && entry.action === "commit",
      );
      expect(commitAudits).toHaveLength(2);
      expect(commitAudits[0]?.detail).toBe(result.commit);
      expect(commitAudits[0]?.approvalId).toBe(normalApproval?.id);
      expect(commitAudits[0]?.artifacts).toEqual(normalApproval?.artifacts);
      expect(commitAudits[1]?.detail).toBe(result.commit);
      expect(commitAudits[1]?.approvalId).toBe(guardedApproval?.id);
      expect(commitAudits[1]?.artifacts).toEqual(guardedApproval?.artifacts);
    },
  );

  it.skipIf(!findExecutable("git"))(
    "carries the repo-write artifacts and approvalId onto the GitHub commit audit entry",
    async () => {
      const project = await createProject();
      const handler = new ScriptedApprovalHandler(() => true);
      const { deps, store } = withStore(
        await createTestPhaseDeps({
          root: project.root,
          runner: projectRunner(),
          approvalHandler: handler,
          version: "0.2.14",
        }),
        handler,
      );
      const plan = await readArtifact("plan", deps.paths.files.plan);
      const wf = workflowFile();
      await approveAndWriteRenderedFiles(deps, project.root, [wf]);

      const [writeApproval] = await store.list();
      expect(writeApproval?.kind).toBe("repo-write");
      expect(writeApproval?.artifacts).toHaveLength(1);

      const result = await publishDeploySetup(deps, {
        git: gitClient(deps),
        github: { api: new FakeGitHub(), owner: "acme", repo: "shop", defaultBranch: "main" },
        plan,
        paths: ["opscrew/plan.yaml", WORKFLOW_PATH],
        push: false,
      });
      expect(result.commit).toBeDefined();

      const commitAudit = deps.audit.entries.find(
        (entry) => entry.kind === "git" && entry.action === "commit",
      );
      expect(commitAudit).toBeDefined();
      expect(commitAudit?.approvalId).toBe(writeApproval?.id);
      expect(commitAudit?.artifacts).toEqual(writeApproval?.artifacts);
    },
  );

  it.skipIf(!findExecutable("git"))(
    "carries the repo-write artifacts and approvalId onto the git-platform commit audit entry",
    async () => {
      const base = testPlan();
      const plan = DeployPlanSchema.parse({
        ...base,
        dns: { provider: "none", proxied: false },
        cicd: {
          provider: "gitlab-ci",
          registry: "gitlab-registry",
          branch: "main",
          workflowPath: undefined,
        },
      });
      const project = await createProject(plan);
      const handler = new ScriptedApprovalHandler(() => true);
      const { deps, store } = withStore(
        await createTestPhaseDeps({
          root: project.root,
          runner: projectRunner(),
          approvalHandler: handler,
          version: "0.2.14",
        }),
        handler,
      );
      const gitlabFile: RenderedFile = {
        path: plan.cicd.workflowPath,
        kind: "workflow",
        content: "stages:\n  - deploy\n",
        template: { id: "gitlab-deploy", revision: TEMPLATE_REVISIONS["gitlab-deploy"] },
      };
      await approveAndWriteRenderedFiles(deps, project.root, [gitlabFile]);

      const [writeApproval] = await store.list();
      const client = {
        getRepo: async () => ({ private: true }),
      } as unknown as GitPlatformClient;

      const { published } = await publishPlatformDeployment(deps, {
        git: gitClient(deps),
        setup: {
          platform: gitPlatform("gitlab"),
          remote: { host: "gitlab.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
          client,
          defaultBranch: "main",
          containerImage: "registry.gitlab.com/acme/shop",
        },
        plan,
        files: [gitlabFile.path],
        push: false,
        secretsStored: true,
        phase: "provision",
      });
      expect(published.commit).toBeDefined();

      const commitAudit = deps.audit.entries.find(
        (entry) => entry.kind === "git" && entry.action === "commit",
      );
      expect(commitAudit).toBeDefined();
      expect(commitAudit?.approvalId).toBe(writeApproval?.id);
      expect(commitAudit?.artifacts).toEqual(writeApproval?.artifacts);
    },
  );

  it.skipIf(!findExecutable("git"))(
    "clears consumed approval records and never attaches a stale approvalId when the file changes on disk",
    async () => {
      const project = await createProject();
      let allowGuarded = true;
      const handler = new ScriptedApprovalHandler((req) =>
        req.title.startsWith("Replace ") ? allowGuarded : true,
      );
      const { deps, store } = withStore(
        await createTestPhaseDeps({
          root: project.root,
          runner: projectRunner(),
          approvalHandler: handler,
          version: "0.2.14",
        }),
        handler,
      );
      const plan = await readArtifact("plan", deps.paths.files.plan);
      const wf = workflowFile();

      // Run 1: approve write, commit -> record is attached once and consumed.
      await approveAndWriteRenderedFiles(deps, project.root, [wf]);
      const [firstApproval] = await store.list();
      await publishDeploySetup(deps, {
        git: gitClient(deps),
        github: { api: new FakeGitHub(), owner: "acme", repo: "shop", defaultBranch: "main" },
        plan,
        paths: ["opscrew/plan.yaml", WORKFLOW_PATH],
        push: false,
      });

      // Run 2 on the SAME long-lived ApprovalGate: user edits the workflow manually and commits
      // without a new repo-write approval -> must NOT reuse firstApproval.id!
      const wfOnDisk = await readFile(join(project.root, WORKFLOW_PATH), "utf8");
      await writeFile(join(project.root, WORKFLOW_PATH), `${wfOnDisk}# hand edit after commit\n`);
      await publishDeploySetup(deps, {
        git: gitClient(deps),
        github: { api: new FakeGitHub(), owner: "acme", repo: "shop", defaultBranch: "main" },
        plan,
        paths: [WORKFLOW_PATH],
        push: false,
      });

      const commitAudits = deps.audit.entries.filter(
        (entry) => entry.kind === "git" && entry.action === "commit",
      );
      expect(commitAudits).toHaveLength(2);
      expect(commitAudits[0]?.approvalId).toBe(firstApproval?.id);
      expect(commitAudits[1]?.approvalId).toBeUndefined();
      expect(commitAudits[1]?.artifacts).toBeUndefined();

      // Run 3: approve writing a new version, then user modifies file BEFORE commit (no commit in between) ->
      // digest mismatch prevents the stale approval from attaching!
      await approveAndWriteRenderedFiles(deps, project.root, [workflowFile("# v2")]);
      const v2OnDisk = await readFile(join(project.root, WORKFLOW_PATH), "utf8");
      await writeFile(join(project.root, WORKFLOW_PATH), `${v2OnDisk}# edited before commit\n`);
      allowGuarded = false;
      await approveAndWriteRenderedFiles(deps, project.root, [workflowFile("# v3")]);
      await publishDeploySetup(deps, {
        git: gitClient(deps),
        github: { api: new FakeGitHub(), owner: "acme", repo: "shop", defaultBranch: "main" },
        plan,
        paths: [WORKFLOW_PATH],
        push: false,
      });
      const thirdCommitAudit = deps.audit.entries
        .filter((entry) => entry.kind === "git" && entry.action === "commit")
        .at(-1);
      expect(thirdCommitAudit?.approvalId).toBeUndefined();
      expect(thirdCommitAudit?.artifacts).toBeUndefined();
    },
  );
});

describe("the dashboard's pipelines in bitbucket-pipelines.yml (#638)", () => {
  const PATH = "bitbucket-pipelines.yml";
  const pipelines = (deploy: string): RenderedFile => ({
    path: PATH,
    kind: "workflow",
    content: [
      "image: docker:29-cli",
      "pipelines:",
      "  branches:",
      "    main:",
      "      - step:",
      "          script:",
      `            - ${deploy}`,
      "  custom:",
      "    rollback:",
      "      - step:",
      "          script:",
      "            - rollback",
      "",
    ].join("\n"),
    template: { id: "bitbucket-deploy", revision: TEMPLATE_REVISIONS["bitbucket-deploy"] },
  });
  const block = {
    text: [
      "    opscrew-cloud-plan:",
      "      - step:",
      "          image: node:24-alpine",
      "          script:",
      "            - plan # its own words",
      "",
    ].join("\n"),
    pipelines: ["opscrew-cloud-plan"],
  };
  const plan = {
    cicd: { provider: "bitbucket-pipelines", workflowPath: PATH },
  } as unknown as Parameters<typeof requireDashboardPart>[1];

  async function written() {
    const project = await createProject();
    const handler = new ScriptedApprovalHandler(() => true);
    const { deps } = withStore(await createTestPhaseDeps({ root: project.root }), handler);
    await approveAndWriteRenderedFiles(deps, project.root, [pipelines("deploy")]);
    const file = join(project.root, PATH);
    const own = await readFile(file, "utf8");
    await writeFile(file, joinDashboardBlock(own, block));
    return { root: project.root, deps, handler, file, own };
  }

  it("keeps them byte for byte while OpsCrew's own part changes, and says so", async () => {
    const { root, deps, handler, file, own } = await written();
    const before = await readFile(file, "utf8");
    const same = await diffRenderedFiles(root, [pipelines("deploy")], { version: deps.version });
    expect(same.unchanged).toHaveLength(1);
    expect(await approveAndWriteRenderedFiles(deps, root, [pipelines("deploy")])).toEqual([]);

    const asked = handler.requests.length;
    await approveAndWriteRenderedFiles(deps, root, [pipelines("deploy again")]);
    const request = handler.requests[asked];
    expect(request?.details).toContain(
      `changed  ${PATH} (keeps the dashboard's 1 pipeline as it is: opscrew-cloud-plan)`,
    );
    const after = await readFile(file, "utf8");
    const tail = before.slice(own.length);
    expect(after.endsWith(tail)).toBe(true);
    expect(after).toContain("- deploy again");
    // A later write without an approval of its own (the server's address) keeps them too.
    await writeRenderedFiles(root, [pipelines("deploy")], { version: deps.version });
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("stops before anything is written when they were changed by hand", async () => {
    const { root, deps, handler, file } = await written();
    const edited = (await readFile(file, "utf8")).replace("its own words", "other words");
    await writeFile(file, edited);
    const asked = handler.requests.length;
    const refusal = {
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("it isn't what the dashboard wrote (line 14)"),
      hint: expect.stringContaining("Let the dashboard write its part again"),
    };
    await expect(requireDashboardPart(root, plan)).rejects.toMatchObject(refusal);
    await expect(
      approveAndWriteRenderedFiles(deps, root, [infraFile(), pipelines("deploy again")]),
    ).rejects.toMatchObject(refusal);
    expect(handler.requests).toHaveLength(asked);
    expect(await readFile(file, "utf8")).toBe(edited);
  });
});
