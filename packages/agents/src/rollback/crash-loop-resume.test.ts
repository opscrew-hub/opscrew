import { join } from "node:path";
import { type CrashLoopFacts, hostPlanHash, planCrashLoopRearm } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { failure, gitRemote, YES_KINDS } from "./__fixtures__/versions";
import { isResumeRequest, type RollbackGitHubApi, type RollbackOptions, rollback } from "./index";

function fakeGitHub(vars: Record<string, string> = {}): RollbackGitHubApi {
  const store = new Map(Object.entries(vars));
  return {
    getRepo: async () => ({ defaultBranch: "main" }),
    getRepoVariable: async (_o: string, _r: string, name: string) => store.get(name),
    setRepoVariable: async (_o: string, _r: string, name: string, value: string) => {
      store.set(name, value);
    },
    deleteRepoVariable: async (_o: string, _r: string, name: string) => {
      store.delete(name);
    },
    listWorkflowRuns: async () => [],
    branchHead: async () => "f".repeat(40),
    dispatchWorkflow: async () => {},
    getWorkflowRun: async () => {
      throw new Error("unexpected getWorkflowRun");
    },
    listPackageVersions: async () => [],
    getImageDigest: async () => undefined,
  } as unknown as RollbackGitHubApi;
}

const PAUSED_AND_DISARMED_FACTS: CrashLoopFacts = {
  version: 1,
  script: null,
  bundle: null,
  service: null,
  timer: null,
  instances: [
    {
      app: "shop",
      dropIn: null,
      timerDropIn: null,
      recipe: null,
      timer: { enabled: true, active: true },
      paused: true,
      disarmed: true,
    },
  ],
};

describe("opscrew rollback --resume crash-loop controller re-arming (ADR 0042 D7)", () => {
  it("clears .controllers/paused and re-arms the controller via hash-approved host plan with NO confirmPhrase and NO allowDestroy", async () => {
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "shop" },
      scaling: {
        crashLoopRollback: {
          app: "shop",
          environment: "prod",
          restartThreshold: 3,
          observationWindowSeconds: 300,
          previousReleaseSource: "recorded-digest",
        },
      },
    });
    const project = await createProject(plan);
    const requests: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
      runner: gitRemote(),
      approvalHandler: new ScriptedApprovalHandler((req) => {
        requests.push(req);
        return true;
      }),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const appliedSteps: Array<{ id: string; params: Record<string, unknown>; hash: string }> = [];
    const expectedHash = hostPlanHash(
      planCrashLoopRearm({ app: "shop", facts: PAUSED_AND_DISARMED_FACTS }),
    );

    const result = await rollback(deps, {
      resume: true,
      services: {
        github: fakeGitHub(), // No GitHub OPSCREW_DEPLOY_PAUSED variable — only on-server crash-loop pause!
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
        crashLoopHost: {
          inspect: async () => PAUSED_AND_DISARMED_FACTS,
          apply: async (_r, p, opts) => {
            const step = p.steps[0];
            if (step === undefined) throw new Error("expected crash-loop rearm step");
            appliedSteps.push({
              id: step.id,
              params: step.params,
              hash: opts.approvedHash,
            });
            return { applied: ["crash-loop"], skipped: [] };
          },
        },
      },
    });

    expect(result).toEqual({
      kind: "resumed",
      wasPaused: true,
      rearmedController: true,
    });
    expect(appliedSteps).toEqual([
      {
        id: "crash-loop",
        params: { rearm: true, app: "shop" },
        hash: expectedHash,
      },
    ]);

    // ADR 0042 D7: hash-approved host plan, NO typed phrase, NO allowDestroy!
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: "host-apply",
      planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // The hash approved is the whole resume's, which the host plan's own is part of.
    expect(requests[0]?.planHash).not.toBe(expectedHash);
    expect(requests[0]?.details).toContain(`Host plan hash: ${expectedHash}`);
    expect(requests[0]?.confirmPhrase).toBeUndefined();
    expect(requests[0]?.allowDestroy).toBeUndefined();
  });

  it("still clears .controllers/paused via probe even after scaling.crashLoopRollback is removed from plan.yaml", async () => {
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "shop" },
    });
    const project = await createProject(plan);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew-removed") },
      runner: gitRemote(),
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const appliedSteps: string[] = [];
    const result = await rollback(deps, {
      resume: true,
      services: {
        github: fakeGitHub(),
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "paused:yes disarmed:no\n", stderr: "" }),
        }),
        crashLoopHost: {
          apply: async (_r, p) => {
            appliedSteps.push(p.steps[0]?.id ?? "");
            return { applied: ["crash-loop"], skipped: [] };
          },
        },
      },
    });
    expect(result).toEqual({
      kind: "resumed",
      wasPaused: true,
      rearmedController: true,
    });
    expect(appliedSteps).toEqual(["crash-loop"]);
  });
});

