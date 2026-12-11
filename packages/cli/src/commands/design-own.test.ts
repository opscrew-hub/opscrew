import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { readOwnServer, recordOwnServer } from "@opscrew/agents";
import {
  ED25519_FINGERPRINT,
  FakeHostServer,
  freshFacts,
  homeNetworkFacts,
  LAN_IPV4,
  OWN_IPV4,
} from "@opscrew/agents/testing";
import { resolveProjectPaths } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import {
  projectContext,
  run,
  ScriptedPrompts,
  type TempProject,
  tempProject,
} from "../ui/__fixtures__/harness";
import { fakeHome, OwnRunner, ownServices } from "../ui/__fixtures__/own";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

const ANSWERS = {
  provider: "own",
  expectedMonthlyUsers: "<1k",
  budgetMonthly: "10 EUR",
  uptime: "standard",
  dataCriticality: "important",
  "server.host": OWN_IPV4,
  "server.port": 22,
  "server.user": "root",
  "server.key": "agent",
  "server.reachable": true,
};

/** An analysed example whose interview chose the user's own server. */
async function setup(
  options: { interactive?: boolean; prompts?: ScriptedPrompts; memoryGb?: number } = {},
) {
  project = await tempProject("nextjs-postgres");
  const host = new FakeHostServer(freshFacts({ memoryGb: options.memoryGb ?? 4 }));
  const home = await fakeHome(project);
  const context = () => {
    const ctx = projectContext(project as TempProject, {
      interactive: options.interactive ?? false,
      services: {
        runner: new OwnRunner(),
        ...(options.prompts === undefined ? {} : { prompts: options.prompts }),
      },
    });
    withServices(ctx, { provision: { own: ownServices(host, home) } });
    return ctx;
  };
  const prep = context();
  expect(await run(prep, "analyze", "--no-ai")).toBe(0);
  const answers = path.join(project.dir, "answers.yaml");
  await writeFile(answers, JSON.stringify(ANSWERS));
  expect(await run(prep, "interview", "--answers", answers), prep.errors).toBe(0);
  return { context, host };
}

describe("opscrew design on a server the user owns", () => {
  it("connects with --host-key, inspects the server and plans it without a price", async () => {
    const s = await setup();
    const ctx = s.context();
    expect(await run(ctx, "design", "--host-key", ED25519_FINGERPRINT), ctx.errors).toBe(0);
    expect(s.host.inspections).toBe(1);
    expect(ctx.output).toContain("Chose the recommended option, own-server.");
    const text = `${ctx.output}${ctx.errors}`;
    expect(text).not.toMatch(/€|\$\d|EUR\b.*per month|prices live from|Prices:/);
    expect(text).toContain("backups are your responsibility");
    const plan = await readArtifact(
      "plan",
      path.join((project as TempProject).root, "opscrew", "plan.yaml"),
    );
    expect(plan.target).toMatchObject({ provider: "own", arch: "amd64", access: "public" });
    expect(JSON.stringify(plan)).not.toContain(OWN_IPV4);
  });

  it("stops before design when nobody can confirm the host key on the first connection", async () => {
    const s = await setup();
    const ctx = s.context();
    expect(await run(ctx, "design")).toBe(1);
    expect(ctx.errors).toContain(`--host-key ${ED25519_FINGERPRINT}`);
    expect(s.host.inspections).toBe(0);
  });

  it("shows the option table without a price or a budget column value in a terminal", async () => {
    const prompts = new ScriptedPrompts(["own-server"]);
    // Big enough for the containers' memory limits (design refuses below that), small for the users.
    const s = await setup({ interactive: true, prompts, memoryGb: 1.6 });
    const ctx = s.context();
    expect(await run(ctx, "design", "--host-key", ED25519_FINGERPRINT), ctx.errors).toBe(0);
    const choice = prompts.calls.find((call) => call.kind === "select");
    expect(choice?.options?.[0]?.label).toBe(
      "Your server: no server price (you already pay for it)",
    );
    expect(ctx.output).toContain("no server price");
    expect(ctx.output).not.toContain("Prices:");
    expect(ctx.output).not.toContain("Your budget:");
    // A server smaller than the app needs is named, with what to do.
    expect(`${ctx.output}${ctx.errors}`).toMatch(/GB of memory/);
  });
});

