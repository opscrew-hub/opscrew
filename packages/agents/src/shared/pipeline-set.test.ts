/**
 * A pipeline and the scripts it runs are written, kept and committed together (issue #749): the
 * issue's repository has a workflow of OpsCrew 0.2.14 its owner edited, with that version's scripts.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ApprovalRequest } from "@opscrew/contracts";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import {
  parseMarker,
  pipelineScripts,
  type RenderedFile,
  renderWorkflowFiles,
  stampMarker,
  TEMPLATE_REVISIONS,
} from "@opscrew/iac-templates";
import { readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { requireRunnableBranch } from "../provision/pipeline-needs";
import { publishDeploySetup } from "../provision/publish";
import {
  createProject,
  createTestPhaseDeps,
  FakeGitHub,
  projectRunner,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import { approveAndWriteRenderedFiles } from "./files";
import { gitClient } from "./github";
import { pipelineProblem } from "./pipeline-set";

const VERSION = "0.2.18";
const STEPS = "opscrew/deploy-steps";
const COMPOSE: RenderedFile = { path: "opscrew/compose.yaml", kind: "runtime", content: "new\n" };

/** What OpsCrew renders now for the test app. */
const rendered = (): RenderedFile[] =>
  renderWorkflowFiles(testPlan(), {
    opscrewVersion: VERSION,
    github: { owner: "acme", repo: "shop" },
    deploySshPublicKey: "ssh-ed25519 AAAA",
    projectId: "test-project",
  });
const WORKFLOW = testPlan().cicd.workflowPath;
const scriptsNow = () =>
  pipelineScripts(rendered().find((f) => f.path === WORKFLOW)?.content ?? "");

/** A file of OpsCrew 0.2.14, whose deploy workflow and scripts are at revision 2. */
const old = (path: string, content: string) =>
  stampMarker(
    {
      path,
      content,
      template: { id: path === WORKFLOW ? "gha-deploy" : "deploy-steps", revision: 2 },
    },
    "0.2.14",
  ).content;

/** The script 0.2.14's workflow ran that no version runs any more. */
const LEFTOVER = `${STEPS}/deploy-old-step.sh`;

/** 0.2.14's files: a workflow that runs the first script of now and one that is gone since. */
function oldFiles(): Record<string, string> {
  const [first] = scriptsNow() as [string];
  const run = (path: string) => `      - run: exec bash -euo pipefail "$GITHUB_WORKSPACE/${path}"`;
  return {
    [WORKFLOW]: old(WORKFLOW, ["name: Deploy", run(first), run(LEFTOVER), ""].join("\n")),
    [first]: old(first, "#!/usr/bin/env bash\necho first\n"),
    [LEFTOVER]: old(LEFTOVER, "#!/usr/bin/env bash\necho old\n"),
  };
}

async function project(files: Record<string, string>, answer: (r: ApprovalRequest) => boolean) {
  const { root } = await createProject();
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const handler = new ScriptedApprovalHandler(answer);
  const deps = await createTestPhaseDeps({
    root,
    approvalHandler: handler,
    version: VERSION,
    runner: projectRunner(),
  });
  const read = (path: string) =>
    readFile(join(root, path), "utf8").catch(() => undefined as string | undefined);
  return { root, deps, handler, read };
}

const EDIT = "# my own line\n";
const editIn = (files: Record<string, string>, path: string) => {
  files[path] = `${files[path]}${EDIT}`;
};
const keeps = (request: ApprovalRequest) => request.confirmPhrase === undefined;

