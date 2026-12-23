import { readFile, rm } from "node:fs/promises";
import { hostPlanHash, keyFingerprint } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { ApprovalGate, MemoryApprovalStore, type OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { BEFORE, firstServer, SharedServer } from "../provision/__fixtures__/second-app";
import { SECOND_APP_ROOT_IMAGE } from "../shared/own-server";
import { generateEd25519KeyPair } from "../shared/ssh-keys";
import {
  movingPlan,
  ownRunner,
  ScriptedApprovalHandler,
  ScriptedRunner,
  SERVER_IPV4,
  sharedServerProject,
  type TestPhaseDeps,
  testPlan,
} from "../testing";
import { exportFacts } from "./facts";
import { type JoinServices, joinPhase, readJoinRequest } from "./join";
import type { JoinRequest } from "./request";

/** D7's words: what the joined key can reach, said in the plan before its approval. */
const DISCLOSURE =
  "This key can run Docker on the server, so it can reach the data of every app there, this app's included.";

/** The join request of the second app `inventory` for the first app `shop` (a key made now). */
function joinRequestOf(o: Partial<JoinRequest> = {}): JoinRequest {
  const pair = generateEd25519KeyPair("opscrew-deploy@inventory");
  const [type, key] = pair.publicKeyOpenSsh.split(" ");
  return {
    schemaVersion: 1,
    kind: "opscrew-join-request",
    app: "inventory",
    environment: "prod",
    repository: "example/inventory",
    publicKey: `${type} ${key}`,
    first: { environment: "prod", name: "shop" },
    ...o,
  };
}

/** The deploy user's line the join writes for `request`: the request's comment never goes. */
const lineOf = (request: JoinRequest) => `${request.publicKey} opscrew-join ${request.app}`;

/** The ssh calls `deps` made. */
const sshCalls = (deps: Pick<TestPhaseDeps, "runner">) =>
  (deps.runner as ScriptedRunner).calls.filter((call) => call.command === "ssh");

/** The error `promise` rejects with. */
function refusal(promise: Promise<unknown>): Promise<OpsCrewError> {
  return promise.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: unknown) => error as OpsCrewError,
  );
}

/**
 * The server OpsCrew created for `shop` (the deploy user's keys {@link BEFORE}), as a second app's
 * adapter applies its plans; its inspection runs one command through the shell it gets, so the
 * login of that shell shows in the runner's ssh calls.
 */
function sharedServer(): { host: SharedServer; services: JoinServices } {
  const host = new SharedServer(firstServer());
  return {
    host,
    services: {
      host: {
        inspect: async (remote: RemoteExec) => {
          await remote.run("true");
          return host.inspect(remote);
        },
        apply: (remote, plan, options) => host.apply(remote, plan, options),
      },
    },
  };
}

/**
 * The first app `shop` in its own project (`plan`, default deployed on a Hetzner server), with its
 * deploy key and the server's pinned host key on this computer, and approvals answered by `answer`.
 */
async function firstProject(
  answer: (request: ApprovalRequest) => boolean = () => true,
  plan?: DeployPlan,
) {
  const project = await sharedServerProject(plan === undefined ? {} : { plan });
  const handler = new ScriptedApprovalHandler(answer);
  const approvals = new ApprovalGate({
    handler,
    store: new MemoryApprovalStore(),
    audit: project.deps.audit,
    clock: project.deps.clock,
  });
  const deps: TestPhaseDeps = {
    ...project.deps,
    paths: project.first,
    runner: ownRunner(),
    approvals,
    approvalHandler: handler,
  };
  return { project, deps, handler, ...sharedServer() };
}

