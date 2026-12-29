import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SWARM_PREVIEW_HELPER_PATH } from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { readOwnSwarmPin } from "../own/swarm";
import { recordOwnServer } from "../shared";
import { ownPlan, portainerPlan, previewTestPlan } from "../testing";
import { previewProject } from "./__fixtures__/plan";
import { destroyPreview } from "./destroy";
import { listPreviews } from "./list";
import { previewLogs } from "./logs";
import {
  destroyOwnSwarmPreviews,
  provisionOwnSwarmPreviews,
  requireNoProdStackOnPreviewSwarm,
  requireOwnSwarmPreviewsTarget,
} from "./swarm";

const CLUSTER = "cluster1234567890";
const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const STRIPE = fakeSecret("stripe-live-key", "own-swarm-preview");
const HOST = "203.0.113.88";
const HOST_KEY_LINE = `${HOST} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl`;
const HOST_KEY_FP = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";

function ownSwarmPreviewPlan(
  base: DeployPlan,
  overrides: Record<string, unknown> = {},
): DeployPlan {
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, snapshots: false },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    ...overrides,
  });
}

function portainerSwarmPreviewPlan(base: DeployPlan): DeployPlan {
  const p = portainerPlan({ deployed: false });
  const parsed = DeployPlanSchema.parse({
    ...p,
    app: { ...p.app, name: "shop-preview" },
    deploy: { ...p.deploy, snapshots: false },
    target: { ...p.target, swarm: true },
  });
  return {
    ...parsed,
    environment: base.environment,
  } as DeployPlan;
}