describe("a pipeline and the scripts it runs", () => {
  it("stay together when the edited workflow is kept, and files outside go on (#749)", async () => {
    const before = oldFiles();
    editIn(before, WORKFLOW);
    const { root, deps, handler, read } = await project(before, keeps);
    const written = await approveAndWriteRenderedFiles(deps, root, [...rendered(), COMPOSE]);

    expect(written.map(({ path }) => path)).toEqual([COMPOSE.path]);
    for (const [path, content] of Object.entries(before)) expect(await read(path)).toBe(content);
    // No script of the new version came beside the old ones.
    expect((await readdir(join(root, STEPS))).map((name) => `${STEPS}/${name}`).sort()).toEqual(
      Object.keys(before)
        .filter((path) => path !== WORKFLOW)
        .sort(),
    );
    expect(await pipelineProblem(WORKFLOW, read, VERSION)).toBeUndefined();

    const [asked, shared] = handler.requests;
    expect(handler.requests).toHaveLength(2);
    expect(asked?.confirmPhrase).toBe(WORKFLOW);
    expect(asked?.details).toContain("Works only together with:");
    expect(asked?.details).toContain("-# my own line");
    expect(asked?.artifacts?.map(({ path }) => path)).toEqual([WORKFLOW]);
    expect(shared?.artifacts?.map(({ path }) => path)).toEqual([COMPOSE.path]);
    const said = deps.reporter.text();
    expect(said).toContain(`Kept your copy of ${WORKFLOW} (edited by hand).`);
    expect(said).toContain("so OpsCrew left those files as they were too");
    expect(said).toContain(`add \`--yes --confirm ${WORKFLOW}\` in a script`);
  });

  it("stay together when an edited script is kept", async () => {
    const before = oldFiles();
    const [first] = scriptsNow() as [string];
    editIn(before, first);
    const { root, deps, handler, read } = await project(before, keeps);
    expect(await approveAndWriteRenderedFiles(deps, root, rendered())).toEqual([]);
    for (const [path, content] of Object.entries(before)) expect(await read(path)).toBe(content);
    expect(handler.requests.map(({ confirmPhrase }) => confirmPhrase)).toEqual([first]);
  });

  it("are all replaced once the edited workflow's path is typed, without the script nothing runs", async () => {
    const before = oldFiles();
    editIn(before, WORKFLOW);
    const { root, deps, handler, read } = await project(before, () => true);
    await approveAndWriteRenderedFiles(deps, root, [...rendered(), COMPOSE]);
    for (const script of pipelineScripts((await read(WORKFLOW)) ?? "")) {
      expect(parseMarker((await read(script)) ?? "")?.revision).toBe(
        TEMPLATE_REVISIONS["deploy-steps"],
      );
    }
    expect(parseMarker((await read(WORKFLOW)) ?? "")?.revision).toBe(
      TEMPLATE_REVISIONS["gha-deploy"],
    );
    expect(existsSync(join(root, LEFTOVER))).toBe(false);
    expect(handler.requests[1]?.title).toContain("1 removed");
    expect(handler.requests[1]?.details).toContain(`removed  ${LEFTOVER}`);
    expect(await approveAndWriteRenderedFiles(deps, root, [...rendered(), COMPOSE])).toEqual([]);
  });

  it("are all kept when only one of two edited files is let go, whichever is asked first", async () => {
    const before = oldFiles();
    const [first] = scriptsNow() as [string];
    editIn(before, WORKFLOW);
    editIn(before, first);
    for (const agreed of [WORKFLOW, first]) {
      const { root, deps, read } = await project(
        before,
        ({ confirmPhrase }) => confirmPhrase === undefined || confirmPhrase === agreed,
      );
      expect(await approveAndWriteRenderedFiles(deps, root, rendered())).toEqual([]);
      for (const [path, content] of Object.entries(before)) expect(await read(path)).toBe(content);
    }
  });

  it("aren't written at all when the shared approval is refused after an agreed replacement", async () => {
    const before = oldFiles();
    editIn(before, WORKFLOW);
    const { root, deps, read } = await project(
      before,
      ({ confirmPhrase }) => confirmPhrase !== undefined,
    );
    await expect(approveAndWriteRenderedFiles(deps, root, rendered())).rejects.toThrow(
      "Nothing was written",
    );
    for (const [path, content] of Object.entries(before)) expect(await read(path)).toBe(content);
  });

  it("leave an edited script nothing runs any more, and name it", async () => {
    const before = oldFiles();
    editIn(before, LEFTOVER);
    const { root, deps, handler, read } = await project(before, () => true);
    await approveAndWriteRenderedFiles(deps, root, rendered());
    expect(await read(LEFTOVER)).toBe(before[LEFTOVER]);
    expect(handler.requests).toHaveLength(1);
    expect(handler.requests[0]?.details).not.toContain(LEFTOVER);
    expect(deps.reporter.text()).toContain(`No pipeline runs ${LEFTOVER} any more.`);
  });

  it("don't take a script for left over that another pipeline runs, or that OpsCrew didn't write", async () => {
    const before = oldFiles();
    const mine = `${STEPS}/mine.sh`;
    const other = ".github/workflows/other.yml";
    before[mine] = "echo mine\n";
    before[other] = `name: Other\n      - run: bash ${LEFTOVER}\n`;
    const { root, deps } = await project(before, () => true);
    await approveAndWriteRenderedFiles(deps, root, rendered());
    expect(existsSync(join(root, mine))).toBe(true);
    expect(existsSync(join(root, LEFTOVER))).toBe(true);
  });

  it("keeps every script of a pipeline written without them", async () => {
    const { root, deps } = await project({}, () => true);
    await approveAndWriteRenderedFiles(deps, root, rendered());
    const alone = rendered()
      .filter(({ path }) => path === WORKFLOW)
      .map((file) => ({ ...file, content: `${file.content}# a new address\n` }));
    await approveAndWriteRenderedFiles(deps, root, alone);
    for (const script of scriptsNow()) expect(existsSync(join(root, script))).toBe(true);
  });

  it("stop the run, nothing written, when the kept workflow already has another version's scripts", async () => {
    const before = oldFiles();
    editIn(before, WORKFLOW);
    const { root, deps, read } = await project(before, keeps);
    // What a version before this fix merged: every script new beside the kept workflow.
    for (const file of rendered().filter(({ path }) => path !== WORKFLOW)) {
      const content =
        file.template === undefined
          ? file.content
          : stampMarker({ ...file, template: file.template }, VERSION).content;
      await writeFile(join(root, file.path), content);
    }
    const error = (await approveAndWriteRenderedFiles(deps, root, [...rendered(), COMPOSE]).catch(
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("runs scripts of another OpsCrew version than its own");
    expect(error.hint).toContain(`--confirm ${WORKFLOW}`);
    expect(error.hint).toContain("git restore --source");
    expect(await read(COMPOSE.path)).not.toBe(COMPOSE.content);
  });

  it("stop the run when the kept workflow runs a script that isn't there", async () => {
    const before = oldFiles();
    editIn(before, WORKFLOW);
    delete before[LEFTOVER];
    const { root, deps } = await project(before, keeps);
    await expect(approveAndWriteRenderedFiles(deps, root, rendered())).rejects.toThrow(
      `${WORKFLOW} runs ${LEFTOVER}, which isn't in the repository`,
    );
  });

  it("stop the run when it needs OpsCrew's version of the kept workflow", async () => {
    const before = oldFiles();
    editIn(before, WORKFLOW);
    const { root, deps, read } = await project(before, keeps);
    await expect(
      approveAndWriteRenderedFiles(deps, root, [...rendered(), COMPOSE], {
        needed: { pipeline: WORKFLOW, why: "it doesn't deploy to the server db" },
      }),
    ).rejects.toThrow("it doesn't deploy to the server db");
    expect(await read(COMPOSE.path)).not.toBe(COMPOSE.content);
  });
});

describe.skipIf(!findExecutable("git"))("the commit of a pipeline and its scripts", () => {
  /** A repository with `files` committed, and what the last commit changed. */
  async function repository(
    files: Record<string, string>,
    answer: (r: ApprovalRequest) => boolean,
  ) {
    const made = await project(files, answer);
    const { root, deps } = made;
    const git = async (...args: string[]) =>
      (await deps.runner.run("git", ["-C", root, ...args])).stdout;
    await git("add", "-A");
    await git("commit", "-q", "-m", "the app");
    const publish = async (paths: string[], by = deps) =>
      publishDeploySetup(by, {
        git: gitClient(by),
        github: { api: new FakeGitHub(), owner: "acme", repo: "shop", defaultBranch: "main" },
        plan: await readArtifact("plan", by.paths.files.plan),
        paths,
        push: false,
      });
    return { ...made, git, publish };
  }
  const paths = () => [...rendered(), COMPOSE].map(({ path }) => path);

  it("leaves out a kept file's uncommitted edit, and says so", async () => {
    const { root, deps, git, publish } = await repository(oldFiles(), keeps);
    await writeFile(join(root, WORKFLOW), `${oldFiles()[WORKFLOW]}${EDIT}`);
    await approveAndWriteRenderedFiles(deps, root, [...rendered(), COMPOSE]);
    await publish(paths());
    const committed = await git("show", "--name-only", "--format=", "HEAD");
    expect(committed).toContain(COMPOSE.path);
    expect(committed).not.toContain(WORKFLOW);
    expect(committed).not.toContain(STEPS);
    expect(deps.reporter.text()).toContain(`Your changes to ${WORKFLOW} aren't committed`);
  });

  it("removes the script nothing runs any more", async () => {
    const { root, deps, git, publish } = await repository(oldFiles(), () => true);
    await approveAndWriteRenderedFiles(deps, root, rendered());
    await publish(paths().filter((path) => path !== COMPOSE.path));
    expect(await git("show", "--name-status", "--format=", "HEAD")).toMatch(
      new RegExp(`^D\\s+${LEFTOVER}$`, "m"),
    );
  });

  it("removes it too when an earlier run deleted it and committed nothing", async () => {
    const mine = `${STEPS}/mine.sh`;
    const files = { ...oldFiles(), [mine]: "echo mine\n" };
    const { root, deps, git, publish } = await repository(files, () => true);
    // `--plan-only`, then a second process with `--approve`.
    await approveAndWriteRenderedFiles(deps, root, rendered());
    await rm(join(root, mine));
    const next = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
      version: VERSION,
      runner: projectRunner(),
    });
    await publish(
      paths().filter((path) => path !== COMPOSE.path),
      next,
    );
    const committed = await git("show", "--name-status", "--format=", "HEAD");
    expect(committed).toMatch(new RegExp(`^D\\s+${LEFTOVER}$`, "m"));
    // The user's own script there is theirs to delete.
    expect(committed).not.toContain(mine);
  });

  /** The issue's repository after OpsCrew 0.2.17 committed a mix, its scripts restored since. */
  async function restored() {
    const files = oldFiles();
    editIn(files, WORKFLOW);
    const made = await repository(files, keeps);
    const { root, git } = made;
    for (const file of rendered().filter(({ path }) => path !== WORKFLOW && path.endsWith(".sh"))) {
      const template = file.template ?? { id: "deploy-steps", revision: 1 };
      await writeFile(join(root, file.path), stampMarker({ ...file, template }, VERSION).content);
    }
    await git("add", "-A");
    await git("commit", "-q", "-m", "the mix");
    await git("restore", "--source", "HEAD~1", "--", STEPS);
    return made;
  }

  it("stops before anything is applied while the branch still has the mix (#749)", async () => {
    const { deps, git, handler } = await restored();
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const check = () =>
      requireRunnableBranch(deps, plan, {
        command: "opscrew provision --env prod",
        git: gitClient(deps),
        branch: "opscrew/deploy-setup",
      });
    const error = (await check().catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("commit your restored scripts first");
    expect(error.message).toContain("runs scripts of another OpsCrew version");
    expect(error.hint).toContain("then commit them");
    expect(handler.requests).toHaveLength(1);
    await git("add", "-A");
    await git("commit", "-q", "-m", "restored");
    await check();
    expect(handler.requests).toHaveLength(1);
  });

  it("isn't made beside a kept set the branch still has mixed", async () => {
    const { root, deps, git, publish } = await restored();
    await approveAndWriteRenderedFiles(deps, root, [...rendered(), COMPOSE]);
    const head = await git("rev-parse", "HEAD");
    await expect(publish(paths())).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining(`--yes --confirm ${WORKFLOW}`),
    });
    expect(await git("rev-parse", "HEAD")).toBe(head);
  });

  it("never holds a workflow whose script is missing from it", async () => {
    const { root, deps, git, publish } = await repository({}, () => true);
    await approveAndWriteRenderedFiles(deps, root, rendered());
    const head = await git("rev-parse", "HEAD");
    const [script] = scriptsNow() as [string];
    const error = (await publish(
      rendered().flatMap(({ path }) => (path === script ? [] : [path])),
    ).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(`runs ${script}, which isn't in the repository`);
    expect(await git("rev-parse", "HEAD")).toBe(head);
    await rm(join(root, script));
  });
});