/** The first provider whose servers are set up by host plans, as the registry lists it. */
const creator = (() => {
  const found = CLOUD_PROVIDERS.find(
    ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
  );
  if (found === undefined) throw new Error("no provider sets its servers up by host plans");
  return found;
})();

describe("opscrew design on a server OpsCrew created at home", () => {
  it("reads the server's home network once provision recorded its login: IPv6 only, served over IPv6", async () => {
    project = await tempProject("nextjs-postgres");
    const t = project;
    const host = new FakeHostServer(freshFacts({ memoryGb: 4 }));
    host.homeNetwork = homeNetworkFacts({ ipv4: { route: false } });
    const home = await fakeHome(t);
    const context = () => {
      const ctx = projectContext(t, { services: { runner: new OwnRunner() } });
      withServices(ctx, { provision: { own: ownServices(host, home) } });
      return ctx;
    };
    const prep = context();
    expect(await run(prep, "analyze", "--no-ai")).toBe(0);
    const answers = path.join(t.dir, "answers.yaml");
    await writeFile(
      answers,
      JSON.stringify({
        provider: creator.id,
        expectedMonthlyUsers: "<1k",
        budgetMonthly: "10 EUR",
        uptime: "standard",
        dataCriticality: "important",
        dnsProvider: "cloudflare",
        domain: "shop.example.com",
        "server.address": `${LAN_IPV4}/24`,
        "server.gateway": "192.168.1.1",
        "server.home": true,
        "server.key": "agent",
        "server.serve": "proxy",
      }),
    );
    expect(await run(prep, "interview", "--answers", answers), prep.errors).toBe(0);
    const paths = resolveProjectPaths(t.root, { env: t.env });
    // Before the server exists, design can't read its network: it plans IPv4.
    const before = context();
    expect(await run(before, "design"), before.errors).toBe(0);
    expect(host.inspections).toBe(0);
    // What provision's hand-off recorded once the server answered SSH.
    await recordOwnServer(paths, {
      host: LAN_IPV4,
      port: 22,
      user: "admin",
      agent: true,
      serve: "proxy",
      home: {},
      hostKey: ED25519_FINGERPRINT,
    });
    const ctx = context();
    expect(await run(ctx, "design"), ctx.errors).toBe(0);
    expect(host.inspections).toBe(1);
    const plan = await readArtifact("plan", path.join(t.root, "opscrew", "plan.yaml"));
    expect(plan.target).toMatchObject({
      provider: "own",
      home: { ipv4: false },
      created: { provider: creator.id },
    });
    // Provision then takes the own-server path: SSH's sources and the network are recorded.
    const own = await readOwnServer(paths);
    expect(own?.home?.sshFrom).toBeDefined();
    expect(own?.home?.network).toBeDefined();

    // A later interview says the server's network is not the home connection: design follows it.
    const moved = path.join(t.dir, "moved.yaml");
    const { "server.serve": _serve, ...rest } = JSON.parse(await readFile(answers, "utf8"));
    await writeFile(
      moved,
      JSON.stringify({ ...rest, "server.home": false, "server.reachable": false }),
    );
    const again = context();
    expect(await run(again, "interview", "--answers", moved), again.errors).toBe(0);
    const kept = await readOwnServer(paths);
    expect(kept).toMatchObject({
      host: LAN_IPV4,
      user: "admin",
      port: 22,
      hostKey: ED25519_FINGERPRINT,
      reachable: false,
    });
    expect(kept?.home).toBeUndefined();
    const detections = host.detections;
    const redesign = context();
    expect(await run(redesign, "design"), redesign.errors).toBe(0);
    const replanned = await readArtifact("plan", path.join(t.root, "opscrew", "plan.yaml"));
    expect(replanned.target).not.toHaveProperty("home");
    expect(replanned.target).toMatchObject({ access: "tunnel", created: { provider: creator.id } });
    expect(host.detections).toBe(detections);
  });
});
