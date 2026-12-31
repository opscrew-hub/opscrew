import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SWARM_PREVIEW_HELPER_PATH } from "@opscrew/connector-ssh-host";
import type {
  ApprovalRequest,
  CommandResult,
  IacEngine,
  IacInitOptions,
  RemoteExec,
} from "@opscrew/contracts";
import { sha256Hex, tfstateFile } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { plansOnly } from "../destroy/__fixtures__/plan-only";
import { runDestroy } from "../destroy/run";
import type { DestroyOptions, DestroyPreview } from "../destroy/types";
import { runDrift } from "../drift/run";
import { environmentPaths } from "../environments/paths";
import { readOwnSwarmPin, removeOwnSwarmPin } from "../own/swarm";
import { previewDeploymentFiles } from "../provision/render";
import type { ProvisionOptions } from "../provision/types";
import { recordOwnServer, updateServerAddresses } from "../shared";
import { fakeCloudflare, ownPlan, portainerPlan, previewTestPlan } from "../testing";
import { mergeSetup } from "./__fixtures__/gate";
import { ownSwarmPreviewProject } from "./__fixtures__/own-swarm";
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
    /** Of `stacks`, those whose services or volumes don't have the app's preview label. */
    foreign?: string[];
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
            "---FOREIGN---",
            ...(opts.foreign ?? []),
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
      const stdout = cmd.includes("docker stack rm")
        ? `kept:${(opts.foreign ?? []).map((stack) => ` ${stack}`).join("")}\n`
        : "";
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
  return {
    calls,
    own: {
      remote: () => remote,
    },
  };
}

/** The digests of what the installation among `calls` sent, as an inspection then reports them. */
function installedBy(calls: readonly { input?: string }[]) {
  const lines = calls.find(({ input }) => input !== undefined)?.input?.split("\n") ?? [];
  const digest = (line: number) =>
    sha256Hex(Buffer.from(lines[line] ?? "", "base64").toString("utf8"));
  return {
    valuesSha256: digest(0),
    helperSha256: digest(1),
    manifestSha256: digest(2),
    gcServiceSha256: digest(3),
    gcTimerSha256: digest(4),
    edgeStackSha256: digest(5),
    edgeCaddyfileSha256: digest(6),
  };
}

/**
 * An engine whose root is the previews' wildcard record. It keeps its state where `init` is told,
 * else beside the code, and needs the manager's address for every plan, as the real one does.
 */
function wildcardEngine() {
  const planHash = sha256Hex("preview-wildcard-dns");
  let there = false;
  let state = "";
  const dns = {
    /** The environment each `init` got. */
    envs: [] as Record<string, string | undefined>[],
    applied: 0,
    fails: false,
    engine: undefined as unknown as IacEngine,
  };
  const change = (action: "create" | "delete") => ({
    address: "module.records.cloudflare_dns_record.wildcard[0]",
    type: "cloudflare_dns_record",
    name: "wildcard",
    provider: "cloudflare",
    action,
  });
  dns.engine = {
    info: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
    async init(dir: string, options?: IacInitOptions) {
      dns.envs.push({ ...options?.env });
      state = options?.backendConfig?.path ?? join(dir, "terraform.tfstate");
    },
    async validate() {
      return { valid: true, diagnostics: [] };
    },
    async plan(
      dir: string,
      planFile: string,
      options?: IacInitOptions & { destroy?: boolean; refreshOnly?: boolean },
    ) {
      if (!options?.env?.TF_VAR_server_ipv4) throw new Error("No value for server_ipv4");
      const destroy = options.destroy === true;
      const changes =
        options.refreshOnly === true || there !== destroy
          ? []
          : [change(destroy ? "delete" : "create")];
      return {
        engine: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
        dir,
        planFile,
        planHash,
        createdAt: "2026-12-29T00:00:00.000Z",
        changes,
        counts: { create: 0, update: 0, delete: 0, replace: 0, noop: 0 },
        hasDestroy: destroy,
        planJson: {},
      };
    },
    async apply() {
      if (dns.fails) return { ok: false, outputs: {}, log: "Error: the zone is locked" };
      dns.applied += 1;
      there = !there;
      await mkdir(dirname(state), { recursive: true });
      await writeFile(state, JSON.stringify({ version: 4 }));
      return { ok: true, outputs: {}, log: "" };
    },
    async output() {
      return {};
    },
    async stateResources() {
      return there ? [change("create").address] : [];
    },
  } as unknown as IacEngine;
  return dns;
}