describe("joinPhase", () => {
  it("refuses in a project that is itself a second app, before any login", async () => {
    const project = await sharedServerProject();
    const deps = { ...project.deps, runner: ownRunner() };
    const { host, services } = sharedServer();
    const error = await refusal(joinPhase(deps, joinRequestOf(), { services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("itself runs on the server of");
    expect(error.message).toMatch(/Nothing was changed\.$/);
    expect(sshCalls(deps)).toEqual([]);
    expect(host.inspections).toBe(0);
  });

  it.each<[string, DeployPlan | null, string]>([
    ["has no plan", null, "has no OpsCrew plan on this computer"],
    ["is not provisioned", testPlan({ domain: "shop.example.com" }), "is not provisioned"],
    ["is in the middle of a move", movingPlan(), "in the middle of a move"],
  ])("refuses a first app that %s, before any login", async (_, plan, words) => {
    const s = await firstProject(() => true, plan ?? undefined);
    if (plan === null) await rm(s.deps.paths.files.plan);
    const error = await refusal(joinPhase(s.deps, joinRequestOf(), { services: s.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(words);
    expect(error.message).toMatch(/Nothing was changed\.$/);
    expect(sshCalls(s.deps)).toEqual([]);
    expect(s.host.inspections).toBe(0);
    expect(s.handler.requests).toEqual([]);
  });

  it("logs in with the first app's own login, inspects as a second app and applies the approved plan", async () => {
    const s = await firstProject();
    const request = joinRequestOf();
    const outcome = await joinPhase(s.deps, request, { services: s.services });

    // The first app's deploy login: its own key and its pinned host key, at its server.
    const [ssh] = sshCalls(s.deps);
    expect(ssh?.args).toEqual(
      expect.arrayContaining([
        "-i",
        s.project.first.files.deployKey,
        `UserKnownHostsFile=${s.project.first.files.knownHosts}`,
        `deploy@${SERVER_IPV4}`,
      ]),
    );
    expect(s.host.inspections).toBe(1);
    expect(outcome.plan.purpose).toBe("join");
    expect(outcome.hash).toBe(hostPlanHash(outcome.plan));
    expect(s.handler.requests.map((r) => [r.kind, r.planHash])).toEqual([
      ["host-apply", outcome.hash],
    ]);
    // Applied as a second app's plans are: root through Docker in the second apps' image.
    expect(s.host.applies).toHaveLength(1);
    expect(s.host.applies[0]?.options.approvedHash).toBe(outcome.hash);
    expect(s.host.applies[0]?.options.rootImage).toBe(SECOND_APP_ROOT_IMAGE);
    expect(outcome.applied).toBe(true);
    expect(s.host.facts.deployUser?.keys).toEqual([...BEFORE, lineOf(request)]);
  });

  it("shows the second app, its repository, its key's fingerprint and what the key can reach before the approval", async () => {
    const s = await firstProject();
    const request = joinRequestOf();
    await joinPhase(s.deps, request, { services: s.services });
    const [asked] = s.handler.requests;
    const fingerprint = keyFingerprint(request.publicKey);
    for (const words of ['"inventory"', "example/inventory", fingerprint, DISCLOSURE]) {
      expect(asked?.details).toContain(words);
      expect(s.deps.reporter.text()).toContain(words);
    }
  });

  it("audits the applied join with the plan's hash, the app and its repository, and no secret", async () => {
    const s = await firstProject();
    const outcome = await joinPhase(s.deps, joinRequestOf(), { services: s.services });
    const entry = s.deps.audit.entries.find((e) => e.action === "host join");
    expect(entry).toMatchObject({ target: outcome.hash, decision: "approved" });
    expect(entry?.detail).toContain('"inventory"');
    expect(entry?.detail).toContain("example/inventory");
    const audited = JSON.stringify(s.deps.audit.entries);
    expect(audited).not.toContain(s.project.firstKey);
    expect(audited).not.toContain(SERVER_IPV4);
  });

  it.each<[string, (request: ApprovalRequest) => boolean]>([
    ["denied", () => false],
    ["approved for another hash only", (request) => request.planHash === "a".repeat(64)],
  ])("changes nothing on the server when the plan is %s", async (_, answer) => {
    const s = await firstProject(answer);
    const error = await refusal(joinPhase(s.deps, joinRequestOf(), { services: s.services }));
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(s.handler.requests).toHaveLength(1);
    expect(s.host.applies).toEqual([]);
    expect(s.host.facts.deployUser?.keys).toEqual(BEFORE);
    expect(s.deps.audit.entries.some((e) => e.action === "host join")).toBe(false);
  });

  it("with planOnly shows the plan and its hash, asks nothing and changes nothing", async () => {
    const s = await firstProject();
    const outcome = await joinPhase(s.deps, joinRequestOf(), {
      planOnly: true,
      services: s.services,
    });
    expect(outcome.applied).toBe(false);
    expect(outcome.hash).toBe(hostPlanHash(outcome.plan));
    expect(s.deps.reporter.text()).toContain(outcome.hash);
    expect(s.handler.requests).toEqual([]);
    expect(s.host.applies).toEqual([]);
  });

  it("stops a request for another first app before any approval", async () => {
    const s = await firstProject();
    const request = joinRequestOf({ first: { environment: "prod", name: "other" } });
    const error = await refusal(joinPhase(s.deps, request, { services: s.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("so it changed nothing");
    expect(error.message).toContain('This join request asks to join "other"');
    expect(s.handler.requests).toEqual([]);
    expect(s.host.applies).toEqual([]);
  });

  it("stops a request whose key is this app's own deploy key before any approval", async () => {
    const s = await firstProject();
    const own = (await readFile(s.project.first.files.deployKeyPub, "utf8")).trim();
    const request = joinRequestOf({ publicKey: own.split(" ").slice(0, 2).join(" ") });
    const error = await refusal(joinPhase(s.deps, request, { services: s.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain('already the deploy key of "shop"');
    expect(s.handler.requests).toEqual([]);
    expect(s.host.applies).toEqual([]);
  });

  it("refuses before any login when this app's deploy public key is not on this computer", async () => {
    const s = await firstProject();
    await rm(s.project.first.files.deployKeyPub);
    const error = await refusal(joinPhase(s.deps, joinRequestOf(), { services: s.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("deploy key is not on this computer");
    expect(sshCalls(s.deps)).toEqual([]);
    expect(s.host.inspections).toBe(0);
  });
});

describe("joinPhase for a repository on another Git host (102)", () => {
  const repository = "https://git.example.com:8443/example/games/inventory";

  it("names its address in the plan, the approval, the audit entry and the output", async () => {
    const s = await firstProject();
    const request = joinRequestOf({ repository });
    const outcome = await joinPhase(s.deps, request, { services: s.services });
    expect(outcome.applied).toBe(true);
    const [asked] = s.handler.requests;
    expect(asked?.title).toContain(`"inventory" from ${repository}`);
    expect(asked?.details).toContain(repository);
    expect(asked?.details).not.toContain("GitHub");
    expect(s.deps.reporter.text()).toContain(repository);
    const entry = s.deps.audit.entries.find((e) => e.action === "host join");
    expect(entry?.detail).toContain(`from ${repository}`);
    expect(s.host.facts.deployUser?.keys).toEqual([...BEFORE, lineOf(request)]);
  });

  it("lets a second app on GitHub join a first app on GitLab, whose own origin holds a token", async () => {
    const token = fakeSecret("gitlab-token");
    const base = testPlan({ deployed: true, domain: "shop.example.com" });
    const s = await firstProject(
      () => true,
      DeployPlanSchema.parse({
        ...base,
        cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
      }),
    );
    const { runner } = s.deps;
    s.deps.runner = new ScriptedRunner(async (command, args, options) =>
      command === "git" && args.includes("get-url")
        ? {
            exitCode: 0,
            stdout: `https://oauth2:${token}@gitlab.com/example/shop.git\n`,
            stderr: "",
          }
        : runner.run(command, args, options),
    );
    const facts = await exportFacts(s.deps);
    expect(facts.plan.cicd.provider).toBe("gitlab-ci");
    const request = joinRequestOf();
    expect((await joinPhase(s.deps, request, { services: s.services })).applied).toBe(true);
    expect(s.host.facts.deployUser?.keys).toEqual([...BEFORE, lineOf(request)]);
    const said = JSON.stringify([
      facts,
      s.handler.requests,
      s.deps.audit.entries,
      s.deps.reporter.text(),
    ]);
    expect(said).not.toContain(token);
  });
});

describe("readJoinRequest", () => {
  const SOURCE = "inventory.join.json";
  const request = joinRequestOf();

  /** The refusal `readJoinRequest` gives `text`. */
  function refused(text: string): OpsCrewError {
    try {
      readJoinRequest(text, SOURCE);
    } catch (error) {
      return error as OpsCrewError;
    }
    throw new Error("the join request was not refused");
  }

  it("reads a request as `opscrew shares request` writes it", () => {
    expect(readJoinRequest(`${JSON.stringify(request, null, 2)}\n`, SOURCE)).toEqual(request);
  });

  it("reads a request written before other Git hosts were taken, and one from such a host", () => {
    const old = `{
  "schemaVersion": 1,
  "kind": "opscrew-join-request",
  "app": "inventory",
  "environment": "prod",
  "repository": "example/inventory",
  "publicKey": "${request.publicKey}",
  "first": {
    "environment": "prod",
    "name": "shop"
  }
}
`;
    expect(readJoinRequest(old, SOURCE)).toEqual(request);
    const elsewhere = { ...request, repository: "https://gitlab.com/example/games/inventory" };
    expect(readJoinRequest(JSON.stringify(elsewhere), SOURCE)).toEqual(elsewhere);
  });

  it("refuses a repository's address with a token in it, and never repeats the address", () => {
    const token = fakeSecret("gitlab-token");
    for (const repository of [
      `https://oauth2:${token}@gitlab.com/example/inventory`,
      `https://gitlab.com/example/inventory?private_token=${token}`,
    ]) {
      const error = refused(JSON.stringify({ ...request, repository }));
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.message).toContain("repository: must be owner/repo on GitHub");
      expect(error.message).toMatch(/Nothing was changed\.$/);
      expect(`${error.message}${error.hint}`).not.toContain(token);
    }
  });

  it.each([
    ["text that is not JSON", "{ not json"],
    ["another kind", JSON.stringify({ ...request, kind: "opscrew-shared-server" })],
    ["schemaVersion 2", JSON.stringify({ ...request, schemaVersion: 2 })],
    [
      "a key line with options",
      JSON.stringify({ ...request, publicKey: `command="true" ${request.publicKey}` }),
    ],
  ])("refuses %s, naming its source", (_, text) => {
    const error = refused(text);
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain(SOURCE);
    expect(error.message).toMatch(/Nothing was changed\.$/);
  });
});
