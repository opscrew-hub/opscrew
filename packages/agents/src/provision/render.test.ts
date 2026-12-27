import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type HostPlan, hostPlanHash } from "@opscrew/connector-ssh-host";
import { findExecutable } from "@opscrew/core";
import { AGENT_SERVICE, runtimeDir, workflowStepPaths } from "@opscrew/iac-templates";
import {
  type AppBuild,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { renderedCheckKeyLine } from "../check/provision";
import type { PhaseDeps } from "../context";
import { localPlan } from "../localhost/__fixtures__/computer";
import { localSite } from "../localhost/site";
import { localRenderContext } from "../localhost/stack";
import { allocateNetwork } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { openSession, renderFiles } from "../retarget/session";
import { hostPlanFile, keepServerSetup } from "../shared/host-plan";
import { updateServerAddresses } from "../shared/server-record";
import {
  createTestPhaseDeps,
  moveHarness,
  SERVER_IPV4,
  sitePlan,
  testKeyMaker,
  testPlan,
  writeArchitecture,
} from "../testing";
import { serverAgentOf } from "./agent";
import { buildFilesContext } from "./build-files";
import {
  deploymentFiles,
  deploymentRenderContext,
  recordedRenderContext,
  requireSavedWebPorts,
  withCloudflareZone,
} from "./render";

/** The render input of a server app with no Cloudflare and no known server. */
const inputFor = (plan: DeployPlan) => ({
  plan,
  requirements: undefined,
  github: { owner: "acme", repo: "shop" },
  deployPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew",
  cloudflare: undefined,
});

/** The push filter of the deploy workflow provision renders for `plan`. */
async function pushFilter(deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  const files = deploymentFiles(plan, await deploymentRenderContext(deps, inputFor(plan)));
  const flow = files.find((file) => file.path === plan.cicd.workflowPath);
  return (parse(flow?.content ?? "") as { on: { push: { paths: string[] } } }).on.push.paths;
}

describe("deploymentRenderContext and an extra server the user owns", () => {
  it("deploys over the network on the port sshd listens on once public SSH is closed", async () => {
    const base = splitPlan({ data: "own" });
    const { network } = allocateNetwork(
      base,
      { data: { udpPortsInUse: [], wireguardInterfaces: [] } },
      testKeyMaker(),
    );
    const prefix = network.range.split(".").slice(0, 3).join(".");
    const deps = await createTestPhaseDeps();
    // The login goes through a router that forwards 2222 to sshd's 22, as data's last setup found.
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      ownServers: { data: { host: "192.0.2.20", port: 2222, user: "admin", agent: true } },
    }));
    const setup: HostPlan = {
      schemaVersion: 1,
      purpose: "setup",
      app: base.app.name,
      steps: [
        {
          id: "ufw",
          title: "Firewall",
          state: "in-place",
          scope: "shared",
          params: { sshPorts: "22" },
        },
      ],
      findings: [],
    };
    await mkdir(deps.paths.files.plansDir, { recursive: true });
    await writeFile(hostPlanFile(deps.paths, hostPlanHash(setup)), JSON.stringify(setup));
    await keepServerSetup(deps, "data", hostPlanHash(setup));
    /** The deploy's step for server data, as provision renders it. */
    const dataStep = async (plan: DeployPlan) => {
      const ctx = await deploymentRenderContext(deps, inputFor(plan));
      const files = new Map(deploymentFiles(plan, ctx).map((file) => [file.path, file.content]));
      const workflow = parse(files.get(plan.cicd.workflowPath) ?? "") as {
        jobs: { deploy: { steps: { name?: string; run?: string; env?: { HOST?: string } }[] } };
      };
      const step = workflow.jobs.deploy.steps.find(
        (step) => step.name === "Update the services on the server data",
      );
      const run = step?.run;
      if (!run) throw new Error("The deploy workflow has no update step for the data server.");
      const helper = workflowStepPaths(plan, run).find((path) => path.endsWith(".sh"));
      const script = helper === undefined ? run : files.get(helper);
      if (!script?.includes("scp")) throw new Error("The data server's update step has no upload.");
      return {
        ports: ctx.serverSshPorts,
        host: step?.env?.HOST,
        command: script.slice(0, script.indexOf("scp")),
      };
    };

    const closed = await dataStep(
      DeployPlanSchema.parse({
        ...base,
        environment: { ...base.environment, runner: "server" },
        security: { ...base.security, sshAllowedCidrs: [] },
        network: { ...network, publicSsh: false },
      }),
    );
    expect(closed.ports).toEqual({ data: 22 });
    expect(closed.host).toBe(`${prefix}.2`);
    expect(closed.command).not.toContain("Port=");

    // With public SSH open, the deploy keeps the login's port.
    const open = await dataStep(withNetwork(base, network));
    expect(open.ports).toEqual({ data: 2222 });
    expect(open.command).toContain("-o Port=2222");
  });
});