/** {@link ownSwarmPreviewProject} with the previews' own value and the manager's recorded login. */
async function swarmProject(options: { answer?: (request: ApprovalRequest) => boolean } = {}) {
  const plan = ownSwarmPreviewPlan(previewTestPlan());
  const project = await ownSwarmPreviewProject({
    plan,
    hostKey: HOST_KEY_LINE.slice(HOST.length + 1),
    ...options,
  });
  await writeFile(join(project.root, ".env.preview"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
  await recordOwnServer(project.deps.paths, { host: HOST, port: 22, user: "root", agent: true });
  /** Provisions with `remote` as the manager, while the user answers `answer`. */
  const provision = (
    remote: ReturnType<typeof makeFakeSwarmRemote>,
    extra: ProvisionOptions = {},
  ) =>
    provisionOwnSwarmPreviews(
      project.deps,
      plan,
      {
        hostKey: HOST_KEY_FP,
        ...extra,
        services: { own: remote.own, github: project.github, ...extra.services },
      },
      project.input,
    );
  return { ...project, plan, provision };
}

describe("Own Swarm pull-request previews (Feature 113, T11312, FR-11314)", () => {
  it("sets nothing up over SSH for a Swarm in Portainer", async () => {
    const { deps, input } = await swarmProject();
    const portainerSwarm = portainerSwarmPreviewPlan(previewTestPlan());
    expect(() => requireOwnSwarmPreviewsTarget(portainerSwarm)).toThrow(/target\.provider: own/);
    await expect(provisionOwnSwarmPreviews(deps, portainerSwarm, {}, input)).rejects.toMatchObject({
      code: "INVALID_INPUT",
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
    const { deps, plan, provision, git, root, bare } = await swarmProject();
    const secrets = { secrets: false } as const;

    // 1. --plan-only inspects read-only, writes no remote mutations, returns swarmPlanHash.
    const planOnlyRemote = makeFakeSwarmRemote();
    const planned = await provision(planOnlyRemote, { planOnly: true });
    expect(planned.applied).toBe(false);
    expect(await git(root, "branch", "--show-current")).toBe("main");
    expect(await git(bare, "branch", "--format=%(refname:short)")).toBe("main");
    expect(planned.swarmPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(
      planOnlyRemote.calls.every(
        (c) => !c.cmd.includes(SWARM_PREVIEW_HELPER_PATH) || c.cmd.includes("---FILES---"),
      ),
    ).toBe(true);
    expect(await readOwnSwarmPin(deps.paths)).toBeUndefined();

    // 2. Full provision applies approved plan, streams values strictly on stdin, pins Swarm node.
    const applyRemote = makeFakeSwarmRemote();
    const applied = await provision(applyRemote, secrets);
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
    await expect(provision(prodSwarmRemote, secrets)).rejects.toThrow(
      /production stack "opscrew-shop"/,
    );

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
    expect(deps.reporter.text()).not.toContain("OpsCrew left");
  }, 120_000);

  it("stores the preview key in GitHub and opens the pull request with the workflow", async () => {
    const { deps, root, git, bare, github, provision, requests } = await swarmProject();
    const result = await provision(makeFakeSwarmRemote());
    expect(requests.map(({ kind }) => kind)).toEqual([
      "repo-write",
      "host-apply",
      "github-secrets",
      "git-push",
      "pull-request",
    ]);
    expect(result).toMatchObject({
      applied: true,
      published: true,
      pushed: true,
      base: "main",
      branch: "opscrew/deploy-setup",
      prUrl: expect.stringContaining("https://"),
    });

    // The key GitHub asks with is the restricted one, and it connects only to the confirmed manager.
    expect([...github.secrets.keys()].sort()).toEqual([
      "OPSCREW_PREVIEW_BUILD_ENV",
      "OPSCREW_PREVIEW_BUILD_SECRETS",
      "OPSCREW_PREVIEW_HOST",
      "OPSCREW_PREVIEW_SSH_KNOWN_HOSTS",
      "OPSCREW_PREVIEW_SSH_PRIVATE_KEY",
    ]);
    expect(github.secrets.get("OPSCREW_PREVIEW_HOST")).toBe(HOST);
    expect(github.secrets.get("OPSCREW_PREVIEW_SSH_KNOWN_HOSTS")).toBe(`${HOST_KEY_LINE}\n`);

    // What the pull request brings: the workflow, the recipe and the plan, with no value or address.
    const branch = "opscrew/deploy-setup";
    const files = (await git(bare, "diff", "--name-only", `main...${branch}`)).split("\n");
    expect(files).toEqual(
      expect.arrayContaining([
        ".github/workflows/opscrew-preview.yml",
        "opscrew/environments/preview/plan.yaml",
        "opscrew/environments/preview/previews/settings.env",
        "opscrew/environments/preview/previews/recipe.sha256",
      ]),
    );
    const pull = github.pulls[0];
    expect(github.pulls).toHaveLength(1);
    expect(pull?.body).toContain("recipe.sha256");
    expect(pull?.body).not.toContain("bin/opscrew-preview");
    expect(pull?.body).toContain("Once this pull request is merged");
    const committed = await git(root, "log", "-p", "--all", "--format=%B");
    for (const hidden of [
      STRIPE,
      HOST,
      github.secrets.get("OPSCREW_PREVIEW_SSH_PRIVATE_KEY") ?? "none",
    ]) {
      expect(committed).not.toContain(hidden);
      expect(pull?.body).not.toContain(hidden);
    }
    expect(deps.reporter.text()).toContain(
      "is merged, each pull request from a branch of this repository",
    );
  }, 120_000);

  it("opens the pull request on the next run too, when nothing on the Swarm is left to do", async () => {
    let publishes = false;
    const { github, provision, requests } = await swarmProject({
      answer: ({ kind }) => publishes || kind !== "github-secrets",
    });
    const first = makeFakeSwarmRemote();
    await expect(provision(first)).rejects.toThrow("OpsCrew opened no pull request");
    expect(github.pulls).toEqual([]);
    expect(github.secrets.size).toBe(0);

    publishes = true;
    requests.length = 0;
    const again = makeFakeSwarmRemote({ installed: installedBy(first.calls) });
    const second = await provision(again);
    expect(second).toMatchObject({ applied: false, published: true, pushed: true });
    expect(requests.map(({ kind }) => kind)).toEqual([
      "github-secrets",
      "git-push",
      "pull-request",
    ]);
    expect(again.calls.some(({ input }) => input !== undefined)).toBe(false);
    expect(github.secrets.has("OPSCREW_PREVIEW_SSH_PRIVATE_KEY")).toBe(true);
    expect(github.pulls).toHaveLength(1);
  }, 120_000);

  it("says what is missing when the secrets are not stored", async () => {
    const { deps, github, provision } = await swarmProject();
    expect(await provision(makeFakeSwarmRemote(), { secrets: false })).toMatchObject({
      published: true,
    });
    expect(deps.reporter.text()).toContain("The deploy secrets are not stored in GitHub Actions");
    expect(deps.reporter.text()).not.toContain("is merged, each pull request");
    expect(github.pulls[0]?.body).toContain(
      "**Before merging, run `opscrew provision --env preview`",
    );
  }, 120_000);

  it("stops before anything changes when this computer has no host key of the manager", async () => {
    const { deps, root, git, provision, requests } = await swarmProject();
    const remote = makeFakeSwarmRemote();
    const shell = remote.own.remote();
    const run = async (...args: Parameters<RemoteExec["run"]>) => {
      await rm(deps.paths.files.knownHosts, { force: true });
      return shell.run(...args);
    };
    await expect(
      provision({ ...remote, own: { remote: () => ({ ...shell, run }) } }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("no confirmed SSH host key of your Swarm manager"),
    });
    expect(requests).toEqual([]);
    expect(remote.calls.some(({ input }) => input !== undefined)).toBe(false);
    expect(existsSync(join(root, ".github"))).toBe(false);
    expect(await git(root, "branch", "--show-current")).toBe("main");
  }, 120_000);

  it("leaves a stack that only has a preview's name, and says so", async () => {
    const { deps, plan, requests } = await swarmProject();
    const mine = "opscrew-shop-preview-pr-42";
    const theirs = "opscrew-shop-preview-pr-9";
    const remote = makeFakeSwarmRemote({ stacks: [mine, theirs], foreign: [theirs] });
    const destroyed = await destroyOwnSwarmPreviews(deps, plan, {
      hostKey: HOST_KEY_FP,
      services: { own: remote.own },
    });
    const asked = requests.find(({ kind }) => kind === "host-apply")?.details ?? "";
    expect(asked).toContain(`Active preview stacks to remove: ${mine}\n`);
    expect(asked).toContain(
      `Not this app's previews in spite of their names, so they stay: ${theirs}`,
    );
    expect(destroyed.destroyed.map(({ name }) => name)).not.toContain(theirs);
    expect(deps.reporter.text()).toContain(`OpsCrew left ${theirs} on the Swarm`);
  }, 120_000);

  it("provisions Cloudflare wildcard DNS, settles second provision to in-place with 0 approvals (B1, L1), and matches recorded SSH user (B2)", async () => {
    const { deps, git, root, bare, provision: provisionWith } = await swarmProject();
    await recordOwnServer(deps.paths, { host: HOST, port: 22, user: "ubuntu", agent: true });
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      deployment: { ipv4: HOST, ipv6: "2001:db8::88" },
    }));

    const dns = wildcardEngine();
    const provision = (remote: ReturnType<typeof makeFakeSwarmRemote>) =>
      provisionWith(remote, {
        secrets: false,
        services: { cloudflare: fakeCloudflare(), engine: async () => dns.engine },
      });
    const firstRemote = makeFakeSwarmRemote({ privilege: "sudo" });
    const first = await provision(firstRemote);
    expect(first.applied).toBe(true);
    expect(dns.applied).toBe(1);
    // Its state is this computer's, where destroy and drift look, and never beside the code.
    expect(existsSync(tfstateFile(deps.paths))).toBe(true);
    expect(existsSync(join(root, "opscrew", "infra", "preview", "terraform.tfstate"))).toBe(false);
    // The record's code is in the pull request too.
    const proposed = await git(bare, "diff", "--name-only", "main...opscrew/deploy-setup");
    expect(proposed).toContain("opscrew/infra/preview/main.tf");

    // B2: install wrapped in sudo -n and uses ubuntu for both authorized_keys and workflow.
    const installCall = firstRemote.calls.find((c) => c.input !== undefined);
    expect(installCall?.cmd.startsWith("sudo -n ")).toBe(true);
    expect(installCall?.cmd).toMatch(/SSH_USER=(?:'|'\\'')ubuntu(?:'|'\\'')/);
    const installed = installedBy(firstRemote.calls);

    // L5: Cloudflare engine received resolved IPv4 and IPv6 via setAddressVariables.
    expect(dns.envs[0]?.TF_VAR_server_ipv4).toBe(HOST);
    expect(dns.envs[0]?.TF_VAR_server_ipv6).toBe("2001:db8::88");

    // L1: second provision with matching installed digests & repo files settles to in-place with ZERO approval prompts!
    await mergeSetup({ git, root });
    let approvalCalls = 0;
    const origRequest = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = (async (req) => {
      approvalCalls += 1;
      return origRequest(req);
    }) as typeof deps.approvals.request;
    const second = await provision(makeFakeSwarmRemote({ installed, privilege: "sudo" }));
    expect(second.applied).toBe(false);
    expect(approvalCalls).toBe(0);
    expect(deps.reporter.text()).toContain("already in place");

    // L2: editing a preview value changes values.env digest, so provision re-applies instead of settling to in-place!
    const rotated = fakeSecret("stripe-live-key", "own-swarm-preview-rotated");
    await writeFile(join(root, ".env.preview"), `STRIPE_SECRET_KEY=${rotated}\n`);
    const third = await provision(makeFakeSwarmRemote({ installed, privilege: "sudo" }));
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
      agent: true,
    });
    await expect(provision(makeFakeSwarmRemote({ privilege: "sudo" }))).rejects.toThrow(
      /is not an IPv4 address/,
    );
  }, 180_000);

  it("destroy asks for the previews and their record before the first change, and --plan-only changes neither", async () => {
    let refused = "nothing";
    const { deps, git, root, provision, requests } = await swarmProject({
      answer: ({ title }) => !title.includes(refused),
    });
    const dns = wildcardEngine();
    const services = { cloudflare: fakeCloudflare(), engine: async () => dns.engine };
    await provision(makeFakeSwarmRemote(), { secrets: false, services });
    await mergeSetup({ git, root });
    const remote = makeFakeSwarmRemote({ stacks: ["opscrew-shop-preview-pr-42"] });
    const destroy = (options: DestroyOptions = {}) =>
      runDestroy(deps, { services: { ...services, own: remote.own }, ...options });
    const removals = () => remote.calls.filter(({ cmd }) => cmd.includes("docker stack rm")).length;
    const destroyedAt = async () =>
      (await readArtifact("plan", deps.paths.files.plan)).deployment.destroyedAt;

    requests.length = 0;
    const previews: DestroyPreview[] = [];
    const confirm = async (preview: DestroyPreview) => {
      previews.push(preview);
      return true;
    };
    await plansOnly(root, () => destroy({ planOnly: true, confirm }));
    expect(requests.map(({ kind }) => kind)).toEqual(["host-apply", "iac-apply"]);
    expect(previews[0]).toMatchObject({
      hostSteps: [expect.stringContaining("PR previews")],
      resources: [{ type: "cloudflare_dns_record" }],
    });

    refused = "wildcard DNS";
    await expect(destroy()).rejects.toThrow("Nothing was changed");
    expect([removals(), dns.applied]).toEqual([0, 1]);

    // A removal that fails at Cloudflare isn't recorded as done, and the next run finishes it.
    refused = "nothing";
    dns.fails = true;
    await expect(destroy()).rejects.toMatchObject({
      code: "ENGINE_FAILED",
      message: expect.stringContaining("the zone is locked"),
    });
    expect(await destroyedAt()).toBeUndefined();
    dns.fails = false;
    const { destroyed } = await destroy();
    expect(destroyed.map(({ type }) => type)).toContain("cloudflare_dns_record");
    expect(dns.applied).toBe(2);
    expect(await destroyedAt()).toBeDefined();
    // The state is still there and holds nothing: there is no record left to plan for.
    requests.length = 0;
    await plansOnly(root, () => destroy({ planOnly: true, confirm }));
    expect(requests.map(({ kind }) => kind)).toEqual(["host-apply"]);
  }, 180_000);

  it("destroy --plan-only without a record of its own changes nothing", async () => {
    const { deps, root, provision, requests } = await swarmProject();
    await provision(makeFakeSwarmRemote(), { secrets: false });
    requests.length = 0;
    const remote = makeFakeSwarmRemote({ stacks: ["opscrew-shop-preview-pr-42"] });
    await plansOnly(root, () =>
      runDestroy(deps, {
        services: { own: remote.own },
        planOnly: true,
        confirm: async () => true,
      }),
    );
    expect(requests.map(({ kind }) => kind)).toEqual(["host-apply"]);
    expect(remote.calls.some(({ cmd }) => cmd.includes("docker stack rm"))).toBe(false);
  }, 120_000);

  it("render writes the Swarm's recipe and workflow, and drift compares what is installed", async () => {
    const { deps, git, root, github, provision } = await swarmProject();
    const dns = wildcardEngine();
    const services = {
      cloudflare: fakeCloudflare(),
      engine: async () => dns.engine,
      github,
    };
    const RECIPE = "opscrew/environments/preview/previews";
    const WORKFLOW = ".github/workflows/opscrew-preview.yml";
    // The recipe names the Swarm, which is known only once provision has read it.
    const early = await previewDeploymentFiles(deps, { services });
    expect(early.created).toContain(WORKFLOW);
    expect(early.created.filter((file) => file.startsWith(RECIPE))).toEqual([]);
    expect(deps.reporter.text()).toContain(`The previews' recipe (${RECIPE}/) is left out`);

    const first = makeFakeSwarmRemote();
    await provision(first, { secrets: false, services });
    await mergeSetup({ git, root });
    const rendered = await previewDeploymentFiles(deps, { services });
    expect(rendered).toMatchObject({ changed: [], created: [] });
    const paths = rendered.files.map(({ path }) => path);
    expect(paths).toEqual(expect.arrayContaining([WORKFLOW, `${RECIPE}/recipe.sha256`]));
    // Never the recipe of a preview server, whose previews are Compose projects behind Caddy.
    expect(paths.some((path) => path.includes("bin/opscrew-preview"))).toBe(false);

    const installed = installedBy(first.calls);
    const drift = (options: Parameters<typeof makeFakeSwarmRemote>[0]) =>
      runDrift(deps, { services: { ...services, own: makeFakeSwarmRemote(options).own } });
    const clean = await drift({ installed });
    expect(clean.host?.differences).toEqual([]);
    expect(clean).toMatchObject({
      drift: [],
      pending: [],
      files: { changed: [], created: [] },
      provider: "own",
    });

    const changed = await drift({
      installed: {
        ...installed,
        helperSha256: sha256Hex("edited"),
        valuesSha256: sha256Hex("old"),
      },
      stacks: ["opscrew-billing"],
    });
    const details = changed.host?.differences.map(({ detail }) => detail).join("\n") ?? "";
    expect(details).toContain(
      "(/usr/local/libexec/opscrew-swarm-preview) is another than the plan",
    );
    expect(details).toContain("(values.env) are others than this computer has");
    expect(details).toContain("`opscrew provision --env preview` puts it back");
    expect(details).toContain('"opscrew-billing"');
    expect(details).not.toContain("Nothing was changed.");
    expect(changed.clean).toBe(false);

    const gone = await drift({});
    const missing = gone.host?.differences.map(({ detail }) => detail).join("\n") ?? "";
    expect(missing).toContain("is missing on the Swarm's manager");
    expect(missing).toContain(
      "On the Swarm the stack opscrew-shop-preview-preview-edge, which serves the previews, isn't there",
    );

    await removeOwnSwarmPin(deps.paths);
    const elsewhere = await drift({ installed });
    expect(elsewhere.notes?.join("\n")).toContain(
      "(.opscrew/own-swarm.json) is not on this computer",
    );
  }, 180_000);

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

    const service = "opscrew-shop-preview-pr-42_app";
    const token = fakeSecret("github-token", "swarm-preview-parts");
    deps.redactor.addName(token, "test-token");
    const long = `${"a".repeat(16_363)} ${token} end`;
    const time = "2026-10-11T11:00:01.000000123Z";
    const read = `docker service logs --raw --timestamps --tail 202 ${service}`;
    const logs = await previewLogs(deps, plan, "42", {
      services: {
        remote: () => ({
          host: HOST,
          async run(cmd: string) {
            commands.push(cmd);
            const stdout =
              cmd === read
                ? `${time} ${long.slice(0, 16_384)}${time} ${long.slice(16_384)}\n`
                : `== ${service} ==\n${service}.1 | split\nopscrew-swarm-preview: listed 42\n`;
            return { exitCode: 0, stdout, stderr: "" };
          },
        }),
      },
    });
    expect(logs).toEqual([
      `== ${service} ==`,
      expect.stringMatching(/ \[REDACTED:github-token\] end$/),
    ]);

    await destroyPreview(deps, plan, "42", {
      services: {
        remote: makeRemote("opscrew-swarm-preview: removed 42\n"),
      },
    });

    expect(commands).toEqual([
      `${SWARM_PREVIEW_HELPER_PATH} shop-preview list`,
      `${SWARM_PREVIEW_HELPER_PATH} shop-preview logs 42`,
      read,
      `${SWARM_PREVIEW_HELPER_PATH} shop-preview down 42`,
    ]);

    // Docker's own failure isn't the recipe's: setting it up again would change nothing.
    const answer = { exitCode: 4, stdout: "opscrew-swarm-preview: failed docker\n", stderr: "" };
    const unanswered = destroyPreview(deps, plan, "42", {
      services: { remote: () => ({ host: HOST, run: async () => answer }) },
    });
    await expect(unanswered).rejects.toMatchObject({
      message: expect.stringContaining("Docker on the Swarm didn't answer"),
      hint: expect.stringMatching(/^(?!.*opscrew provision).*docker node ls/),
    });
  });

  it("leaves out what follows a game's password parameter in a Swarm preview's lines", async () => {
    const { deps, plan: base } = await previewProject();
    const plan = { ...ownSwarmPreviewPlan(base), gameServer: { runtime: "docker" as const } };
    await recordOwnServer(deps.paths, {
      host: HOST,
      port: 22,
      user: "root",
      keyPath: deps.paths.files.deployKey,
      agent: false,
    });
    await writeFile(deps.paths.files.knownHosts, `${HOST_KEY_LINE}\n`);
    const service = "opscrew-shop-preview-pr-42_app";
    const logs = await previewLogs(deps, plan, "42", {
      services: {
        remote: () => ({
          host: HOST,
          async run(cmd: string) {
            const stdout = cmd.startsWith("docker service logs")
              ? "2026-10-11T11:00:01.000000123Z ./game -adminpassword sesame1\n"
              : `== ${service} ==\n${service}.1 | x\nopscrew-swarm-preview: listed 42\n`;
            return { exitCode: 0, stdout, stderr: "" };
          },
        }),
      },
    });
    expect(logs).toEqual([`== ${service} ==`, "./game -adminpassword [REDACTED]"]);
  });
});
