import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AppRecord } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, FetchLike, ResourceChange } from "@opscrew/contracts";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { edgeMemoryMb, edgeProxy, KAMAL_PROXY_MEMORY_MB } from "@opscrew/iac-templates";
import { CLOUD_TARGET_PROVIDER_IDS, type DeployPlan } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { afterEach, describe, expect, it } from "vitest";
import { appMemoryMb } from "../shared/memory";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { botPlan } from "../shares/__fixtures__/first-apps";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  type FakeEngineScenario,
  FakeGitHub,
  firstAppLook,
  HOST_KEY,
  planJsonFor,
  projectRunner,
  provisioned,
  readyRemote,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  secondAppRecord,
  testKeyPair,
  testPlan,
} from "../testing";
import { runProvision } from "./run";
import type { ProvisionOptions } from "./types";

/** The cloud providers without a cloud firewall, whose firewall is the server's own (registry). */
const SERVER_FIREWALL_PROVIDERS = CLOUD_TARGET_PROVIDER_IDS.filter(
  (id) => cloudProvider(id).texts.secops.firewallCheck === "server",
);

const HCLOUD = fakeSecret("hcloud-token");
const APPLIED = { lastApplyAt: "2026-10-11T12:30:00.000Z", lastPlanHash: "a".repeat(64) };
/** {@link APPLIED}, once the app's first deploy ran. */
const DEPLOYED = { ...APPLIED, firstDeployAt: "2026-10-11T13:00:00.000Z" };
const OPEN = ["0.0.0.0/0", "::/0"];
/** Two of Cloudflare's ranges, as the last run rendered them for a proxied app. */
const CLOUDFLARE = ["173.245.48.0/20", "2400:cb00::/32"];
const SERVER = "module.server.hcloud_server.this";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A fake Hetzner API with cx23 (4 GB, 40 GB) and cx33 (8 GB, 80 GB) in nbg1. */
const hetznerApi: FetchLike = async (input, init) => {
  const url = new URL(String(input));
  // Cloudflare's published ranges, which `target.sharedWeb` holds the web ports to (108).
  if (url.pathname === "/client/v4/ips") {
    const [ipv4, ipv6] = CLOUDFLARE;
    return json({
      success: true,
      errors: [],
      result: { ipv4_cidrs: [ipv4], ipv6_cidrs: [ipv6] },
    });
  }
  if (new Headers(init?.headers).get("authorization") !== `Bearer ${HCLOUD}`) {
    return json({ error: { message: "bad token" } }, 401);
  }
  if (url.pathname === "/v1/locations") {
    return json({ locations: [{ id: 1, name: "nbg1", country: "DE", city: "Nuremberg" }] });
  }
  if (url.pathname === "/v1/server_types") {
    const price = (net: string) => ({ net, gross: net });
    const type = (id: number, name: string, cores: number, memory: number, disk: number) => ({
      id,
      name,
      cores,
      memory,
      disk,
      cpu_type: "shared",
      architecture: "x86",
      deprecated: false,
      prices: [{ location: "nbg1", price_hourly: price("0.01"), price_monthly: price("5.4900") }],
      locations: [{ id: 1, name: "nbg1", available: true }],
    });
    return json({
      server_types: [type(1, "cx23", 2, 4, 40), type(2, "cx33", 4, 8, 80)],
      meta: { pagination: { page: 1, per_page: 50, next_page: null } },
    });
  }
  if (url.pathname === "/v1/pricing") return json({ pricing: { currency: "EUR" } });
  return json({ error: { message: "not found" } }, 404);
};

/** A deployed first app on Hetzner (nbg1, `serverType`), with `changes` to its plan. */
function deployedPlan(serverType: string, changes: Partial<DeployPlan> = {}): DeployPlan {
  const plan = testPlan();
  return {
    ...plan,
    target: { ...plan.target, serverType },
    deployment: APPLIED,
    ...changes,
  } as DeployPlan;
}

/** The same, served behind Cloudflare's proxy at `shop.example.com`. */
function proxiedPlan(httpAllowedFrom?: "any" | "edge"): DeployPlan {
  const plan = testPlan({
    domain: "shop.example.com",
    ...(httpAllowedFrom !== undefined ? { httpAllowedFrom } : {}),
  });
  return { ...plan, deployment: APPLIED } as DeployPlan;
}

/** What the last run rendered into `terraform.tfvars.json` (nbg1, cx23, web ports open to all). */
function rendered(o: { location?: string; serverType?: string; web?: string[] } = {}) {
  return {
    location: o.location ?? "nbg1",
    server_type: o.serverType ?? "cx23",
    http_allowed_cidrs: o.web ?? OPEN,
  };
}

/** The app's server changes the engine plans: `action` on the server. */
function serverChange(action: ResourceChange["action"]): ResourceChange {
  return {
    address: SERVER,
    type: "hcloud_server",
    name: "this",
    provider: "registry.opentofu.org/hetznercloud/hcloud",
    action,
  };
}

/** The engine's plan of a resize from `from` to `to` in place. */
function resizeScenario(from: string, to: string): FakeEngineScenario {
  return {
    changes: [serverChange("update")],
    planJson: {
      ...(planJsonFor() as Record<string, unknown>),
      variables: { server_type: { value: to }, location: { value: "nbg1" } },
      resource_changes: [
        {
          address: SERVER,
          type: "hcloud_server",
          change: {
            actions: ["update"],
            before: { name: "shop", server_type: from, location: "nbg1" },
            after: { name: "shop", server_type: to, location: "nbg1" },
            after_unknown: { firewall_ids: true, ssh_keys: [true] },
          },
        },
      ],
    },
  };
}

/**
 * The first app `plan`'s project, whose last run rendered `tfvars` (none: `undefined`) and
 * `mainTf`, with a server that holds `records` (a list a test may add to between runs) or fails
 * to be inspected with `fails`; `provision(options)` runs provision there (`--plan-only` unless
 * the options say otherwise).
 */