describe("opscrew rollback --resume --approve <hash> with a paused controller", () => {
  const PAUSED = "OPSCREW_DEPLOY_PAUSED";
  const image = (digit: string) => `ghcr.io/acme/shop@sha256:${digit.repeat(64)}`;

  /** What the server's `.controllers` folder and `.env` say, and the variable on GitHub. */
  async function pausedServer() {
    const base = testPlan();
    const plan = DeployPlanSchema.parse({ ...base, app: { ...base.app, name: "shop" } });
    const project = await createProject(plan);
    const server = {
      pause: {
        fromDigest: image("a"),
        toDigest: image("b"),
        pausedAt: "2026-12-20T10:00:00Z",
        reason: "crash-loop-rollback",
      } as Record<string, string> | undefined,
      state: {
        armed: false,
        disarmed: true,
        disarmedReason: "rolled back once",
        lastRollbackAt: "2026-12-20T10:00:00Z",
        rolledBackReleases: [image("a")],
      } as Record<string, unknown>,
      lease: 1,
      recipe: "c".repeat(64),
      image: image("b"),
      readable: true,
    };
    const entry = {
      reason: "rollback",
      since: "2026-12-20T11:00:00.000Z",
      image: `sha256:${"b".repeat(64)}`,
      commit: "b".repeat(40),
    };
    const vars = new Map([[PAUSED, JSON.stringify({ "shop/prod": entry })]]);
    const github = fakeGitHub();
    const events: string[] = [];
    const fail = { setting: false, host: false };
    github.getRepoVariable = async (_o, _r, name) => vars.get(name);
    github.deleteRepoVariable = async (_o, _r, name) => {
      if (fail.setting) throw new OpsCrewError("COMMAND_FAILED", "GitHub is down");
      events.push("setting");
      vars.delete(name);
    };
    const requests: ApprovalRequest[] = [];
    const answer = { approve: (_request: ApprovalRequest): boolean => true };
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
      runner: gitRemote(),
      approvalHandler: new ScriptedApprovalHandler((request) => {
        requests.push(request);
        return answer.approve(request);
      }),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const mark = "==opscrew-controllers:";
    const read = () => {
      const lease = { holder: "run", expiresAtMs: server.lease++ };
      return [
        `${mark}present`,
        `${mark}crash-loop-hash`,
        server.recipe,
        `${mark}crash-loop-state`,
        JSON.stringify({ ...server.state, lease }),
        ...(server.pause === undefined
          ? []
          : [`${mark}paused-present`, "yes", `${mark}paused`, JSON.stringify(server.pause)]),
        `${mark}image`,
        server.image,
        "",
      ].join("\n");
    };
    const run = async (options: Omit<RollbackOptions, "resume" | "services"> = {}) =>
      rollback(deps, {
        ...options,
        resume: true,
        services: {
          github,
          remote: (host) => ({
            host,
            run: async (command) => ({
              exitCode: 0,
              stdout: command.includes(mark)
                ? server.readable
                  ? read()
                  : ""
                : `paused:${server.pause ? "yes" : "no"} disarmed:${server.state.disarmed ? "yes" : "no"}\n`,
              stderr: "",
            }),
          }),
          crashLoopHost: {
            apply: async () => {
              if (fail.host) throw new OpsCrewError("COMMAND_FAILED", "the connection was lost");
              events.push("host");
              server.pause = undefined;
              server.state = { armed: true, disarmed: false, rolledBackReleases: [image("a")] };
              return { applied: ["crash-loop"], skipped: [] };
            },
          },
        },
      });
    /** The hash a run that nobody approves shows. */
    const planned = async () => {
      answer.approve = () => false;
      expect((await failure(run())).code).toBe("APPROVAL_REFUSED");
      answer.approve = (request) => request.planHash === hash;
      const hash = requests.at(-1)?.planHash ?? "";
      return hash;
    };
    return { server, vars, entry, events, fail, requests, answer, run, planned };
  }

  it("shows all of it under one hash, changes nothing, then applies exactly that", async () => {
    const world = await pausedServer();
    const approveHash = await world.planned();
    expect(world.events).toEqual([]);
    expect(world.requests).toHaveLength(1);
    const [request] = world.requests;
    expect(request?.kind).toBe("host-apply");
    for (const text of [
      "2026-12-20 10:00 UTC",
      "sha256:aaaaaaaaaaaa",
      "sha256:bbbbbbbbbbbb",
      "OPSCREW_DEPLOY_PAUSED",
      "Host plan hash: ",
    ]) {
      expect(request?.details).toContain(text);
    }
    expect(request?.details.endsWith(`\nResume hash: ${approveHash}`)).toBe(true);
    // `--approve` grants a host plan by its kind already.
    expect(isResumeRequest(request as ApprovalRequest)).toBe(false);

    expect(await world.run({ approveHash })).toEqual({
      kind: "resumed",
      wasPaused: true,
      rearmedController: true,
    });
    expect(world.events).toEqual(["host", "setting"]);
    expect(world.requests).toHaveLength(2);
  });

  it("refuses when anything it shows changed since, before any change", async () => {
    const changes: ((world: Awaited<ReturnType<typeof pausedServer>>) => void)[] = [
      ({ server }) => {
        server.pause = { ...server.pause, pausedAt: "2026-12-21T10:00:00Z" };
      },
      ({ server }) => {
        server.pause = { ...server.pause, fromDigest: image("d") };
      },
      ({ server }) => {
        server.pause = undefined;
      },
      ({ server }) => {
        server.state = { ...server.state, disarmedReason: "another" };
      },
      ({ server }) => {
        server.recipe = "e".repeat(64);
      },
      ({ server }) => {
        server.image = image("e");
      },
      ({ server }) => {
        server.pause = undefined;
        server.state = { armed: true, disarmed: false };
      },
      ({ vars, entry }) => {
        const other = { ...entry, since: "2026-12-21T11:00:00.000Z" };
        vars.set(PAUSED, JSON.stringify({ "shop/prod": other }));
      },
      ({ vars }) => {
        vars.clear();
      },
      // Nobody can tell whether it is the same pause.
      ({ server }) => {
        server.readable = false;
      },
    ];
    for (const change of changes) {
      const world = await pausedServer();
      const approveHash = await world.planned();
      change(world);
      const error = await failure(world.run({ approveHash }));
      expect([String(change), error.code]).toEqual([String(change), "PLAN_NOT_APPROVED"]);
      expect(error.message).toMatch(/Nothing was changed\.$/);
      expect(world.events).toEqual([]);
      expect(world.requests).toHaveLength(1);
    }
  });

  it("takes no hash for a pause it can't read, even the very hash it shows", async () => {
    const world = await pausedServer();
    world.server.readable = false;
    const approveHash = await world.planned();
    const error = await failure(world.run({ approveHash }));
    expect(error.code).toBe("PLAN_NOT_APPROVED");
    expect(error.message).toContain("couldn't read what paused the deploys on the server");
    expect(error.hint).toContain("in a terminal");
    expect(world.requests).toHaveLength(1);
    expect(world.events).toEqual([]);
  });

  it("is never approved by --yes, and leaves the setting alone then", async () => {
    const world = await pausedServer();
    world.answer.approve = (request) => YES_KINDS.includes(request.kind);
    expect((await failure(world.run())).code).toBe("APPROVAL_REFUSED");
    expect(world.events).toEqual([]);
  });

  it("finishes a resume that stopped halfway with the same hash, but not another pause", async () => {
    const world = await pausedServer();
    const approveHash = await world.planned();
    world.fail.setting = true;
    await failure(world.run({ approveHash }));
    expect(world.events).toEqual(["host"]);
    // It can be finished without the hash too: what is left has its own.
    expect(await world.planned()).not.toBe(approveHash);
    world.answer.approve = (request) => request.planHash === approveHash;
    world.fail.setting = false;

    const before = world.server.pause;
    world.server.pause = { pausedAt: "2026-12-22T10:00:00Z", reason: "crash-loop-rollback" };
    expect((await failure(world.run({ approveHash }))).code).toBe("PLAN_NOT_APPROVED");
    world.server.pause = before;

    expect(await world.run({ approveHash })).toEqual({ kind: "resumed", wasPaused: true });
    expect(world.events).toEqual(["host", "setting"]);
    expect(world.requests.at(-1)?.details).not.toContain("Host plan hash");
    expect(world.requests.at(-1)?.planHash).toBe(approveHash);

    // Finished: a later pause like the first needs its own approval.
    world.vars.set(PAUSED, JSON.stringify({ "shop/prod": world.entry }));
    expect((await failure(world.run({ approveHash }))).code).toBe("PLAN_NOT_APPROVED");
  });

  it("finishes one whose server step failed while the setting was cleared meanwhile", async () => {
    const world = await pausedServer();
    const approveHash = await world.planned();
    world.fail.host = true;
    await failure(world.run({ approveHash }));
    expect(world.events).toEqual([]);
    world.fail.host = false;
    world.vars.clear();
    expect(await world.run({ approveHash })).toMatchObject({ rearmedController: true });
    expect(world.events).toEqual(["host"]);
  });
});