describe("deploymentRenderContext and the repository's other apps", () => {
  it("leaves another app's folder out of the push filter of an app at the repository root", async () => {
    const deps = await createTestPhaseDeps();
    // The repository's first app, at its root (no requirements or facts name another folder).
    const plan = testPlan();
    expect(plan.app.buildContext).toBe(".");
    expect((await deploymentRenderContext(deps, inputFor(plan))).otherAppDirs).toBeUndefined();
    expect(await pushFilter(deps, plan)).not.toContain("!sites/docs/**");

    await writeArtifact("app", join(deps.paths.root, "opscrew", "apps", "docs", "app.yaml"), {
      schemaVersion: 1,
      dir: "sites/docs",
    });
    expect((await deploymentRenderContext(deps, inputFor(plan))).otherAppDirs).toEqual([
      "sites/docs",
    ]);
    const filter = await pushFilter(deps, plan);
    expect(filter.slice(0, 5)).toEqual([
      "**",
      "!opscrew/**",
      "!.github/workflows/opscrew-deploy*.yml",
      "!.github/workflows/opscrew-preview*.yml",
      "!sites/docs/**",
    ]);

    // The further app's render names neither its own folder nor the root, which holds it.
    const docs = await createTestPhaseDeps({ root: deps.paths.root, env: deps.env, app: "docs" });
    expect((await deploymentRenderContext(docs, inputFor(plan))).otherAppDirs).toBeUndefined();
  });
});

describe("recordedRenderContext", () => {
  it("renders from this computer's records and the committed files, with no Cloudflare or GitHub call", async () => {
    // The test deps' fetch throws, so any Cloudflare or GitHub call fails the test.
    const deps = await createTestPhaseDeps();
    const plan = testPlan({ domain: "shop.example.com" });
    // The committed Compose file runs OpsCrew's agent: the render keeps it.
    await mkdir(join(deps.paths.root, runtimeDir(plan)), { recursive: true });
    await writeFile(
      join(deps.paths.root, runtimeDir(plan), "compose.yaml"),
      `services:\n  ${AGENT_SERVICE}:\n    image: agent\n`,
    );
    const { context, serverAgent } = await recordedRenderContext(deps, plan, {
      github: { owner: "acme", repo: "shop" },
    });
    expect(serverAgent).toBe("on");
    expect(context.serverAgent).toBe("on");
    expect(context.cloudflare).toBeUndefined();
    expect(context.github).toEqual({ owner: "acme", repo: "shop" });
    expect(context.deploySshPublicKey).toMatch(/^ssh-ed25519 /);
  });

  it("asks the Git host about the agent only through agentSource", async () => {
    const deps = await createTestPhaseDeps();
    let asked = 0;
    const { serverAgent } = await recordedRenderContext(deps, testPlan(), {
      github: { owner: "acme", repo: "shop" },
      agentSource: async () => {
        asked += 1;
        return undefined;
      },
    });
    expect(asked).toBe(1);
    expect(serverAgent).toBeUndefined();
  });

  it("makes no deploy key with createDeployKey false", async () => {
    const deps = await createTestPhaseDeps();
    await expect(
      recordedRenderContext(deps, testPlan(), {
        github: { owner: "acme", repo: "shop" },
        createDeployKey: false,
      }),
    ).rejects.toThrow();
    expect(existsSync(deps.paths.files.deployKeyPub)).toBe(false);
  });

  it("renders with the build's ignore file, as provision does, so `workflows update` writes the same fingerprints", async () => {
    const deps = await createTestPhaseDeps();
    await writeRepo(deps, { ".dockerignore": "node_modules\n" });
    const { context } = await recordedRenderContext(deps, builtBy("own-dockerfile"), {
      github: { owner: "acme", repo: "shop" },
    });
    expect(context.buildIgnore).toEqual({
      path: ".dockerignore",
      sha256: sha256("node_modules\n"),
      text: "node_modules\n",
    });
  });
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** `plan` built by `builder`, from `context` with `dockerfile` (both repository paths). */
function builtBy(
  builder: AppBuild["builder"],
  o: { context?: string; dockerfile?: string } = {},
): DeployPlan {
  const plan = testPlan();
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      buildContext: o.context ?? ".",
      dockerfile: o.dockerfile ?? "Dockerfile",
      build: {
        builder,
        chosen: builder === "generated-dockerfile" ? "auto" : "user",
        reason: "The reason.",
        runtime: { language: "node", version: "24" },
        probe: "bash",
      },
    },
  });
}

