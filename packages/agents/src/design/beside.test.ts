import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AppRecord } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import {
  DeployPlanSchema,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { EDGE_READ_MARK } from "../provision/origin-tls";
import { recordServerAddress } from "../shared";
import {
  createdServerFacts,
  createTestPhaseDeps,
  euCatalog,
  makeFacts,
  makeRequirements,
  SERVER_IPV4,
  secondAppRecord,
  type TestPhaseDeps,
} from "../testing";
import { runDesign } from "./run";

/** The `opscrew/declared.yaml` of an app without a website, with the public UDP `ports`. */
const bot = (ports: number[] = []) =>
  [
    "schemaVersion: 1",
    "app:",
    "  healthCheck: { kind: process }",
    ...(ports.length === 0
      ? []
      : ["  publicPorts:", ...ports.map((port) => `    - { port: ${port}, protocol: udp }`)]),
    "",
  ].join("\n");

/** Another website on the server, served as `access` says. */
const site = (access: "web-filter" | "public"): AppRecord => ({
  ...secondAppRecord({ app: "blog" }),
  access,
});

/** A deployed first app without a website, on the server OpsCrew created for it at Hetzner. */
async function deployedBot(requirements: Partial<Requirements> = {}, declared = bot()) {
  const deps = await createTestPhaseDeps();
  const { paths } = deps;
  await writeArtifact("architecture", paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-12-18T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: makeFacts({ name: "shop", port: 3000 }),
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact(
    "requirements",
    paths.files.requirements,
    makeRequirements({
      budgetMonthly: { amount: 40, currency: "EUR" },
      domain: "shop.example.com",
      dnsProvider: "cloudflare",
      ...requirements,
    }),
  );
  await mkdir(dirname(paths.files.declared), { recursive: true });
  await writeFile(paths.files.declared, declared);
  const { plan } = await runDesign(deps, { catalog: euCatalog() });
  await writeArtifact("plan", paths.files.plan, {
    ...plan,
    deployment: { lastApplyAt: "2026-12-18T12:30:00.000Z" },
  });
  await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
  await mkdir(dirname(paths.files.deployKey), { recursive: true });
  await writeFile(paths.files.deployKey, "placeholder for the deploy key\n");
  return deps;
}

/** Design again, with `records` on the server (unreachable: `undefined`), which runs `proxy`. */
function redesign(deps: TestPhaseDeps, records: AppRecord[] | undefined, proxy = "caddy") {
  const otherApps = {
    remote: (host: string): RemoteExec => ({
      host,
      run: async () => ({
        exitCode: 0,
        stdout: `${EDGE_READ_MARK}\nproxy=${proxy}\n--origin--\n--site--\n--end--\n`,
        stderr: "",
      }),
    }),
    inspect: async () => {
      if (records === undefined) throw new Error("connection refused");
      return createdServerFacts(records);
    },
  };
  return runDesign(deps, { catalog: euCatalog(), otherApps });
}

describe("the first app's design beside other apps' websites (108)", () => {
  it("writes target.sharedWeb while they are behind Cloudflare's proxy, and drops it after (FR-10804)", async () => {
    const deps = await deployedBot();
    expect((await redesign(deps, [])).plan.target).not.toHaveProperty("sharedWeb");
    expect((await redesign(deps, [site("public")])).plan.target).not.toHaveProperty("sharedWeb");

    const joined = await redesign(deps, [site("web-filter")]);
    expect(joined.plan.target).toMatchObject({ sharedWeb: "cloudflare" });
    expect(joined.plan.dns).toMatchObject({ provider: "none", proxied: false });
    expect(joined.lines).toContain(
      `Ports 80 and 443 accept only Cloudflare's addresses (target.sharedWeb): "blog" on this server is served behind Cloudflare's proxy.`,
    );
    expect(await readArtifact("plan", deps.paths.files.plan)).toEqual(joined.plan);

    // Unreachable: the last value stays, and design says so.
    const away = await redesign(deps, undefined);
    expect(away.plan.target).toMatchObject({ sharedWeb: "cloudflare" });
    expect(deps.reporter.text()).toContain("keeps target.sharedWeb: cloudflare, as before");

    expect((await redesign(deps, [])).plan.target).not.toHaveProperty("sharedWeb");
  });

  it("refuses another app on the server of an app its user releases (123)", async () => {
    const deps = await deployedBot();
    const { plan } = await redesign(deps, []);
    const environment = { deploySource: { from: "main" }, runner: "none", secrets: "server" };
    const released = DeployPlanSchema.parse({ ...plan, environment });
    await writeArtifact("plan", deps.paths.files.plan, released);
    const before = await readFile(deps.paths.files.plan, "utf8");
    const error = await redesign(deps, [site("public")]).then(
      () => undefined,
      (thrown: unknown) => thrown as Error & { code: string },
    );
    expect(error?.code).toBe("PHASE_PRECONDITION");
    expect(error?.message).toContain(`This app's server also runs "blog"`);
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);

    await redesign(deps, undefined);
    expect(deps.reporter.text()).toContain("this app must be alone there");
    const alone = await redesign(deps, []);
    expect(alone.plan.environment).toEqual(environment);
    expect(alone.lines.join("\n")).toContain("Releases: from your own computer");
  });

  /** The bot gets a website of its own: it declares a port in place of its health check. */
  const withWebsite = async (requirements: Partial<Requirements> = {}, declared = bot()) => {
    const deps = await deployedBot(requirements, declared);
    await writeFile(deps.paths.files.declared, "schemaVersion: 1\napp:\n  port: 3000\n");
    return deps;
  };

  it("holds its own later website to the way of serving there and to the proxy that runs (FR-10809)", async () => {
    const proxied = await withWebsite();
    const behind = await redesign(proxied, [site("web-filter")], "nginx");
    expect(behind.plan.app.port).toBe(3000);
    expect(behind.plan.dns).toMatchObject({ domain: "shop.example.com", proxied: true });
    expect(behind.plan.target).toMatchObject({ edge: "nginx" });
    expect(behind.plan.target).not.toHaveProperty("caddyMemoryMb");
    expect(behind.plan.target).not.toHaveProperty("sharedWeb");
    expect(behind.lines.join("\n")).toContain('which the server runs for "blog" already');

    const direct = await withWebsite();
    const open = await redesign(direct, [site("public")]);
    expect(open.plan.dns).toMatchObject({ provider: "cloudflare", proxied: false });
    expect(open.plan.security.httpAllowedFrom).toBe("any");
    expect(open.lines).toContain(
      `This site is served with DNS only: "blog" on this server is too, and a server's websites are all served the same way.`,
    );
    // The next design keeps it.
    expect((await redesign(direct, [site("public")])).plan).toEqual(open.plan);

    const game: AppRecord = {
      ...secondAppRecord({ app: "world2" }),
      access: "public",
      hostnames: [],
      publicPorts: ["2466/udp"],
      web: false,
    };
    const beside = await redesign(await withWebsite(), [game]);
    expect(beside.plan.dns.proxied).toBe(false);
    expect(beside.lines.join("\n")).toContain(
      `This site is served with DNS only: "world2" has public ports`,
    );

    // Nothing there decides it: as on a server of its own.
    expect((await redesign(await withWebsite(), [])).plan.dns.proxied).toBe(true);
  });

  it("refuses its own website without a Cloudflare domain while the others are behind the proxy", async () => {
    const deps = await withWebsite({ dnsProvider: "other" });
    const before = await readFile(deps.paths.files.plan, "utf8");
    const error = await redesign(deps, [site("web-filter")]).then(
      () => undefined,
      (thrown: unknown) => thrown as Error & { code: string },
    );
    expect(error?.code).toBe("PHASE_PRECONDITION");
    expect(error?.message).toContain('"blog" is served behind Cloudflare\'s proxy');
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });
});