async function firstAppProject(
  plan: DeployPlan,
  tfvars: Record<string, unknown> | undefined,
  look: {
    records?: AppRecord[];
    fails?: Error;
    unreadable?: string[];
    mainTf?: string;
    /** Whom the last apply opened the web ports to (default as the files; `null`: no record). */
    web?: "any" | "cloudflare" | null;
    /** OpsCrew's private networks on the server, by interface (default: it couldn't read them). */
    interfaces?: string[];
    /** Whether the approval asked for is given (default: every one is). */
    approves?: (request: ApprovalRequest) => boolean;
  } = {},
  scenario: FakeEngineScenario = {},
) {
  const { web = tfvars?.http_allowed_cidrs === CLOUDFLARE ? "cloudflare" : "any" } = look;
  const project = await createProject(web === null ? plan : provisioned(plan, web));
  roots.push(project.root, project.bare);
  const tfvarsFile = join(project.root, plan.infra.dir, "terraform.tfvars.json");
  const tfvarsText = tfvars === undefined ? undefined : `${JSON.stringify(tfvars)}\n`;
  await mkdir(join(project.root, plan.infra.dir), { recursive: true });
  if (tfvarsText !== undefined) await writeFile(tfvarsFile, tfvarsText);
  if (look.mainTf !== undefined) {
    await writeFile(join(project.root, plan.infra.dir, "main.tf"), look.mainTf);
  }
  // An app that was deployed has its server: a run changes it, and makes none.
  const there = plan.deployment.firstDeployAt !== undefined && scenario.changes === undefined;
  const engine = new FakeEngine(
    there ? { ...scenario, changes: [serverChange("update")] } : scenario,
  );
  const handler = new ScriptedApprovalHandler(look.approves ?? (() => true));
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: HCLOUD,
    },
    runner: projectRunner(),
    approvalHandler: handler,
    fetch: hetznerApi,
  });
  deps.redactor.addLiteral(HCLOUD, "HCLOUD_TOKEN");
  const records = look.records ?? [];
  const server = await firstAppLook(deps.paths, records, {
    ...(look.fails !== undefined ? { fails: look.fails } : {}),
    ...(look.unreadable !== undefined ? { unreadable: look.unreadable } : {}),
    ...(look.interfaces !== undefined ? { interfaces: look.interfaces } : {}),
  });
  let engineAsked = false;
  const provision = async (options: Omit<ProvisionOptions, "services"> = {}) => {
    const outcome = await runProvision(deps, {
      planOnly: true,
      ...options,
      services: {
        engine: async () => {
          engineAsked = true;
          return engine;
        },
        provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
        github: new FakeGitHub(),
        remote: readyRemote,
        tcpConnect: async () => true,
        sleep: async () => undefined,
        otherApps: server,
      },
    }).then(
      (result) => ({ result, error: undefined }),
      (error: unknown) => ({ result: undefined, error }),
    );
    const printed = () =>
      [
        deps.reporter.text(),
        JSON.stringify(deps.audit.entries),
        outcome.error instanceof OpsCrewError
          ? `${outcome.error.message}\n${outcome.error.hint}`
          : "",
      ].join("\n");
    return { ...outcome, printed };
  };
  return {
    deps,
    engine,
    handler,
    server,
    records,
    provision,
    engineAsked: () => engineAsked,
    tfvarsFile,
    tfvarsText,
  };
}

type Project = Awaited<ReturnType<typeof firstAppProject>>;
type Outcome = Awaited<ReturnType<Project["provision"]>>;

/** One `--plan-only` provision of a fresh project ({@link firstAppProject}). */
async function provisionWith(
  plan: DeployPlan,
  tfvars: Record<string, unknown> | undefined,
  look: Parameters<typeof firstAppProject>[2] = {},
  options: Omit<ProvisionOptions, "services"> = {},
) {
  const project = await firstAppProject(plan, tfvars, look);
  return { ...project, ...(await project.provision(options)) };
}

/** The refusal of the first run of `t`, checked to have changed nothing and leaked nothing. */
async function refusedBeforeAnyChange(t: Project & Outcome) {
  const error = refusedOnly(t);
  expect(t.engineAsked()).toBe(false);
  expect(t.engine.calls).toEqual([]);
  if (t.tfvarsText !== undefined) {
    await expect(readFile(t.tfvarsFile, "utf8")).resolves.toBe(t.tfvarsText);
  }
  return error;
}

/**
 * The refusal `t` ended with: before any approval (after the `asked` an earlier run made),
 * ending "Nothing was changed.", no leak.
 */
function refusedOnly(t: Pick<Project, "handler"> & Outcome, asked = 0) {
  expect(t.error).toBeInstanceOf(OpsCrewError);
  const error = t.error as OpsCrewError;
  expect(error.code).toBe("PHASE_PRECONDITION");
  expect(error.message.endsWith("Nothing was changed.")).toBe(true);
  expect(t.handler.requests.slice(asked)).toEqual([]);
  expect(t.printed()).not.toContain(HCLOUD);
  expect(t.printed()).not.toContain(SERVER_IPV4);
  return error;
}

/** `t` went past the look at the server: its plan was made and saved. */
function wentOn(t: Project & Outcome) {
  expect(t.error).toBeUndefined();
  expect(t.result?.planHash).toMatch(/^[0-9a-f]{64}$/);
  expect(t.server.inspections).toHaveLength(1);
  expect(t.printed()).not.toContain(HCLOUD);
  expect(t.printed()).not.toContain(SERVER_IPV4);
}

/** The app's server alone on a private network. */
const NETWORK: NonNullable<DeployPlan["network"]> = {
  range: "10.200.4.0/24",
  members: [
    { name: "app", address: "10.200.4.1", port: 51820, publicKey: testKeyPair("app").publicKey },
  ],
  devices: [],
  grants: [],
  publicSsh: true,
};

/** The root's main.tf as a run with the app's server on the network rendered it. */
const NETWORKED_MAIN =
  'module "server" {\n  source         = "./modules/server"\n  wireguard_port = 51820\n}\n';

const unreachable = () => new Error(`ssh: connect to host ${SERVER_IPV4} port 22: timed out`);
/** What a refusal by the files says of a size or location that never ran (#583). */
const ONLY_PLANNED = "put that file back as the last apply left it";
const RESTART =
  '"inventory" (from github.com/example/inventory) runs on the server too and restarts with it.';

