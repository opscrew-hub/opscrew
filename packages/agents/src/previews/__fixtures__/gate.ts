import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { portainerClient } from "@opscrew/connector-portainer";
import type { ApprovalRequest, ResourceChange } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { expect } from "vitest";
import { runDestroy } from "../../destroy/run";
import type { DestroyOptions } from "../../destroy/types";
import { type SwarmPortainerOptions, swarmPortainer } from "../../portainer/__fixtures__/swarm";
import { REGISTRY_TOKEN_VAR } from "../../provision/portainer";
import { runProvision } from "../../provision/run";
import type { ProvisionOptions, ProvisionServices } from "../../provision/types";
import { recordPortainerConnection } from "../../shared";
import { deleteTunnelIn, fakeTunnelApi } from "../../shared/__fixtures__/tunnel";
import {
  createProject,
  createTestPhaseDeps,
  FakeDestroyGitHub,
  FakeEngine,
  fakeCertificate,
  fakeCloudflare,
  fakeSharedCloudflare,
  gatePreviewTestPlan,
  PORTAINER_URL,
  portainerPlanJson,
  projectRunner,
  ScriptedApprovalHandler,
  testPlan,
  writeArchitecture,
  writeFakeState,
} from "../../testing";
import { previewGateTokenFile } from "../gate-tokens";

export const PORTAINER_TOKEN = fakeSecret("generic-password", "gate portainer token");
/** In a tunnel token's form, which cloudflared checks before it starts; no such tunnel exists. */
export const TUNNEL_TOKEN = Buffer.from(
  JSON.stringify({
    a: "0".repeat(32),
    t: "00000000-0000-4000-8000-000000000000",
    s: Buffer.from(fakeSecret("generic-password", "gate tunnel token")).toString("base64"),
  }),
).toString("base64");
export const PACKAGE_TOKEN = fakeSecret("github-token", "gate package token");
/** Prod's own value, which must never reach a preview. */
export const PROD_STRIPE = fakeSecret("stripe-live-key", "gate prod");
export const STRIPE = fakeSecret("stripe-live-key", "gate preview");
export const CERT = fakeCertificate();
export const GATE = "opscrew-shop-preview-preview-gate";
/** The gate's token in GitHub, in the environment `preview` and named after it. */
export const GATE_SECRET = "OPSCREW_PREVIEW_PREVIEW_GATE_TOKEN";
export const RECIPE = "opscrew/environments/preview/previews";
export const WORKFLOW = ".github/workflows/opscrew-preview.yml";
export const AGAIN = "opscrew provision --env preview";

const change = (type: string, name: string): ResourceChange => ({
  address: `module.tunnel.${type}.${name}`,
  type,
  name,
  provider: "registry.opentofu.org/cloudflare/cloudflare",
  action: "create",
});
const TUNNEL: ResourceChange[] = [
  change("cloudflare_zero_trust_tunnel_cloudflared", "this"),
  change("cloudflare_dns_record", "route"),
];

/** The error `promise` rejects with: OpsCrew's own. */
export async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

export interface GateWorldOptions {
  plan?: DeployPlan;
  portainer?: Partial<SwarmPortainerOptions>;
  answer?: (request: ApprovalRequest) => boolean;
  env?: Record<string, string | undefined>;
  /** Whether the user said that the app's image is public (default true). */
  publicImage?: boolean;
  /** What GitHub says that a token may do. */
  scopes?: string;
  /** A real Portainer in the fake one's place: `plan` names its environment. */
  real?: { url: string; certFingerprint: string; environmentId: number; token: string };
}

/**
 * An app whose prod isn't provisioned, with previews on a Docker Swarm in the user's Portainer:
 * their plan, `.env.preview`, which git ignores, and the recorded connection.
 */