/** Writes `files` (repository path to text) into `deps`' repository. */
async function writeRepo(deps: Pick<PhaseDeps, "paths">, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    const file = join(deps.paths.root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

/** An ignore file whose text the tests look for in everything printed. */
const IGNORE = "# keep-out-of-logs\nnode_modules\n";

describe("buildFilesContext (FR-7710, FR-7711)", () => {
  it("reads the Dockerfile's own ignore file first, else the context's, else marks it absent", async () => {
    const deps = await createTestPhaseDeps();
    const plan = builtBy("own-dockerfile", { context: "web", dockerfile: "docker/web.Dockerfile" });
    expect(await buildFilesContext(deps, plan)).toEqual({
      buildIgnore: { path: "web/.dockerignore", absent: true },
    });

    await writeRepo(deps, { "web/.dockerignore": "node_modules\n" });
    expect(await buildFilesContext(deps, plan)).toEqual({
      buildIgnore: {
        path: "web/.dockerignore",
        sha256: sha256("node_modules\n"),
        text: "node_modules\n",
      },
    });

    await writeRepo(deps, { "docker/web.Dockerfile.dockerignore": "*.md\n" });
    expect(await buildFilesContext(deps, plan)).toEqual({
      buildIgnore: {
        path: "docker/web.Dockerfile.dockerignore",
        sha256: sha256("*.md\n"),
        text: "*.md\n",
      },
    });
  });

  it("hashes the files without carriage returns: a CRLF checkout gives an LF one's fingerprints", async () => {
    const bom = String.fromCharCode(0xfeff);
    const files = (end: string) => ({
      ".dockerignore": `${bom}dist${end}tmp${end}`,
      "railpack.json": `{${end}  "provider": "node"${end}}${end}`,
      Dockerfile: `FROM scratch${end}`,
    });
    const lf = await createTestPhaseDeps();
    const crlf = await createTestPhaseDeps();
    await writeRepo(lf, files("\n"));
    await writeRepo(crlf, files("\r\n"));
    for (const builder of ["generated-dockerfile", "railpack"] as const) {
      const fromLf = await buildFilesContext(lf, builtBy(builder));
      const fromCrlf = await buildFilesContext(crlf, builtBy(builder));
      // The text keeps its bytes (the rules trim each line as Docker does); the hash has no CR.
      expect(fromCrlf.buildIgnore).toEqual({
        path: ".dockerignore",
        sha256: sha256(`${bom}dist\ntmp\n`),
        text: `${bom}dist\r\ntmp\r\n`,
      });
      expect(fromLf.buildIgnore).toMatchObject({ sha256: sha256(`${bom}dist\ntmp\n`) });
      expect(fromCrlf.railpackConfig).toEqual(fromLf.railpackConfig);
    }
    const railpack = await buildFilesContext(crlf, builtBy("railpack"));
    expect(railpack.railpackConfig).toEqual({ sha256: sha256(files("\n")["railpack.json"]) });
  });

  it("reads Railpack's context ignore file and railpack.json, never the Dockerfile's", async () => {
    const deps = await createTestPhaseDeps();
    const plan = builtBy("railpack", { context: "app" });
    await writeRepo(deps, { "Dockerfile.dockerignore": "*\n" });
    expect(await buildFilesContext(deps, plan)).toEqual({
      buildIgnore: { path: "app/.dockerignore", absent: true },
      railpackConfig: { absent: true },
    });

    const config = '{ "provider": "node" }\n';
    await writeRepo(deps, { "app/.dockerignore": "tmp\n", "app/railpack.json": config });
    expect(await buildFilesContext(deps, plan)).toEqual({
      buildIgnore: { path: "app/.dockerignore", sha256: sha256("tmp\n"), text: "tmp\n" },
      railpackConfig: { sha256: sha256(config) },
    });
  });

  it("gives nothing for Buildpacks, a server-less site or a hosting account", async () => {
    const deps = await createTestPhaseDeps();
    await writeRepo(deps, { ".dockerignore": "tmp\n", "railpack.json": "{}\n" });
    expect(await buildFilesContext(deps, builtBy("buildpacks"))).toEqual({});
    const site = sitePlan();
    expect(await buildFilesContext(deps, site)).toEqual({});
    expect((await deploymentRenderContext(deps, inputFor(site))).buildIgnore).toBeUndefined();
    // Only the target's provider decides it.
    const hosting = { ...testPlan(), target: { provider: "hosting" } } as unknown as DeployPlan;
    expect(await buildFilesContext(deps, hosting)).toEqual({});
  });

  it("goes into provision's and the local stack's contexts, and never into a log", async () => {
    const deps = await createTestPhaseDeps();
    await writeRepo(deps, { ".dockerignore": IGNORE });
    const expected = { path: ".dockerignore", sha256: sha256(IGNORE), text: IGNORE };
    const ctx = await deploymentRenderContext(deps, inputFor(testPlan()));
    expect(ctx.buildIgnore).toEqual(expected);
    const local = localPlan();
    const localCtx = await localRenderContext(deps, local, await localSite(deps.paths, local));
    expect(localCtx.buildIgnore).toEqual(expected);
    expect((deps.reporter as unknown as { text(): string }).text()).not.toContain(
      "keep-out-of-logs",
    );
  });
});

describe.skipIf(!findExecutable("git"))("a move and provision render one plan alike", () => {
  it("gives identical workflows, both rendered with the repository's ignore file", async () => {
    const h = await moveHarness();
    await writeRepo(h.deps, { ".dockerignore": IGNORE });
    const plan = DeployPlanSchema.parse({
      ...h.plan,
      dns: { ...h.plan.dns, zone: "example.com" },
      retarget: {
        from: { target: h.plan.target },
        step: "started",
        startedAt: "2026-11-06T12:00:00.000Z",
      },
    });
    await writeArtifact("plan", h.paths.files.plan, plan);
    const session = await openSession(h.deps, plan, {
      command: "opscrew retarget",
      providers: [h.from, h.to],
      services: h.services,
      servers: { from: { ipv4: SERVER_IPV4 } },
    });
    const moved = (await renderFiles(session)).find((f) => f.path === plan.cicd.workflowPath);

    // Provision's render of the same plan, from the same records.
    const zoned = withCloudflareZone(plan, session.cloudflare);
    const repository = `${session.github.owner}/${session.github.repo}`;
    const checkKeyLine = await renderedCheckKeyLine(h.deps, zoned, repository);
    const ctx = await deploymentRenderContext(h.deps, {
      plan: zoned,
      requirements: session.requirements,
      github: { owner: session.github.owner, repo: session.github.repo },
      deployPublicKey: session.deployKey.publicKeyOpenSsh,
      cloudflare: session.cloudflare,
      own: session.committedRender,
      edge: session.site.edge,
      builderBranch: session.builderBranch,
      serverAgent: (await serverAgentOf(h.deps, zoned, session.github)).serverAgent,
      ...(checkKeyLine !== undefined ? { checkKeyLine } : {}),
    });
    expect(ctx.buildIgnore).toEqual({
      path: ".dockerignore",
      sha256: sha256(IGNORE),
      text: IGNORE,
    });
    const provisioned = deploymentFiles(zoned, ctx).find((f) => f.path === plan.cicd.workflowPath);
    expect(moved?.content).toBeDefined();
    expect(moved?.content).toBe(provisioned?.content);
    expect(h.reporter.text()).not.toContain("keep-out-of-logs");
  });
});

// T8313: a WordPress site signs in at /wp-login.php and is run from /wp-admin.
describe("deploymentRenderContext and the probe rule of an edge in front of a WordPress site", () => {
  /** A server app behind Bunny.net, which also hosts its DNS. */
  const plan = DeployPlanSchema.parse({
    ...testPlan({ domain: "shop.example.com" }),
    dns: {
      provider: "bunny",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: true,
      www: false,
    },
  });
  const input = { ...inputFor(plan), thirdPartyEdge: { dnsZoneId: 42 } };
  const main = (files: { path: string; content: string }[]) =>
    files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";

  it("asks the edge to leave the sign-in open for an app the analysis names WordPress", async () => {
    const deps = await createTestPhaseDeps();
    const file = deps.paths.files.architecture;
    await writeArchitecture(file, "shop");
    const architecture = await readArtifact("architecture", file);
    await writeArtifact("architecture", file, {
      ...architecture,
      facts: { ...architecture.facts, frameworks: [{ name: "wordpress", path: "." }] },
    });
    const ctx = await deploymentRenderContext(deps, input);
    expect(ctx.wordpress).toBe(true);
    expect(main(deploymentFiles(plan, ctx))).toMatch(/\n {2}wordpress\s+= var\.bunny_wordpress\n/);
  });

  it("renders every other app as before, with or without an analysis", async () => {
    const without = await createTestPhaseDeps();
    const before = await deploymentRenderContext(without, input);
    expect(before).not.toHaveProperty("wordpress");

    const other = await createTestPhaseDeps();
    await writeArchitecture(other.paths.files.architecture, "shop");
    const ctx = await deploymentRenderContext(other, input);
    expect(ctx).not.toHaveProperty("wordpress");
    expect(main(deploymentFiles(plan, ctx))).toBe(main(deploymentFiles(plan, before)));
    expect(main(deploymentFiles(plan, ctx))).not.toContain("wordpress");
  });
});

describe("Cloudflare's ranges for target.sharedWeb (feature 108, FR-10804)", () => {
  const RANGES = { ipv4_cidrs: ["173.245.48.0/20"], ipv6_cidrs: ["2400:cb00::/32"] };
  /** The plan of an app without a website on a server OpsCrew created. */
  function botPlan(target: Record<string, unknown> = {}): DeployPlan {
    const plan = testPlan();
    const { port: _port, healthPath: _path, ...app } = plan.app;
    return DeployPlanSchema.parse({
      ...plan,
      app: { ...app, healthCheck: { kind: "process" } },
      deploy: { ...plan.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false, www: false },
      target: { ...plan.target, ...target },
    });
  }
  /** Phase dependencies whose fetch answers Cloudflare's public endpoint, and what it was asked. */
  async function depsWith(answer: () => Response) {
    const asked: { url: string; auth: string | null }[] = [];
    const deps = await createTestPhaseDeps({
      fetch: async (input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        asked.push({ url: String(input), auth });
        return answer();
      },
    });
    return { deps, asked };
  }
  const ok = () => Response.json({ success: true, errors: [], messages: [], result: RANGES });

  it("come from Cloudflare's public endpoint, with no token, into the server's firewall", async () => {
    const plan = botPlan({ sharedWeb: "cloudflare" });
    const { deps, asked } = await depsWith(ok);
    const files = deploymentFiles(plan, await deploymentRenderContext(deps, inputFor(plan)));
    expect(asked).toEqual([{ url: "https://api.cloudflare.com/client/v4/ips", auth: null }]);
    const tfvars = files.find((file) => file.path.endsWith("/terraform.tfvars.json"));
    expect(JSON.parse(tfvars?.content ?? "{}")).toMatchObject({
      http_allowed_cidrs: ["173.245.48.0/20", "2400:cb00::/32"],
    });
    // Nothing the server runs changes with them: the app's own deploys go on as before.
    const without = botPlan();
    const before = deploymentFiles(without, await deploymentRenderContext(deps, inputFor(without)));
    expect(asked).toHaveLength(1);
    const rest = (list: typeof files) =>
      list.filter((file) => !file.path.endsWith("/terraform.tfvars.json"));
    expect(rest(files)).toEqual(rest(before));
  });

  it("stop the render when they can't be read, and never open the ports instead", async () => {
    const plan = botPlan({ sharedWeb: "cloudflare" });
    const empty = { ipv4_cidrs: [], ipv6_cidrs: [] };
    const ok = (result: object) =>
      Response.json({ success: true, errors: [], messages: [], result });
    for (const answer of [
      () =>
        Response.json({ success: false, errors: [], messages: [], result: null }, { status: 403 }),
      () => ok(empty),
      // One family missing would leave its rule open or gone.
      () => ok({ ...RANGES, ipv6_cidrs: [] }),
      () => ok({ ...RANGES, ipv4_cidrs: [] }),
    ]) {
      const { deps } = await depsWith(answer);
      const error = await deploymentRenderContext(deps, inputFor(plan)).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toMatchObject({ code: "PROVIDER_ERROR" });
      expect((error as Error).message).toContain("OpsCrew could not read Cloudflare's IP ranges");
      expect((error as Error).message).toContain("Nothing was changed.");
    }
  });

  it("tell whether an approved saved plan opens the web ports as the plan asks now (review of #577, 22)", async () => {
    const { deps, asked } = await depsWith(ok);
    const OPEN = ["0.0.0.0/0", "::/0"];
    const saved = (value?: string[]) => ({
      planHash: "a".repeat(64),
      planJson: value === undefined ? {} : { variables: { http_allowed_cidrs: { value } } },
    });
    const says = async (plan: DeployPlan, value?: string[], edgeRanges?: string[]) => {
      const input = { saved: saved(value), plan, cloudflare: undefined, edgeRanges };
      return requireSavedWebPorts(deps, { ...input, command: "opscrew provision" }).then(
        () => "goes on",
        (error: Error) => error.message,
      );
    };
    const asks = (who: string) =>
      `The saved plan with the hash ${"a".repeat(64)} opens ports 80 and 443 of the server to others than opscrew/plan.yaml asks now, which is ${who}. Nothing was changed.`;
    const limited = botPlan({ sharedWeb: "cloudflare" });
    expect(await says(botPlan(), OPEN)).toBe("goes on");
    expect(await says(botPlan(), ["173.245.48.0/20"])).toBe(asks("everyone"));
    expect(asked).toEqual([]);
    expect(await says(limited, OPEN)).toBe(asks("only Cloudflare's addresses"));
    // One range Cloudflare still has: its others may have changed since.
    expect(await says(limited, ["173.245.48.0/20", "198.51.100.0/24"])).toBe("goes on");
    expect(await says(limited, ["151.101.0.0/16"])).toBe(asks("only Cloudflare's addresses"));
    const site = testPlan({ domain: "shop.example.com" });
    const fastly = DeployPlanSchema.parse({
      ...site,
      dns: { ...site.dns, provider: "bunny", edge: "fastly" },
    });
    expect(await says(fastly, ["151.101.0.0/16"], ["151.101.0.0/16"])).toBe("goes on");
    expect(await says(fastly, ["173.245.48.0/20"], ["151.101.0.0/16"])).toBe(
      asks("only Fastly's addresses"),
    );
    // A root without such a server has no web ports to compare.
    expect(await says(limited)).toBe("goes on");
  });

  it("aren't read for a render from this computer's records alone", async () => {
    const plan = botPlan({ sharedWeb: "cloudflare" });
    const { deps, asked } = await depsWith(ok);
    await recordedRenderContext(deps, plan, { github: { owner: "acme", repo: "shop" } });
    expect(asked).toEqual([]);
  });
});