describe.skipIf(!findExecutable("git"))(
  "the first app's provision beside apps from other repositories",
  () => {
    describe("a replace (another location)", () => {
      const plan = () => deployedPlan("cx23");
      const before = rendered({ location: "fsn1" });

      it("refuses while another app runs on the server, before any change", async () => {
        const t = await provisionWith(plan(), before, { records: [secondAppRecord()] });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toContain(
          'The server also runs "inventory" (from github.com/example/inventory), and replacing the server would break it.',
        );
        // The files say where it runs now, which a declined plan writes too (#583).
        expect(error.hint).toContain(ONLY_PLANNED);
        expect(t.server.inspections).toHaveLength(1);
      });

      it("goes on without one", async () => {
        wentOn(await provisionWith(plan(), before));
      });

      it("stops when the server can't be reached, unless --skip-other-apps-check", async () => {
        const error = await refusedBeforeAnyChange(
          await provisionWith(plan(), before, { fails: unreachable() }),
        );
        expect(error.message).toContain("OpsCrew couldn't look at the server for other apps");
        expect(error.hint).toContain("--skip-other-apps-check");

        const skipped = await provisionWith(
          plan(),
          before,
          { fails: unreachable() },
          { skipOtherAppsCheck: true },
        );
        wentOn(skipped);
        expect(skipped.deps.reporter.text()).toContain("going on as you asked");
      });

      it("refuses the --approve run of a plan made while the server was empty, by its plan", async () => {
        const t = await firstAppProject(plan(), before, {}, { changes: [serverChange("replace")] });
        const planned = await t.provision();
        expect(planned.error).toBeUndefined();
        // The --plan-only run rewrote the files: only the saved plan says it replaces the server.
        expect(JSON.parse(await readFile(t.tfvarsFile, "utf8"))).toMatchObject({
          location: "nbg1",
        });
        t.records.push(secondAppRecord());
        const asked = t.handler.requests.length;
        const approve = await t.provision({
          planOnly: false,
          approveHashes: [planned.result?.planHash as string],
        });
        const error = refusedOnly({ ...approve, handler: t.handler }, asked);
        expect(error.message).toContain("and replacing the server would break it");
        expect(error.hint).not.toContain(ONLY_PLANNED);
        expect(t.engine.applied).toEqual([]);
      });
    });

    describe("a change of which addresses reach the web ports", () => {
      it("refuses a switch from Cloudflare's proxy to DNS only while another app runs there", async () => {
        const t = await provisionWith(deployedPlan("cx23"), rendered({ web: CLOUDFLARE }), {
          records: [secondAppRecord()],
        });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toContain(
          "changing which addresses reach the web ports would break it",
        );
      });

      it("refuses an app that comes behind Cloudflare's proxy from a DNS of its own", async () => {
        // The other app is served with DNS only, as this one was until now.
        const t = await provisionWith(proxiedPlan(), rendered({ web: OPEN }), {
          records: [{ ...secondAppRecord(), access: "public" }],
        });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toContain(
          "changing which addresses reach the web ports would break it",
        );
      });

      it("refuses opening the web ports to all while the proxy stays", async () => {
        const t = await provisionWith(proxiedPlan("any"), rendered({ web: CLOUDFLARE }), {
          records: [secondAppRecord()],
        });
        await refusedBeforeAnyChange(t);
      });

      it("refuses by what the last apply left, not by files that no apply followed", async () => {
        const t = await provisionWith(proxiedPlan("any"), rendered({ web: OPEN }), {
          records: [secondAppRecord()],
          web: "cloudflare",
        });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toContain(
          "changing which addresses reach the web ports would break it",
        );
      });

      it("goes on when nothing says what the last apply left, and warns when the plan doesn't fit a site there", async () => {
        const warning = `OpsCrew doesn't know whom the firewall lets reach ports 80 and 443 now. This plan lets everyone reach them, which doesn't fit how "inventory" on this server is served. If the infrastructure plan changes the firewall's rules for these ports, don't approve it while it runs there.`;
        const files = rendered({ web: OPEN });
        const misfit = { records: [secondAppRecord()], web: null };
        const t = await provisionWith(proxiedPlan("any"), files, misfit);
        // Past the look at the server: what stops it next is this test's missing token.
        expect(t.error).toMatchObject({ code: "CREDENTIALS_MISSING" });
        expect(t.deps.reporter.text()).toContain(warning);
        const direct: AppRecord = { ...secondAppRecord(), access: "public" };
        const fits = await provisionWith(deployedPlan("cx23"), files, {
          records: [direct],
          web: null,
        });
        wentOn(fits);
        expect(fits.deps.reporter.text()).not.toContain("doesn't know whom the firewall");
        // Files that differ from the plan are a change, whether or not an apply followed them.
        await refusedBeforeAnyChange(
          await provisionWith(proxiedPlan("any"), rendered({ web: CLOUDFLARE }), misfit),
        );
      });

      it("looks only for the other apps' ports while the web ports' sources stay the same", async () => {
        const t = await provisionWith(proxiedPlan(), rendered({ web: CLOUDFLARE }), {
          records: [secondAppRecord()],
        });
        // The look for the other apps' public ports, which every deployed server behind a cloud
        // firewall gets (094, FR-9427).
        expect(t.server.inspections).toHaveLength(1);
      });

      it("goes on without one, and stops when the server can't be reached unless --skip-other-apps-check", async () => {
        const before = rendered({ web: CLOUDFLARE });
        wentOn(await provisionWith(deployedPlan("cx23"), before));
        await refusedBeforeAnyChange(
          await provisionWith(deployedPlan("cx23"), before, { fails: unreachable() }),
        );
        wentOn(
          await provisionWith(
            deployedPlan("cx23"),
            before,
            { fails: unreachable() },
            { skipOtherAppsCheck: true },
          ),
        );
      });
    });

    describe("the websites beside a first app without one (108, FR-10806)", () => {
      /** A deployed bot, with `target.sharedWeb` when `limited`. */
      const bot = (limited: boolean, deployment: Record<string, unknown> = APPLIED): DeployPlan => {
        const plan = botPlan();
        const target = {
          ...plan.target,
          serverType: "cx23",
          ...(limited ? { sharedWeb: "cloudflare" } : {}),
        };
        return { ...plan, target, deployment } as DeployPlan;
      };
      const proxied = secondAppRecord();
      const direct: AppRecord = { ...proxied, access: "public" };
      const warned = (t: Pick<Project, "deps">) =>
        t.deps.reporter.lines.filter((line) => line.level === "warn").map((line) => line.message);

      it("refuses a plan without target.sharedWeb while a site there is behind Cloudflare, naming it and design", async () => {
        // Also once the last run limited the ports: this one would open them past the proxy.
        for (const web of [OPEN, CLOUDFLARE]) {
          const t = await provisionWith(bot(false), rendered({ web }), { records: [proxied] });
          const error = await refusedBeforeAnyChange(t);
          expect(error.message).toBe(
            `"inventory" on this app's server is served behind Cloudflare's proxy, and opscrew/plan.yaml has no target.sharedWeb, so the server's firewall would let everyone reach it past it. Nothing was changed.`,
          );
          expect(error.hint).toMatch(
            /^Run `opscrew design`, which adds target\.sharedWeb: cloudflare, then `opscrew provision/,
          );
        }
      });

      it("refuses target.sharedWeb while a site there is served with DNS only", async () => {
        const t = await provisionWith(bot(true), rendered(), { records: [direct] });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toContain(
          `"inventory" on this app's server isn't served behind Cloudflare's proxy, and target.sharedWeb in opscrew/plan.yaml lets only Cloudflare's addresses reach ports 80 and 443`,
        );
        expect(error.hint).toContain("which removes target.sharedWeb");
      });

      it("limits the web ports once the plan agrees, and opens them again when the last site left", async () => {
        const joined = await provisionWith(bot(true), rendered(), { records: [proxied] });
        wentOn(joined);
        expect(JSON.parse(await readFile(joined.tfvarsFile, "utf8")).http_allowed_cidrs).toEqual(
          CLOUDFLARE,
        );
        // A site that left breaks nothing, whether or not the plan was designed again (FR-10807).
        for (const plan of [bot(true), bot(false)]) {
          wentOn(await provisionWith(plan, rendered({ web: CLOUDFLARE })));
        }
        wentOn(await provisionWith(bot(false), rendered(), { records: [direct] }));
      });

      it("goes on, warns or refuses as for the ports when it can't look (FR-9427)", async () => {
        const refused = await refusedBeforeAnyChange(
          await provisionWith(bot(true, DEPLOYED), rendered({ web: CLOUDFLARE }), {
            fails: unreachable(),
          }),
        );
        expect(refused.message).toContain("or whether target.sharedWeb there fits");
        expect(refused.hint).toContain("and sets target.sharedWeb");
        const skipped = await provisionWith(
          bot(true, DEPLOYED),
          rendered({ web: CLOUDFLARE }),
          { fails: unreachable() },
          { skipOtherAppsCheck: true },
        );
        expect(skipped.error).toBeUndefined();
        expect(warned(skipped).join("\n")).toContain("going on as you asked");

        const plain = await provisionWith(bot(false, DEPLOYED), rendered(), {
          fails: unreachable(),
        });
        expect(plain.error).toBeUndefined();
        expect(warned(plain).join("\n")).toContain("sets target.sharedWeb for its website");

        const unread = await refusedBeforeAnyChange(
          await provisionWith(bot(true), rendered({ web: CLOUDFLARE }), {
            unreadable: ["ledger"],
          }),
        );
        expect(unread.message).toContain('"ledger"');
        expect(unread.message).toContain("or whether target.sharedWeb there fits");
        // The ports would open to everyone, and nobody can tell what runs there.
        await refusedBeforeAnyChange(
          await provisionWith(bot(false), rendered({ web: CLOUDFLARE }), {
            fails: unreachable(),
          }),
        );
      });

      it("lets the first app's own later website join them behind the proxy (FR-10809)", async () => {
        const helper: AppRecord = { ...direct, app: "helper", hostnames: [], web: false };
        for (const records of [[proxied], [helper]]) {
          const t = await provisionWith(proxiedPlan(), rendered(), { records });
          // Past the look at the server: what stops it next is this test's missing token.
          expect(t.server.inspections).toHaveLength(1);
          expect(t.error).toMatchObject({
            code: "CREDENTIALS_MISSING",
            message: expect.stringContaining("CLOUDFLARE_API_TOKEN"),
          });
        }
      });

      it("plans no switch of the reverse proxy that another app's site runs", async () => {
        const t = await provisionWith(bot(false), rendered(), { records: [direct] });
        wentOn(t);
        expect(t.printed()).not.toContain("switches the server's proxy");
      });
    });

    describe("a resize (another type)", () => {
      const plan = () => deployedPlan("cx33");
      const before = rendered();

      it("refuses when the new type doesn't hold the other apps' memory limits beside the app's", async () => {
        const t = await provisionWith(plan(), before, {
          records: [secondAppRecord({ memoryMb: 7000 })],
        });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toMatch(
          /^cx33 has 8192 MB of memory\. After 384 MB for the system and \d+ MB for OpsCrew's edge, it doesn't hold this app's \d+ MB of memory limits beside the 7032 MB of the other app on the server \("inventory" 7000 MB and 32 MB for its proxy\)\. Nothing was changed\.$/,
        );
        expect(error.hint).toContain("opscrew design");
      });

      it("counts Caddy at its 128 MB default for a small site's 64 MB, as the apps share it", async () => {
        const small = deployedPlan("cx33");
        const t = await provisionWith(
          { ...small, target: { ...small.target, caddyMemoryMb: 64 } } as DeployPlan,
          before,
          { records: [secondAppRecord({ memoryMb: 7000 })] },
        );
        const error = await refusedBeforeAnyChange(t);
        // Caddy 128, kamal-proxy 32 and the connector 32.
        expect(error.message).toContain("and 192 MB for OpsCrew's edge");
      });

      it("counts no edge and no proxies when no app on the server serves the web (FR-9431)", async () => {
        // A game beside another game: neither Caddy nor a proxy runs there.
        const base = deployedPlan("cx33");
        const { name, memoryMb } = base.app;
        const game = {
          ...base,
          app: { name, memoryMb, healthCheck: { kind: "process" }, env: [] },
          deploy: { ...base.deploy, strategy: "recreate" },
        } as unknown as DeployPlan;
        const world: AppRecord = { ...secondAppRecord({ app: "world2" }), web: false };
        const appMb = appMemoryMb(game);
        const room = 8192 - 384 - appMb;
        const fits = await provisionWith(game, before, {
          records: [{ ...world, memoryMb: room }],
        });
        expect(String((fits.error as Error | undefined)?.message)).not.toContain("of memory");
        const refused = await provisionWith(game, before, {
          records: [{ ...world, memoryMb: room + 1 }],
        });
        expect((await refusedBeforeAnyChange(refused)).message).toBe(
          `cx33 has 8192 MB of memory. After 384 MB for the system, it doesn't hold this app's ${appMb} MB of memory limits beside the ${room + 1} MB of the other app on the server ("world2" ${room + 1} MB). Nothing was changed.`,
        );
        // Beside an app with web, the edge and that app's proxy count.
        const web = await provisionWith(game, before, {
          records: [{ ...world, memoryMb: room - 200 }, secondAppRecord({ memoryMb: 150 })],
        });
        const both = (await refusedBeforeAnyChange(web)).message;
        expect(both).toContain("for OpsCrew's edge");
        expect(both).toContain(
          `("world2" ${room - 200} MB and "inventory" 150 MB and 32 MB for its proxy)`,
        );
      });

      it("says that the other apps restart with the server when it fits", async () => {
        const t = await provisionWith(plan(), before, { records: [secondAppRecord()] });
        wentOn(t);
        expect(t.deps.reporter.text()).toContain(RESTART);
        expect(t.deps.reporter.text()).not.toContain("of its memory free");
      });

      it("warns, and goes on, when the new type fits with less than 15% of its memory free", async () => {
        // cx33's 8192 MB: after the system (384) and the edge, 200 MB stay free beside this app.
        const appMb = appMemoryMb(plan());
        const edgeMb = edgeMemoryMb(edgeProxy(plan()));
        const memoryMb = 8192 - 384 - edgeMb - appMb - KAMAL_PROXY_MEMORY_MB - 200;
        const t = await provisionWith(plan(), before, { records: [secondAppRecord({ memoryMb })] });
        wentOn(t);
        const warnings = t.deps.reporter.lines.filter((line) => line.level === "warn");
        expect(warnings.map((line) => line.message)).toEqual(
          expect.arrayContaining([
            RESTART,
            `Your server keeps only 3% of its memory free after the memory limits of this app (${appMb} MB) and of the other OpsCrew app on it (${memoryMb + KAMAL_PROXY_MEMORY_MB} MB: "inventory" ${memoryMb} MB and ${KAMAL_PROXY_MEMORY_MB} MB for its proxy), OpsCrew's edge and the system, so a container that grows can make the server run out of memory. Lower a memory limit in opscrew/plan.yaml, or add memory to the server.`,
          ]),
        );
      });

      it("refuses a type the provider's catalogue doesn't list, whose memory is unknown", async () => {
        const t = await provisionWith(deployedPlan("cx43"), before, {
          records: [secondAppRecord()],
        });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toContain("The provider's catalogue doesn't list cx43");
      });

      it("refuses while an app's record can't be read: its memory is unknown", async () => {
        const t = await provisionWith(plan(), before, { unreadable: ["ledger"] });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toContain(
          'The server also runs "ledger", whose record on the server OpsCrew can\'t read',
        );
        expect(error.message).toContain("and resizing the server to cx33 would break it");
      });

      it("goes on without one, and says nothing of other apps", async () => {
        const t = await provisionWith(plan(), before);
        wentOn(t);
        expect(t.deps.reporter.text()).not.toContain("restarts with it");
      });

      it("stops when the server can't be reached, unless --skip-other-apps-check", async () => {
        const error = await refusedBeforeAnyChange(
          await provisionWith(plan(), before, { fails: unreachable() }),
        );
        expect(error.message).toContain(
          "resizing the server to cx33 restarts any that run there and may leave them too little memory",
        );
        const skipped = await provisionWith(
          plan(),
          before,
          { fails: unreachable() },
          { skipOtherAppsCheck: true },
        );
        wentOn(skipped);
        expect(skipped.deps.reporter.text()).toContain("going on as you asked");
      });

      it("checks the --approve run of a plan made while the server was empty, by its plan", async () => {
        const t = await firstAppProject(plan(), before, {}, resizeScenario("cx23", "cx33"));
        const planned = await t.provision();
        expect(planned.error).toBeUndefined();
        expect(planned.printed()).not.toContain("restarts with it");
        // Too big for cx33 beside the app: refused by the saved plan's new type.
        t.records.push(secondAppRecord({ memoryMb: 7000 }));
        const asked = t.handler.requests.length;
        const refused = await t.provision({
          planOnly: false,
          approveHashes: [planned.result?.planHash as string],
        });
        expect(refusedOnly({ ...refused, handler: t.handler }, asked).message).toContain(
          "cx33 has 8192 MB of memory",
        );
        // One that fits: the approve run's approval says it restarts with the server.
        t.records.splice(0, 1, secondAppRecord());
        await t.provision({
          planOnly: false,
          approveHashes: [planned.result?.planHash as string],
          push: false,
          secrets: false,
        });
        const approval = t.handler.requests.find((request) => request.kind === "iac-apply");
        expect(approval?.details).toContain(RESTART);
      });
    });

    describe("after a run that only planned the change, whose files hold it already (#583)", () => {
      it("refuses a replace while another app runs there, by the infrastructure plan, before its approval", async () => {
        const t = await firstAppProject(
          deployedPlan("cx23"),
          rendered({ location: "fsn1" }),
          {},
          { changes: [serverChange("replace")] },
        );
        expect((await t.provision()).error).toBeUndefined();
        expect(JSON.parse(await readFile(t.tfvarsFile, "utf8"))).toMatchObject({
          location: "nbg1",
        });
        t.records.push(secondAppRecord());
        for (const planOnly of [true, false]) {
          const run = await t.provision({ planOnly, push: false, secrets: false });
          expect(run.error).toMatchObject({ code: "PHASE_PRECONDITION" });
          const { message } = run.error as OpsCrewError;
          expect(message).toContain(
            'The server also runs "inventory" (from github.com/example/inventory), and replacing the server would break it.',
          );
          expect(message).toContain("OpsCrew applied nothing of this infrastructure plan.");
          expect(run.printed()).not.toContain(SERVER_IPV4);
        }
        expect(t.handler.requests.filter((r) => r.kind === "iac-apply")).toEqual([]);
        expect(t.engine.applied).toEqual([]);
      });

      it("says in the approval of a resize that the other apps restart, and refuses one that doesn't hold them", async () => {
        const t = await firstAppProject(
          deployedPlan("cx33"),
          rendered(),
          { records: [secondAppRecord()] },
          resizeScenario("cx23", "cx33"),
        );
        expect((await t.provision()).printed()).toContain(RESTART);
        const again = { planOnly: false, push: false, secrets: false };
        await t.provision(again);
        const approval = t.handler.requests.find((request) => request.kind === "iac-apply");
        expect(approval?.details?.split(RESTART)).toHaveLength(2);

        t.records.splice(0, 1, secondAppRecord({ memoryMb: 7000 }));
        const applied = t.engine.applied.length;
        const refused = await t.provision(again);
        expect(refused.error).toMatchObject({ code: "PHASE_PRECONDITION" });
        expect((refused.error as OpsCrewError).message).toContain("cx33 has 8192 MB of memory");
        expect(t.engine.applied).toHaveLength(applied);
      });

      it("says it again after the plan was declined", async () => {
        const answers = [false, true];
        const t = await firstAppProject(
          deployedPlan("cx33"),
          rendered(),
          {
            records: [secondAppRecord()],
            approves: ({ kind }) => kind !== "iac-apply" || answers.shift() === true,
          },
          resizeScenario("cx23", "cx33"),
        );
        const run = { planOnly: false, push: false, secrets: false };
        expect((await t.provision(run)).error).toMatchObject({ code: "APPROVAL_REFUSED" });
        expect(t.engine.applied).toEqual([]);
        await t.provision(run);
        const asked = t.handler.requests.filter((request) => request.kind === "iac-apply");
        expect(asked).toHaveLength(2);
        // Once each: by the files in the first run, by the infrastructure plan in the second.
        for (const { details } of asked) expect(details?.split(RESTART)).toHaveLength(2);
      });

      it("goes on once plan.yaml is again as the last provision left it", async () => {
        const plan = deployedPlan("cx23");
        const back = {
          ...plan,
          deployment: {
            ...plan.deployment,
            provisionedPlanSha256: provisionedPlanSha256(plan, "0.2.17"),
            provisionedBy: "0.2.17",
          },
        } as DeployPlan;
        const planned = rendered({ location: "fsn1", serverType: "cx33" });
        const look = { records: [secondAppRecord()] };
        wentOn(await provisionWith(back, planned, look));
        // Changed since, the files are all that says what runs.
        await refusedBeforeAnyChange(
          await provisionWith(
            { ...back, app: { ...back.app, memoryMb: back.app.memoryMb + 64 } } as DeployPlan,
            planned,
            look,
          ),
        );
      });
    });

    describe("a private network", () => {
      const plan = () => deployedPlan("cx23", { network: NETWORK });
      const before = rendered();

      it("refuses the run that makes it while another app runs on the server, before any change", async () => {
        const t = await provisionWith(plan(), before, { records: [secondAppRecord()] });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toContain("putting the server on a private network would break it");
      });

      it("makes it without one", async () => {
        const t = await provisionWith(plan(), before);
        expect(t.server.inspections).toHaveLength(1);
        expect(t.engineAsked()).toBe(true);
      });

      it("stops when the server can't be reached, unless --skip-other-apps-check", async () => {
        await refusedBeforeAnyChange(await provisionWith(plan(), before, { fails: unreachable() }));
        const skipped = await provisionWith(
          plan(),
          before,
          { fails: unreachable() },
          { skipOtherAppsCheck: true },
        );
        expect(skipped.engineAsked()).toBe(true);
        expect(skipped.deps.reporter.text()).toContain("going on as you asked");
      });

      it("refuses it by the server itself after a run that only planned it, whose files have it already (#583)", async () => {
        const planned = { mainTf: NETWORKED_MAIN, records: [secondAppRecord()] };
        const t = await provisionWith(plan(), before, { ...planned, interfaces: [] });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toContain("putting the server on a private network would break it");
        expect(t.server.inspections).toHaveLength(1);

        // On its private network already, or with no other app there, it goes on.
        for (const look of [
          { ...planned, interfaces: ["wg-opscrew0"] },
          { ...planned, records: [], interfaces: [] },
        ]) {
          const goesOn = await provisionWith(plan(), before, look);
          expect(goesOn.engineAsked()).toBe(true);
        }
      });

      it("looks only for the other apps' ports once the last run put the server on it, also over the network until the apply", async () => {
        const t = await firstAppProject(plan(), before, {
          records: [secondAppRecord()],
          mainTf: NETWORKED_MAIN,
        });
        // The server's host key, pinned at its public address as the run that made it left it:
        // over the network, the look checks the server by that key.
        await writeFile(t.deps.paths.files.knownHosts, `${SERVER_IPV4} ${HOST_KEY}\n`);
        const run = await t.provision({ privateSshUntilApply: true });
        expect(t.server.inspections).toHaveLength(1);
        // It goes on, to the private network's own steps (which this test doesn't set up).
        expect(String((run.error as Error | undefined)?.message)).not.toContain("other apps");
      });
    });

    it("looks only for the other apps' ports for a deployed app whose last run's files aren't here, with nothing to compare", async () => {
      // The committed terraform.tfvars.json is rarely missing; without it and without an approved
      // saved plan nothing says the run changes the server (a host plan alone, a --plan-only run).
      const t = await provisionWith(deployedPlan("cx23"), undefined, {
        records: [secondAppRecord()],
      });
      expect(t.server.inspections).toHaveLength(1);
      expect(String((t.error as Error | undefined)?.message)).not.toContain("other apps");
    });

    it("looks at the server only for the other apps' ports when the plan changes nothing that holds them", async () => {
      const t = await provisionWith(deployedPlan("cx23"), rendered());
      expect(t.error).toBeUndefined();
      expect(t.server.inspections).toHaveLength(1);
    });

    describe("the other apps' ports in target.sharedPorts (094 T9412, FR-9427)", () => {
      /** A native game beside the first app, its ports moved 10 up, as its provision writes it. */
      const world2 = (): AppRecord => ({
        ...secondAppRecord({ app: "world2" }),
        publicPorts: ["2466/udp", "2467/udp"],
        web: false,
      });
      /** The deployed first app's plan listing `ports` of world2 in target.sharedPorts. */
      const listing = (ports: number[]): DeployPlan => {
        const plan = deployedPlan("cx23");
        return {
          ...plan,
          target: {
            ...plan.target,
            sharedPorts: ports.map((port) => ({ app: "world2", port, protocol: "udp" as const })),
          },
        } as DeployPlan;
      };

      it("refuses before any change while an app's public port is missing, naming it and the command", async () => {
        const t = await provisionWith(listing([2466]), rendered(), { records: [world2()] });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toBe(
          `"world2" (2467/udp) runs on this app's server, and target.sharedPorts in opscrew/plan.yaml doesn't list its public port, so the server's firewall would keep it closed. Nothing was changed.`,
        );
        expect(error.hint).toContain(
          "Run `opscrew design`, which lists it, then `opscrew provision",
        );
        expect(t.server.inspections).toHaveLength(1);
      });

      it("goes on once the plan lists every port of the apps there", async () => {
        wentOn(await provisionWith(listing([2466, 2467]), rendered(), { records: [world2()] }));
      });

      it("stops a deployed app that lists another app's ports when the server can't be reached, unless --skip-other-apps-check", async () => {
        const deployed = { ...listing([2466]), deployment: DEPLOYED } as DeployPlan;
        const error = await refusedBeforeAnyChange(
          await provisionWith(deployed, rendered(), { fails: unreachable() }),
        );
        expect(error.message).toContain("OpsCrew couldn't look at the server for other apps");
        expect(error.message).toContain("target.sharedPorts");
        expect(error.hint).toContain("--skip-other-apps-check");
        const skipped = await provisionWith(
          deployed,
          rendered(),
          { fails: unreachable() },
          { skipOtherAppsCheck: true },
        );
        expect(skipped.error).toBeUndefined();
        const warnings = skipped.deps.reporter.lines.filter((line) => line.level === "warn");
        expect(warnings.map((line) => line.message)).toContainEqual(
          expect.stringMatching(
            /^OpsCrew couldn't look at the server for other apps \(.+\), so it can't tell whether target\.sharedPorts in opscrew\/plan\.yaml lists every other app's public ports, and is going on as you asked \(--skip-other-apps-check\)\.$/,
          ),
        );
      });

      it("refuses a plan that lists no other app's ports while one with public ports runs there, as made before it joined", async () => {
        const t = await provisionWith(deployedPlan("cx23"), rendered(), { records: [world2()] });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toBe(
          `"world2" (2466/udp and 2467/udp) runs on this app's server, and target.sharedPorts in opscrew/plan.yaml doesn't list those public ports, so the server's firewall would keep them closed. Nothing was changed.`,
        );
        expect(error.hint).toContain(
          "Run `opscrew design`, which lists them, then `opscrew provision",
        );
        expect(t.server.inspections).toHaveLength(1);
      });

      /** The warning of a run that went on without looking at the server. */
      const wentOnUnseen = (t: Outcome & Pick<Project, "deps">) => {
        expect(t.error).toBeUndefined();
        expect(t.result?.planHash).toMatch(/^[0-9a-f]{64}$/);
        const warnings = t.deps.reporter.lines
          .filter((line) => line.level === "warn")
          .map((line) => line.message)
          .filter((line) => line.includes("couldn't look at the server for other apps"));
        expect(warnings).toHaveLength(1);
        expect(t.printed()).not.toContain(SERVER_IPV4);
        return warnings[0] as string;
      };

      it("warns and goes on with an ordinary app, which lists no other app's ports, when the server can't be reached", async () => {
        const plan = deployedPlan("cx23", { deployment: DEPLOYED });
        const t = await provisionWith(plan, rendered(), { fails: unreachable() });
        const warning = wentOnUnseen(t);
        expect(warning).toContain(
          "It goes on: the ports listed there stay open, and the server's firewall closes another app's port that isn't listed.",
        );
        // This plan closes nothing, so no line names a port.
        expect(t.printed()).not.toContain("This plan closes");
        expect(warning).toContain("run `opscrew design` once the server can be reached");
        expect(t.server.inspections).toHaveLength(1);
      });

      it("warns and goes on with a changed SSH allow-list, which can open SSH to this computer again", async () => {
        const plan = deployedPlan("cx23", { deployment: DEPLOYED });
        const moved = {
          ...plan,
          security: { ...plan.security, sshAllowedCidrs: ["198.51.100.7/32"] },
        } as DeployPlan;
        const open = '"port":"22","source_ips":["0.0.0.0/0","::/0"]';
        const planned = JSON.stringify(planJsonFor());
        expect(planned).toContain(open);
        const t = await firstAppProject(
          moved,
          { ...rendered(), ssh_allowed_cidrs: ["203.0.113.9/32"] },
          { fails: unreachable() },
          {
            planJson: JSON.parse(
              planned.replaceAll(open, '"port":"22","source_ips":["198.51.100.7/32"]'),
            ),
          },
        );
        wentOnUnseen({ ...t, ...(await t.provision()) });
        expect(await readFile(t.tfvarsFile, "utf8")).toContain("198.51.100.7/32");
      });

      it("warns and goes on again after a first provision whose wait for SSH failed", async () => {
        // The server was created, so the plan has its apply and no checked deploy yet. Another app
        // can have joined since: the ports the plan lists for it stay open, so going on is safe.
        for (const plan of [deployedPlan("cx23"), listing([2466])]) {
          expect(plan.deployment.firstDeployAt).toBeUndefined();
          const t = await provisionWith(plan, rendered(), { fails: unreachable() });
          expect(wentOnUnseen(t)).toContain("the ports listed there stay open");
          expect(t.printed()).not.toContain("never deployed");
          expect(t.printed()).not.toContain("This plan closes");
        }
      });

      it("names a public port the plan closes when the server can't be reached, before the approval and in it (R1)", async () => {
        const rule = (protocol: string, port: string) => ({
          direction: "in",
          protocol,
          port,
          source_ips: OPEN,
        });
        const web = [rule("tcp", "22"), rule("tcp", "80"), rule("tcp", "443"), rule("udp", "443")];
        const firewall = "module.server.hcloud_firewall.this";
        const planned = planJsonFor() as { resource_changes: { address: string }[] };
        const t = await firstAppProject(
          deployedPlan("cx23"),
          rendered(),
          { fails: unreachable() },
          {
            changes: [
              {
                address: firewall,
                type: "hcloud_firewall",
                name: "this",
                provider: "registry.opentofu.org/hetznercloud/hcloud",
                action: "update",
              },
            ],
            planJson: {
              ...planned,
              resource_changes: [
                ...planned.resource_changes.filter((change) => change.address !== firewall),
                {
                  address: firewall,
                  type: "hcloud_firewall",
                  name: "this",
                  change: {
                    actions: ["update"],
                    before: { rule: [...web, rule("udp", "2466")] },
                    after: { rule: web },
                  },
                },
              ],
            },
          },
        );
        const closes =
          "This plan closes 2466/udp in the server's firewall, which is open now, and OpsCrew couldn't check whether another app on the server uses it. If one does, don't approve this plan: run `opscrew design` once the server can be reached, which lists the other apps' ports.";
        const warned = () =>
          t.deps.reporter.lines.filter((line) => line.level === "warn" && line.message === closes);
        const first = await t.provision();
        wentOnUnseen({ ...t, ...first });
        expect(warned()).toHaveLength(1);

        await t.provision({
          planOnly: false,
          approveHashes: [first.result?.planHash as string],
        });
        expect(warned()).toHaveLength(2);
        const approval = t.handler.requests.find((request) => request.kind === "iac-apply");
        expect(approval?.details).toContain(closes);
      });

      it("warns and goes on without the app's deploy key on this computer when no port is listed", async () => {
        const t = await firstAppProject(deployedPlan("cx23", { deployment: DEPLOYED }), rendered());
        await rm(t.deps.paths.files.deployKey);
        const run = await t.provision();
        expect(wentOnUnseen({ ...t, ...run })).toContain("this computer has no deploy login to it");
        expect(t.server.inspections).toEqual([]);
      });

      it("refuses an app's port that is one of this app's own, naming the app and the port (FR-9427)", async () => {
        const base = deployedPlan("cx23");
        const plan = {
          ...base,
          app: { ...base.app, publicPorts: [{ port: 2466, protocol: "udp" as const }] },
          deploy: { ...base.deploy, strategy: "recreate" as const },
        } as DeployPlan;
        const t = await provisionWith(plan, rendered(), { records: [world2()] });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toBe(
          'This app uses a port that another app on its server has already: 2466/udp ("world2"). Only one app on a server can use a port. Nothing was changed.',
        );
        expect(error.hint).toContain("then run `opscrew provision");
      });

      it("refuses a plan with ports listed without the app's deploy key on this computer, naming it, the flag and design, unless --skip-other-apps-check", async () => {
        const deployed = { ...listing([2466]), deployment: DEPLOYED } as DeployPlan;
        const t = await firstAppProject(deployed, rendered(), { records: [world2()] });
        await rm(t.deps.paths.files.deployKey);
        const refused = { ...t, ...(await t.provision()) };
        const error = await refusedBeforeAnyChange(refused);
        expect(error.message).toContain("this computer has no deploy login to it");
        expect(error.hint).toContain("deploy key and the server's address");
        expect(error.hint).toContain("--skip-other-apps-check");
        expect(error.hint).toContain("`opscrew design`");
        expect(t.server.inspections).toEqual([]);
        const skipped = await t.provision({ skipOtherAppsCheck: true });
        expect(skipped.error).toBeUndefined();
        expect(skipped.printed()).toContain("going on as you asked (--skip-other-apps-check)");
        expect(t.server.inspections).toEqual([]);
      });

      it("refuses while an app's record can't be read, naming the app, unless --skip-other-apps-check warns naming it", async () => {
        const t = await provisionWith(deployedPlan("cx23"), rendered(), { unreadable: ["ledger"] });
        const error = await refusedBeforeAnyChange(t);
        expect(error.message).toBe(
          `The server also runs "ledger", whose record on the server OpsCrew can't read (written by a newer OpsCrew, or damaged), so it can't tell whether target.sharedPorts in opscrew/plan.yaml lists its public ports. Nothing was changed.`,
        );
        expect(error.hint).toContain("--skip-other-apps-check");
        expect(error.hint).toContain("`opscrew design`");
        const skipped = await provisionWith(
          deployedPlan("cx23"),
          rendered(),
          { unreadable: ["ledger"] },
          { skipOtherAppsCheck: true },
        );
        wentOn(skipped);
        const warnings = skipped.deps.reporter.lines.filter((line) => line.level === "warn");
        expect(warnings.map((line) => line.message)).toContain(
          `The server also runs "ledger", whose record on the server OpsCrew can't read (written by a newer OpsCrew, or damaged), so it can't tell whether target.sharedPorts in opscrew/plan.yaml lists its public ports; going on as you asked (--skip-other-apps-check), the server's firewall may close them.`,
        );
      });

      it("keeps the plan and its hash the same with --skip-other-apps-check", async () => {
        const t = await firstAppProject(listing([2466, 2467]), rendered(), { records: [world2()] });
        const dir = dirname(t.tfvarsFile);
        const files = async () =>
          Promise.all(
            ["main.tf", "terraform.tfvars.json"].map((file) => readFile(join(dir, file), "utf8")),
          );
        const plain = await t.provision();
        expect(plain.error).toBeUndefined();
        expect(plain.result?.planHash).toMatch(/^[0-9a-f]{64}$/);
        const planned = await files();
        const skipped = await t.provision({ skipOtherAppsCheck: true });
        expect(skipped.error).toBeUndefined();
        // The engine plans the same files with the same inputs, so the plan's hash is the same:
        // the fake engine counts its plans into the plan file, which a real engine doesn't.
        expect(await files()).toEqual(planned);
        const { planOptions } = t.engine;
        const half = planOptions.length / 2;
        expect(half).toBeGreaterThan(0);
        expect(planOptions.slice(half)).toEqual(planOptions.slice(0, half));
      });

      it("doesn't look at a server not created yet", async () => {
        const t = await provisionWith(testPlan(), undefined, { records: [world2()] });
        expect(t.server.inspections).toEqual([]);
        expect(String((t.error as Error | undefined)?.message)).not.toContain("other apps");
      });

      it("reads the server once when the look for room and the look for ports both run", async () => {
        const t = await provisionWith(deployedPlan("cx33"), rendered(), {
          records: [world2()],
        });
        await refusedBeforeAnyChange(t);
        expect(t.server.inspections).toHaveLength(1);
      });

      it.each(SERVER_FIREWALL_PROVIDERS)(
        "checks a server on %s, whose firewall is the server's own that OpsCrew renders",
        async (provider) => {
          const plan = { ...testPlan({ provider }), deployment: APPLIED } as DeployPlan;
          const t = await provisionWith(plan, undefined, { records: [world2()] });
          const error = await refusedBeforeAnyChange(t);
          expect(error.message).toContain(
            `"world2" (2466/udp and 2467/udp) runs on this app's server`,
          );
          expect(t.server.inspections).toHaveLength(1);
        },
      );
    });
  },
);
