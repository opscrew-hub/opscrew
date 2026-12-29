import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SWARM_PREVIEW_HELPER_PATH } from "@opscrew/connector-ssh-host";
import type { CommandResult, IacEngine, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { readOwnSwarmPin } from "../own/swarm";
import { recordOwnServer, updateServerAddresses } from "../shared";
import { fakeCloudflare, ownPlan, portainerPlan, previewTestPlan } from "../testing";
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

function makeFakeSwarmRemote(
  opts: {
    app?: string;
    stacks?: string[];
    installed?: {
      helperSha256: string;
      manifestSha256: string;
      gcServiceSha256: string;
      gcTimerSha256: string;
      edgeStackSha256: string;
      edgeCaddyfileSha256: string;
      valuesSha256: string;
    };
    privilege?: "root" | "sudo";
  } = {},
) {
  const calls: { cmd: string; input?: string }[] = [];
  const stacks = opts.stacks ?? [];
  const priv = opts.privilege ?? "root";
  const remote: RemoteExec = {
    host: HOST,
    async run(cmd, runOpts): Promise<CommandResult> {
      calls.push({ cmd, ...(runOpts?.input === undefined ? {} : { input: runOpts.input }) });
      if (cmd.includes("opscrew:privilege") || cmd.includes("sudo-password")) {
        return { exitCode: 0, stdout: `${priv}\n`, stderr: "" };
      }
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
        const inst = opts.installed;
        return {
          exitCode: 0,
          stdout: [
            "---SWARM---",
            `active true ${CLUSTER} ${NODE}`,
            "---STACKS---",
            ...stacks,
            ...(inst === undefined ? [] : [`opscrew-${opts.app ?? "shop-preview"}-preview-edge`]),
            "---FILES---",
            `HELPER=${inst === undefined ? 0 : 1}`,
            `MANIFEST=${inst === undefined ? 0 : 1}`,
            `GC_TIMER=${inst === undefined ? 0 : 1}`,
            `EDGE_NET=${inst === undefined ? 0 : 1}`,
            `KEY_LINE=${inst === undefined ? 0 : 1}`,
            ...(inst === undefined
              ? []
              : [
                  `HELPER_SHA=${inst.helperSha256}`,
                  `MANIFEST_SHA=${inst.manifestSha256}`,
                  `GC_SVC_SHA=${inst.gcServiceSha256}`,
                  `GC_TMR_SHA=${inst.gcTimerSha256}`,
                  `EDGE_STACK_SHA=${inst.edgeStackSha256}`,
                  `EDGE_CADDY_SHA=${inst.edgeCaddyfileSha256}`,
                  `VALUES_SHA=${inst.valuesSha256}`,
                ]),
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

    // 4. Destroy tears down active PR stacks, preview edge stack & network (B6), revokes key first, and removes pin.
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
      "opscrew-shop-preview-preview-edge",
      "shop-preview",
    ]);
    const removeCall = destroyRemote.calls.find((c) => c.cmd.includes("docker stack rm"));
    expect(removeCall).toBeDefined();
    expect(removeCall?.cmd.indexOf("authorized_keys")).toBeLessThan(
      removeCall?.cmd.indexOf("docker stack rm") ?? 0,
    );
    expect(removeCall?.cmd).toContain("docker network rm");
    expect(removeCall?.cmd).toContain("docker volume rm");
    expect(await readOwnSwarmPin(deps.paths)).toBeUndefined();
  });

  it("provisions Cloudflare wildcard DNS, settles second provision to in-place with 0 approvals (B1, L1), and matches recorded SSH user (B2)", async () => {
    const { deps, plan: base, root } = await previewProject();
    const plan = ownSwarmPreviewPlan(base);
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await writeFile(join(root, ".env.preview"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
    await recordOwnServer(deps.paths, {
      host: HOST,
      port: 22,
      user: "ubuntu",
      keyPath: deps.paths.files.deployKey,
      agent: false,
    });
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      deployment: { ipv4: HOST, ipv6: "2001:db8::88" },
    }));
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

    const cfPlanHash = sha256Hex("preview-wildcard-dns");
    const engineCalls: string[] = [];
    const seenEnvs: Record<string, string | undefined>[] = [];
    let cfPending = true;
    const fakeEngine = {
      info: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
      async init(_d: string, opts?: { env?: Record<string, string | undefined> }) {
        if (opts?.env !== undefined) seenEnvs.push({ ...opts.env });
      },
      async validate() {
        return { valid: true, diagnostics: [] };
      },
      async plan(_d: string, planFile: string) {
        engineCalls.push("plan");
        const changes = cfPending
          ? [
              {
                address: "module.records.cloudflare_dns_record.wildcard[0]",
                type: "cloudflare_dns_record",
                name: "wildcard",
                provider: "cloudflare",
                action: "create" as const,
              },
            ]
          : [];
        return {
          engine: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
          dir: _d,
          planFile,
          planHash: cfPlanHash,
          createdAt: "2026-12-29T00:00:00.000Z",
          changes,
          counts: { create: changes.length, update: 0, delete: 0, replace: 0, noop: 0 },
          hasDestroy: false,
          planJson: {},
        };
      },
      async apply(_d: string, _pf: string, approval: { approvedPlanHash: string }) {
        engineCalls.push(`apply:${approval.approvedPlanHash}`);
        cfPending = false;
        return { ok: true, outputs: {}, log: "" };
      },
      async output() {
        return {};
      },
    } as unknown as IacEngine;

    const firstRemote = makeFakeSwarmRemote({ privilege: "sudo" });
    const first = await provisionOwnSwarmPreviews(
      deps,
      plan,
      {
        secrets: false,
        hostKey: HOST_KEY_FP,
        services: {
          own: firstRemote.own,
          cloudflare: fakeCloudflare(),
          engine: async () => fakeEngine,
        },
      },
      { repository: { owner: "acme", repo: "shop" } },
    );
    expect(first.applied).toBe(true);
    expect(engineCalls).toContain(`apply:${cfPlanHash}`);

    // B2: install wrapped in sudo -n and uses ubuntu for both authorized_keys and workflow.
    const installCall = firstRemote.calls.find((c) => c.input !== undefined);
    expect(installCall?.cmd.startsWith("sudo -n ")).toBe(true);
    expect(installCall?.cmd).toMatch(/SSH_USER=(?:'|'\\'')ubuntu(?:'|'\\'')/);
    const stdinParts = (installCall?.input ?? "").split("\n");
    const installed = {
      valuesSha256: sha256Hex(Buffer.from(stdinParts[0] ?? "", "base64").toString("utf8")),
      helperSha256: sha256Hex(Buffer.from(stdinParts[1] ?? "", "base64").toString("utf8")),
      manifestSha256: sha256Hex(Buffer.from(stdinParts[2] ?? "", "base64").toString("utf8")),
      gcServiceSha256: sha256Hex(Buffer.from(stdinParts[3] ?? "", "base64").toString("utf8")),
      gcTimerSha256: sha256Hex(Buffer.from(stdinParts[4] ?? "", "base64").toString("utf8")),
      edgeStackSha256: sha256Hex(Buffer.from(stdinParts[5] ?? "", "base64").toString("utf8")),
      edgeCaddyfileSha256: sha256Hex(Buffer.from(stdinParts[6] ?? "", "base64").toString("utf8")),
    };

    // L5: Cloudflare engine received resolved IPv4 and IPv6 via setAddressVariables.
    expect(seenEnvs[0]?.TF_VAR_server_ipv4).toBe(HOST);
    expect(seenEnvs[0]?.TF_VAR_server_ipv6).toBe("2001:db8::88");

    // L1: second provision with matching installed digests & repo files settles to in-place with ZERO approval prompts!
    let approvalCalls = 0;
    const origRequest = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = (async (req) => {
      approvalCalls += 1;
      return origRequest(req);
    }) as typeof deps.approvals.request;
    const secondRemote = makeFakeSwarmRemote({
      app: plan.app.name,
      installed,
      privilege: "sudo",
    });
    const second = await provisionOwnSwarmPreviews(
      deps,
      plan,
      {
        secrets: false,
        hostKey: HOST_KEY_FP,
        services: {
          own: secondRemote.own,
          cloudflare: fakeCloudflare(),
          engine: async () => fakeEngine,
        },
      },
      { repository: { owner: "acme", repo: "shop" } },
    );
    expect(second.applied).toBe(false);
    expect(approvalCalls).toBe(0);
    expect(deps.reporter.text()).toContain("already in place");

    // L2: editing a preview value changes values.env digest, so provision re-applies instead of settling to in-place!
    const rotated = fakeSecret("stripe-live-key", "own-swarm-preview-rotated");
    await writeFile(join(root, ".env.preview"), `STRIPE_SECRET_KEY=${rotated}\n`);
    const thirdRemote = makeFakeSwarmRemote({
      app: plan.app.name,
      installed,
      privilege: "sudo",
    });
    const third = await provisionOwnSwarmPreviews(
      deps,
      plan,
      {
        secrets: false,
        hostKey: HOST_KEY_FP,
        services: {
          own: thirdRemote.own,
          cloudflare: fakeCloudflare(),
          engine: async () => fakeEngine,
        },
      },
      { repository: { owner: "acme", repo: "shop" } },
    );
    expect(third.applied).toBe(true);
    expect(approvalCalls).toBeGreaterThan(0);

    // L5: a hostname in ownRecord.host with no recorded IPv4 in server.json is refused instead of passed raw to TF_VAR_server_ipv4.
    await updateServerAddresses(deps.paths, (current) => {
      const { deployment: _drop, ...rest } = current;
      return rest;
    });
    await recordOwnServer(deps.paths, {
      host: "swarm.example.com",
      port: 22,
      user: "ubuntu",
      keyPath: deps.paths.files.deployKey,
      agent: false,
    });
    await writeFile(
      deps.paths.files.knownHosts,
      `swarm.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n`,
    );
    await expect(
      provisionOwnSwarmPreviews(
        deps,
        plan,
        {
          secrets: false,
          hostKey: HOST_KEY_FP,
          services: {
            own: makeFakeSwarmRemote({ privilege: "sudo" }).own,
            cloudflare: fakeCloudflare(),
            engine: async () => fakeEngine,
          },
        },
        { repository: { owner: "acme", repo: "shop" } },
      ),
    ).rejects.toThrow(/is not an IPv4 address/);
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