export async function gateWorld(options: GateWorldOptions = {}) {
  const { real } = options;
  const plan = options.plan ?? gatePreviewTestPlan({ deployed: false });
  const project = await createProject(testPlan());
  const { root, git } = project;
  await writeArchitecture(join(root, "opscrew", "architecture.json"), "shop");
  await writeFile(join(root, "production.env"), `STRIPE_SECRET_KEY=${PROD_STRIPE}\n`);
  await appendFile(join(root, ".gitignore"), ".env.*\n");
  await git(root, "commit", "-q", "-m", "Ignore the environments' values", "--", ".gitignore");
  await git(root, "push", "-q", "origin", "HEAD:main");
  await writeFile(join(root, ".env.preview"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
  const fake = swarmPortainer({ token: PORTAINER_TOKEN, ...options.portainer });
  /** What happened, in order: the fake GitHub's deletions, and what a test adds. */
  const events: string[] = [];
  const github = new FakeDestroyGitHub(events);
  const zone = new FakeZone();
  const engine = new FakeEngine({
    changes: TUNNEL,
    planJson: portainerPlanJson(plan),
    outputs: { tunnel_id: "tunnel-previews", tunnel_token: TUNNEL_TOKEN },
  });
  const asked: string[] = [];
  const services: ProvisionServices = {
    engine: async () => engine,
    github,
    cloudflare: { ...fakeCloudflare(), listAccounts: async () => [{ id: "acc-1", name: "acc" }] },
    sleep: async () => undefined,
    portainer:
      real === undefined
        ? {
            client: (endpoint, token, clientDeps) =>
              portainerClient(endpoint, token, { ...clientDeps, request: fake.request }),
            inspectCertificate: async () => CERT,
            wait: { now: () => 0, sleep: async () => undefined },
          }
        : {},
    sharedCloudflare: fakeSharedCloudflare(zone),
  };
  const deps = async (environment = "preview", answer = options.answer) => {
    const handler = new ScriptedApprovalHandler(answer ?? (() => true));
    const phaseDeps = await createTestPhaseDeps({
      root,
      environment,
      env: {
        ...process.env,
        OPSCREW_HOME: join(root, ".home-opscrew"),
        OPSCREW_APP_ENV_FILE: "production.env",
        PORTAINER_API_KEY: real?.token ?? PORTAINER_TOKEN,
        [REGISTRY_TOKEN_VAR]: undefined,
        ...options.env,
      },
      runner: projectRunner(),
      approvalHandler: handler,
    });
    const { fetch } = phaseDeps;
    phaseDeps.fetch = async (url, init) => {
      if (String(url) !== "https://api.github.com/user") return fetch(url, init);
      asked.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response("{}", { headers: { "x-oauth-scopes": options.scopes ?? "" } });
    };
    return { deps: phaseDeps, handler };
  };
  const first = await deps();
  await writeArtifact("plan", first.deps.paths.files.plan, plan);
  await recordPortainerConnection(first.deps.paths, {
    url: real?.url ?? PORTAINER_URL,
    certFingerprint: real?.certFingerprint ?? CERT.fingerprint,
    environmentId: real?.environmentId ?? 3,
    environmentName: "local",
    arch: "amd64",
    publicImage: options.publicImage ?? true,
  });
  const run = async (extra: ProvisionOptions = {}, answer = options.answer) => {
    const { deps: phaseDeps, handler } = await deps("preview", answer);
    const result = await runProvision(phaseDeps, { services, ...extra });
    return { result, deps: phaseDeps, requests: handler.requests };
  };
  return { ...project, plan, fake, github, zone, engine, services, deps, run, asked, first, events };
}

export type GateWorld = Awaited<ReturnType<typeof gateWorld>>;

/** The user merges the pull request from `branch` and goes back to the updated main. */
export async function mergeSetup(
  { git, root }: Pick<GateWorld, "git" | "root">,
  branch = "opscrew/deploy-setup",
): Promise<void> {
  await git(root, "checkout", "-q", "main");
  await git(root, "merge", "-q", "--ff-only", branch);
  await git(root, "push", "-q", "origin", "main");
}

/**
 * `opscrew destroy` of `w`'s previews, once they are set up: Cloudflare deletes the tunnel only
 * after `connectorRunning` says that the gate's connector is gone.
 */
export async function readyToDestroy(
  w: Pick<GateWorld, "deps" | "engine" | "events" | "first" | "github" | "services">,
  connectorRunning: () => boolean,
) {
  await writeFakeState(w.first.deps.paths);
  w.engine.scenario.changes = [];
  deleteTunnelIn(w.engine, w.events, (options) => options?.destroy === true);
  const api = fakeTunnelApi({ events: w.events, connectorRunning, closeAfter: 1 });
  return async (destroyOptions: DestroyOptions = {}, answer?: () => boolean) => {
    const { deps, handler } = await w.deps("preview", answer);
    deps.fetch = api.fetch;
    deps.env.CLOUDFLARE_API_TOKEN = fakeSecret("cloudflare-token", "gate destroy");
    const { engine, sharedCloudflare, portainer } = w.services;
    const promise = runDestroy(deps, {
      services: {
        engine,
        github: w.github,
        cloudflare: { verifyToken: async () => ({ ok: true, message: "ok" }) },
        ...(sharedCloudflare === undefined ? {} : { sharedCloudflare }),
        sleep: async () => undefined,
        portainer: {
          ...(portainer?.client === undefined ? {} : { client: portainer.client }),
          ...(portainer?.wait === undefined ? {} : { wait: portainer.wait }),
        },
      },
      confirm: async () => true,
      ...destroyOptions,
    });
    return { promise, deps, requests: handler.requests };
  };
}

/** The gate's stack in the fake Portainer. */
export const gateStack = (w: Pick<GateWorld, "fake">) => w.fake.stacks.find(({ Name }) => Name === GATE);
/** The gate's token, as this computer keeps it. */
export const gateToken = async (w: Pick<GateWorld, "first">) =>
  (await readFile(previewGateTokenFile(w.first.deps.paths).file, "utf8")).trim();