function makeFakeSwarmRemote(opts: { stacks?: string[] } = {}) {
  const calls: { cmd: string; input?: string }[] = [];
  const stacks = opts.stacks ?? [];
  const remote: RemoteExec = {
    host: HOST,
    async run(cmd, runOpts): Promise<CommandResult> {
      calls.push({ cmd, ...(runOpts?.input === undefined ? {} : { input: runOpts.input }) });
      if (cmd.includes("---OPSCREW_SWARM_INFO---")) {
        return {
          exitCode: 0,
          stdout: [
            "---OPSCREW_SWARM_INFO---",
            JSON.stringify({
              LocalNodeState: "active",
              ControlAvailable: true,
              NodeID: NODE,
              Nodes: 1,
              Managers: 1,
              Cluster: { ID: CLUSTER },
            }),
            "---OPSCREW_SWARM_STACKS---",
            ...stacks.map((s) => JSON.stringify({ Name: s, Services: 1 })),
            "---OPSCREW_SWARM_SERVICES---",
            "---OPSCREW_SWARM_COMPOSE---",
          ].join("\n"),
          stderr: "",
        };
      }
      if (cmd.includes("---SWARM---") && cmd.includes("---STACKS---")) {
        return {
          exitCode: 0,
          stdout: [
            "---SWARM---",
            `active true ${CLUSTER} ${NODE}`,
            "---STACKS---",
            ...stacks,
            "---FILES---",
            "HELPER=0",
            "MANIFEST=0",
            "GC_TIMER=0",
          ].join("\n"),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  return {
    calls,
    own: {
      remote: () => remote,
    },
  };
}

describe("Own Swarm pull-request previews (Feature 113, T11312, FR-11314)", () => {
  it("refuses Portainer Swarm previews with why and what to use instead", async () => {
    const { deps, plan: base } = await previewProject();
    const portainerSwarm = portainerSwarmPreviewPlan(base);
    expect(() => requireOwnSwarmPreviewsTarget(portainerSwarm)).toThrow(
      /Portainer Swarm.*PORTAINER_API_KEY.*ADR 0026/s,
    );
    await expect(
      provisionOwnSwarmPreviews(
        deps,
        portainerSwarm,
        {},
        { repository: { owner: "acme", repo: "shop" } },
      ),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("your own Docker Swarm over SSH"),
    });
  });

  it("enforces ADR 0026 production-stack isolation on the preview Swarm", () => {
    const plan = ownSwarmPreviewPlan(previewTestPlan());
    // Refuses production stack
    expect(() =>
      requireNoProdStackOnPreviewSwarm(plan, ["opscrew-shop"], {
        prodApp: "shop",
        rerun: "opscrew provision --env preview",
      }),
    ).toThrow(/production stack "opscrew-shop"/);

    // Refuses unknown foreign stack
    expect(() =>
      requireNoProdStackOnPreviewSwarm(plan, ["opscrew-billing"], {
        prodApp: "shop",
        rerun: "opscrew provision --env preview",
      }),
    ).toThrow(/"opscrew-billing"/);

    // Allows non-prod shared stack when explicitly opted in via environment.previews.server
    const basePreview = previewTestPlan();
    const sharedPlan = ownSwarmPreviewPlan(basePreview, {
      environment: {
        ...basePreview.environment,
        previews: {
          ...basePreview.environment?.previews,
          server: { environment: "dev" },
        },
      },
    });
    expect(() =>
      requireNoProdStackOnPreviewSwarm(sharedPlan, ["opscrew-shop-dev"], {
        prodApp: "shop",
        sharedApp: "shop-dev",
        rerun: "opscrew provision --env preview",
      }),
    ).not.toThrow();
  });

  it("plans in --plan-only without mutating, then provisions and destroys end-to-end with hash-bound approval and stdin-only values", async () => {
    const { deps, plan: base, root } = await previewProject();
    const plan = ownSwarmPreviewPlan(base);
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await writeFile(join(root, ".env.preview"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
    await recordOwnServer(deps.paths, {
      host: HOST,
      port: 22,
      user: "root",
      keyPath: deps.paths.files.deployKey,
      agent: false,
    });
    await writeFile(deps.paths.files.knownHosts, `${HOST_KEY_LINE}\n`);
    deps.runner = {
      async run(cmd, args) {
        if (cmd === "ssh-keyscan") {
          return { exitCode: 0, stdout: `${HOST_KEY_LINE}\n`, stderr: "", timedOut: false };
        }
        if (cmd === "ssh-keygen" && args.includes("-lf")) {
          return {
            exitCode: 0,
            stdout: `256 ${HOST_KEY_FP} ${HOST} (ED25519)\n`,
            stderr: "",
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    // 1. --plan-only inspects read-only, writes no remote mutations, returns swarmPlanHash.
    const planOnlyRemote = makeFakeSwarmRemote();
    const planned = await provisionOwnSwarmPreviews(
      deps,
      plan,
      { planOnly: true, hostKey: HOST_KEY_FP, services: { own: planOnlyRemote.own } },
      { repository: { owner: "acme", repo: "shop" } },
    );
    expect(planned.applied).toBe(false);
    expect(planned.swarmPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(
      planOnlyRemote.calls.every(
        (c) => !c.cmd.includes(SWARM_PREVIEW_HELPER_PATH) || c.cmd.includes("---FILES---"),
      ),
    ).toBe(true);
    expect(await readOwnSwarmPin(deps.paths)).toBeUndefined();

    // 2. Full provision applies approved plan, streams values strictly on stdin, pins Swarm node.
    const applyRemote = makeFakeSwarmRemote();
    const applied = await provisionOwnSwarmPreviews(
      deps,
      plan,
      { secrets: false, hostKey: HOST_KEY_FP, services: { own: applyRemote.own } },
      { repository: { owner: "acme", repo: "shop" } },
    );
    expect(applied.applied).toBe(true);
    expect(applied.swarmPlanHash).toBe(planned.swarmPlanHash);
    expect(await readOwnSwarmPin(deps.paths)).toEqual({
      clusterId: CLUSTER,
      dataNodeId: NODE,
    });
    // Install call ran with SWARM_GUARD and streamed STRIPE only on stdin (base64), never in script/audit.
    const installCall = applyRemote.calls.find((c) => c.input !== undefined);
    expect(installCall).toBeDefined();
    expect(installCall?.cmd).toContain(`active true ${CLUSTER} ${NODE}`);
    expect(installCall?.cmd).not.toContain(STRIPE);
    expect(
      Buffer.from(installCall?.input?.split("\n")[0] ?? "", "base64").toString("utf8"),
    ).toContain(`STRIPE_SECRET_KEY=${STRIPE}`);
    expect(JSON.stringify(deps.audit.entries)).not.toContain(STRIPE);

    // 3. Provision refuses if production stack runs on the Swarm.
    const prodPaths = environmentPaths(deps.paths, "prod");
    await writeArtifact("plan", prodPaths.files.plan, ownPlan({ deployed: true }));
    const prodSwarmRemote = makeFakeSwarmRemote({ stacks: ["opscrew-shop"] });
    await expect(
      provisionOwnSwarmPreviews(
        deps,
        plan,
        { secrets: false, hostKey: HOST_KEY_FP, services: { own: prodSwarmRemote.own } },
        { repository: { owner: "acme", repo: "shop" } },
      ),
    ).rejects.toThrow(/production stack "opscrew-shop"/);

    // 4. Destroy tears down active PR stacks, revokes key first, and removes pin.
    const destroyRemote = makeFakeSwarmRemote({
      stacks: ["opscrew-shop-preview-pr-42", "opscrew-shop-preview-pr-7"],
    });
    const destroyed = await destroyOwnSwarmPreviews(deps, plan, {
      hostKey: HOST_KEY_FP,
      services: { own: destroyRemote.own },
    });
    expect(destroyed.destroyed.map((r) => r.name)).toEqual([
      "opscrew-shop-preview-pr-42",
      "opscrew-shop-preview-pr-7",
      "shop-preview",
    ]);
    const removeCall = destroyRemote.calls.find((c) => c.cmd.includes("docker stack rm"));
    expect(removeCall).toBeDefined();
    expect(removeCall?.cmd.indexOf("authorized_keys")).toBeLessThan(
      removeCall?.cmd.indexOf("docker stack rm") ?? 0,
    );
    expect(await readOwnSwarmPin(deps.paths)).toBeUndefined();
  });

  it("routes listPreviews, previewLogs, and destroyPreview through /usr/local/libexec/opscrew-swarm-preview on Own Swarm", async () => {
    const { deps, plan: base } = await previewProject();
    const plan = ownSwarmPreviewPlan(base);
    await recordOwnServer(deps.paths, {
      host: HOST,
      port: 22,
      user: "root",
      keyPath: deps.paths.files.deployKey,
      agent: false,
    });
    await writeFile(deps.paths.files.knownHosts, `${HOST_KEY_LINE}\n`);
    const commands: string[] = [];
    const makeRemote = (stdout: string) => () => ({
      host: HOST,
      async run(cmd: string) {
        commands.push(cmd);
        return { exitCode: 0, stdout, stderr: "" };
      },
    });

    const domain = plan.environment?.previews?.domain ?? "preview.example.com";
    const list = await listPreviews(deps, plan, {
      services: {
        remote: makeRemote(
          `42 running - 1700000100 1700000200 sha256:${"a".repeat(64)} pr-42-abc1234567.${domain}\nopscrew-swarm-preview: listed 1/3\n`,
        ),
      },
    });
    expect(list.count).toBe(1);
    expect(list.cap).toBe(3);
    expect(list.previews[0]?.number).toBe(42);

    const logs = await previewLogs(deps, plan, "42", {
      services: {
        remote: makeRemote(
          "== opscrew-shop-preview-pr-42_app ==\nready\nopscrew-swarm-preview: listed 42\n",
        ),
      },
    });
    expect(logs).toContain("ready");

    await destroyPreview(deps, plan, "42", {
      services: {
        remote: makeRemote("opscrew-swarm-preview: removed 42\n"),
      },
    });

    expect(commands).toEqual([
      `${SWARM_PREVIEW_HELPER_PATH} shop-preview list`,
      `${SWARM_PREVIEW_HELPER_PATH} shop-preview logs 42`,
      `${SWARM_PREVIEW_HELPER_PATH} shop-preview down 42`,
    ]);
  });
});