describe("opscrew rollback --resume when the plan has no crash-loop rollback any more (#668)", () => {
  const PAUSED = "OPSCREW_DEPLOY_PAUSED";
  const ENTRY = JSON.stringify({
    "shop/prod": {
      reason: "rollback",
      since: "2026-12-20T11:00:00.000Z",
      image: `sha256:${"b".repeat(64)}`,
      commit: "b".repeat(40),
    },
  });
  type Answer = () => { exitCode: number; stdout: string };
  const NOT_PAUSED: Answer = () => ({ exitCode: 0, stdout: "paused:no disarmed:no\n" });
  const UNREAD: [string, Answer][] = [
    ["the connection fails", () => ({ exitCode: 255, stdout: "" })],
    ["it answers something else", () => ({ exitCode: 0, stdout: "Welcome\n" })],
    [
      "the login is refused",
      () => {
        throw new OpsCrewError("COMMAND_FAILED", "SSH refused the login.");
      },
    ],
  ];

  async function world(o: { answer: Answer; paused?: boolean; key?: boolean; deployed?: boolean }) {
    const plan = testPlan({ deployed: o.deployed !== false });
    const project = await createProject(plan);
    const requests: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
      runner: gitRemote(),
      approvalHandler: new ScriptedApprovalHandler((request) => {
        requests.push(request);
        return true;
      }),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    if (o.key !== false) await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const github = fakeGitHub(o.paused === true ? { [PAUSED]: ENTRY } : {});
    const remote = (host: string) => ({
      host,
      run: async () => ({ stderr: "", ...o.answer() }),
    });
    const run = (options: Omit<RollbackOptions, "resume" | "services"> = {}) =>
      rollback(deps, { ...options, resume: true, services: { github, remote } });
    const variable = () => github.getRepoVariable("acme", "shop", PAUSED);
    return { run, requests, variable, said: () => deps.reporter.text() };
  }

  it.each(UNREAD)("refuses instead of saying that nothing is paused when %s", async (_, answer) => {
    const w = await world({ answer });
    const error = await failure(w.run());
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toMatch(
      /^OpsCrew couldn't read the server \(.+\), so it doesn't know whether .+ Nothing was changed\.$/,
    );
    expect(error.hint).toContain("--resume` again");
    expect(w.said()).not.toContain("not paused");
    expect(w.requests).toEqual([]);
  });

  it("refuses on a computer without the deploy key too", async () => {
    const error = await failure((await world({ answer: NOT_PAUSED, key: false })).run());
    expect(error.message).toContain("this computer has no address or key for it");
  });

  it("says that nothing is paused once the server answered, or when there is none yet", async () => {
    const w = await world({ answer: NOT_PAUSED });
    expect(await w.run()).toEqual({ kind: "resumed", wasPaused: false });
    expect(w.said()).toContain("deploys are not paused");
    const none = await world({ answer: NOT_PAUSED, key: false, deployed: false });
    expect(await none.run()).toEqual({ kind: "resumed", wasPaused: false });
  });

  it("lifts another pause, then ends with an error that names the unread server", async () => {
    const w = await world({ answer: UNREAD[0]?.[1] as Answer, paused: true });
    const error = await failure(w.run());
    expect(w.requests).toHaveLength(1);
    expect(w.requests[0]?.details).toContain("OpsCrew couldn't read the server");
    expect(await w.variable()).toBeUndefined();
    expect(error.message).toMatch(
      /^The pause of shop\/prod in OPSCREW_DEPLOY_PAUSED is lifted\. OpsCrew couldn't read the server/,
    );
    expect(error.message).not.toContain("Nothing was changed");
    expect(w.said()).not.toContain("deploys are on");
  });

  it("starts no deploy the server may refuse, and lifts nothing with --deploy", async () => {
    const w = await world({ answer: UNREAD[0]?.[1] as Answer, paused: true });
    const error = await failure(w.run({ deploy: true }));
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("Without --deploy, it lifts the pause");
    expect(w.requests).toEqual([]);
    expect(await w.variable()).toBe(ENTRY);
  });
});
