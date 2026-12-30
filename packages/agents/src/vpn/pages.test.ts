import { readFile } from "node:fs/promises";
import {
  type ApplyOptions,
  type ApplyResult,
  type HostFacts,
  HostFactsSchema,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  DeployPlanSchema,
  type Network,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { networked, splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { recordGeneratedEntries } from "../shared/app-secrets";
import { updateServerAddresses } from "../shared/server-record";
import {
  createTestPhaseDeps,
  DEPLOYED_AT,
  freshFacts,
  ScriptedApprovalHandler,
  testKeyPair,
} from "../testing";
import { type DockerState, dockerShellOf } from "./__fixtures__/docker";
import { vpnRemove } from "./devices";
import { vpnRevoke } from "./grants";
import { vpnGrantPage, vpnRevokePage } from "./pages";
import type { VpnServices } from "./servers";

type Grant = Network["grants"][number];
interface Base {
  plan: DeployPlan;
  privateKeys: Record<string, string>;
}

const PAGE = { name: "dashboard", port: 8080 };
const LAPTOP: Grant = { device: "laptop", service: "dashboard", access: "admin" };
const PHONE: Grant = { device: "phone", service: "dashboard", access: "admin" };

/** `base`, deployed, with the page, the devices laptop (`.100`) and phone (`.101`) and `grants`. */
function withPage({ plan, privateKeys }: Base, grants: Grant[] = []): Base {
  const network = plan.network as Network;
  const prefix = prefixOf(plan);
  const devices = ["laptop", "phone"].map((name, i) => ({
    name,
    address: `${prefix}.${100 + i}`,
    publicKey: testKeyPair(name).publicKey,
    addedAt: "2026-10-30T10:00:00.000Z",
  }));
  const deployed = {
    ...plan,
    adminPorts: [PAGE],
    deploy: { ...plan.deploy, strategy: "recreate" as const },
    deployment: { ...plan.deployment, lastApplyAt: DEPLOYED_AT },
  };
  return { plan: withNetwork(deployed, { ...network, devices, grants }), privateKeys };
}

/** The app in Docker, with an admin page of its own. */
const docker = (grants: Grant[] = []) => withPage(networked(splitPlan()), grants);

/** The native game `serverScript`, whose page the game itself serves. */
function native(serverScript: string, grants: Grant[] = []): Base {
  const { plan, privateKeys } = nativeServersPlan({ host: "hetzner", game: "mcserver" });
  return withPage(
    {
      plan: { ...plan, gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript } } },
      privateKeys,
    },
    grants,
  );
}

/** The first three numbers of the network's range: `10.20x.y`. */
function prefixOf(plan: Pick<DeployPlan, "network">): string {
  return (plan.network?.range ?? "").split(".").slice(0, 3).join(".");
}

/** A deployed project with the plan, the servers' keys and a fake host adapter. */
async function world(
  base: Base,
  o: {
    answer?: () => boolean;
    password?: "set" | "not set";
    facts?: Partial<HostFacts>;
    interactive?: boolean;
    /** What the server's steps say they left undone. */
    notes?: string[];
  } = {},
) {
  const handler = new ScriptedApprovalHandler(o.answer ?? (() => true));
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  if (o.interactive === true) deps.interactive = true;
  await writeArtifact("plan", deps.paths.files.plan, base.plan);
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    deployment: { ipv4: "203.0.113.10" },
    servers: { data: { ipv4: "203.0.113.30" } },
  }));
  await recordGeneratedEntries(deps, "network", base.privateKeys);
  const applies: { server: string; plan: HostPlan }[] = [];
  const inspected: string[] = [];
  const checked: string[] = [];
  const docker: DockerState = { containers: ["app|"], logins: [] };
  const services: VpnServices = {
    remote: async (server) => dockerShellOf(server, docker),
    host: {
      async inspect(remote) {
        inspected.push(remote.host);
        return HostFactsSchema.parse({
          ...freshFacts({ user: "deploy", privilege: "docker" }),
          network: { dropIn: null, interfaces: [], filterUnit: null, filters: [] },
          ...o.facts,
        });
      },
      async apply(remote: RemoteExec, plan: HostPlan, options: ApplyOptions): Promise<ApplyResult> {
        if (options.approvedHash !== hostPlanHash(plan)) throw new Error("host plan hash mismatch");
        applies.push({ server: remote.host, plan });
        return {
          applied: plan.steps.filter((s) => s.state === "change").map((s) => s.id),
          skipped: [],
          ...(o.notes === undefined ? {} : { notes: o.notes }),
        };
      },
    },
    readPagePassword: async (_remote, app, at) => {
      checked.push(`${app} ${at.file} ${at.key}`);
      return o.password ?? "set";
    },
  };
  const grants = async () =>
    (await readArtifact("plan", deps.paths.files.plan)).network?.grants ?? [];
  return { deps, handler, applies, inspected, checked, docker, services, grants };
}

type World = Awaited<ReturnType<typeof world>>;

const stepOf = (plan: HostPlan | undefined, id: string) => plan?.steps.find((s) => s.id === id);

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** `run` is refused: no host plan is approved or applied, and the plan keeps its bytes. */
async function refused(w: World, run: () => Promise<unknown>): Promise<OpsCrewError> {
  const before = await readFile(w.deps.paths.files.plan, "utf8");
  const error = await failure(run());
  expect(w.applies).toEqual([]);
  expect(await readFile(w.deps.paths.files.plan, "utf8")).toBe(before);
  return error;
}

describe("opscrew vpn grant for an admin page in Docker", () => {
  it("lets the device reach the page's port alone, by one host plan that names both", async () => {
    const base = docker();
    const w = await world(base);
    const address = `${prefixOf(base.plan)}.1`;

    const result = await vpnGrantPage(w.deps, "laptop", "dashboard", {
      passwordSet: true,
      services: w.services,
    });

    expect(w.inspected).toEqual(["app"]);
    expect(w.handler.requests).toHaveLength(1);
    const [request] = w.handler.requests;
    expect(request).toMatchObject({
      kind: "host-apply",
      title: "Let device laptop open the admin page dashboard (TCP port 8080) on server app",
    });
    expect(request?.details).toContain(
      `Open the admin page dashboard (TCP port 8080) on ${address} to the device laptop`,
    );
    const [apply] = w.applies;
    expect(stepOf(apply?.plan, "network-filter")?.params.rules).toBe(
      `8080=${prefixOf(base.plan)}.100`,
    );
    expect(stepOf(apply?.plan, "admin-ports")).toBeUndefined();
    expect(await w.grants()).toEqual([LAPTOP]);
    expect(result).toEqual({
      device: "laptop",
      page: "dashboard",
      url: `http://${address}:8080`,
      hostPlanHashes: w.applies.map((a) => hostPlanHash(a.plan)),
      applied: true,
    });

    // The address, the browser's warning, the first login, and the deploy that publishes it.
    const text = w.deps.reporter.text();
    expect(text).toContain(`http://${address}:8080`);
    expect(text).toContain('"not secure"');
    expect(text).toContain("the VPN encrypts it");
    expect(text).toContain("OpsCrew made no login for this page. Sign in with the app's own");
    expect(text).toContain("Run `opscrew provision`");
    expect(text).toContain("It restarts the app's container that serves the page");
    // OpsCrew can't check this page's password, so it asked no server.
    expect(w.checked).toEqual([]);
  });

  it("lists the deploy for a second device too, and nothing once the page is published (#750)", async () => {
    const base = docker();
    const w = await world(base);
    const grant = async (device: string) => {
      w.deps.reporter.lines.length = 0;
      await vpnGrantPage(w.deps, device, "dashboard", { passwordSet: true, services: w.services });
      return w.deps.reporter.text();
    };
    await grant("laptop");
    expect(await grant("phone")).toContain("whose deploy publishes dashboard");
    w.docker.containers = [`app|${prefixOf(base.plan)}.1:8080->8080/tcp`];
    expect(await grant("laptop")).not.toContain("opscrew provision");
    w.docker.down = true;
    expect(await grant("phone")).toContain("OpsCrew could not read what server app runs");
  });

  it("needs the user's word that the page has a password: --password-set in a script", async () => {
    const w = await world(docker());
    const error = await refused(w, () =>
      vpnGrantPage(w.deps, "laptop", "dashboard", { services: w.services }),
    );
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.hint).toContain("`opscrew vpn grant laptop dashboard --password-set`");
    expect(w.inspected).toEqual([]);

    const asked: string[] = [];
    const t = await world(docker(), { interactive: true });
    const answer = (yes: boolean) => async (question: string) => {
      asked.push(question);
      return yes;
    };
    await refused(t, () =>
      vpnGrantPage(t.deps, "laptop", "dashboard", {
        confirmPasswordSet: answer(false),
        services: t.services,
      }),
    );
    await vpnGrantPage(t.deps, "laptop", "dashboard", {
      confirmPasswordSet: answer(true),
      services: t.services,
    });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("dashboard");
    expect(await t.grants()).toEqual([LAPTOP]);
  });

  it("records nothing when the host plan isn't approved, and --approve finishes it", async () => {
    let answers = 0;
    const w = await world(docker(), { answer: () => answers++ > 0 });
    const run = () =>
      vpnGrantPage(w.deps, "laptop", "dashboard", { passwordSet: true, services: w.services });
    const error = await refused(w, run);
    const hash = w.handler.requests[0]?.planHash;
    expect(error.hint).toBe(
      `To apply it later without prompts, run: opscrew vpn grant laptop dashboard --password-set --approve ${hash}`,
    );
    expect((await run()).hostPlanHashes).toEqual([hash]);
    expect(await w.grants()).toEqual([LAPTOP]);
  });

  it("finishes the grant when it runs again after a stop on the server", async () => {
    const w = await world(docker());
    const host = w.services.host as NonNullable<VpnServices["host"]>;
    const apply = host.apply;
    host.apply = async () => {
      throw new Error("the connection was lost");
    };
    await expect(
      vpnGrantPage(w.deps, "laptop", "dashboard", { passwordSet: true, services: w.services }),
    ).rejects.toThrow("the connection was lost");
    host.apply = apply;
    w.deps.reporter.lines.length = 0;

    const again = await vpnGrantPage(w.deps, "laptop", "dashboard", { services: w.services });
    expect(again.hostPlanHashes).toEqual([w.handler.requests[0]?.planHash]);
    expect(await w.grants()).toEqual([LAPTOP]);
    expect(w.applies).toHaveLength(1);
    expect(w.deps.reporter.text()).toContain("Run `opscrew provision`");
  });

  it("refuses --full, an unknown page or device, a service's port, a mesh and a tunnel", async () => {
    const grant = (w: World, page = "dashboard", device = "laptop", full = false) =>
      vpnGrantPage(w.deps, device, page, { passwordSet: true, full, services: w.services });
    const w = await world(docker());
    expect((await refused(w, () => grant(w, "dashboard", "laptop", true))).message).toContain(
      "--full means nothing",
    );
    expect((await refused(w, () => grant(w, "stats"))).hint).toContain("adminPorts");
    expect((await refused(w, () => grant(w, "dashboard", "tablet"))).hint).toContain(
      "opscrew vpn add tablet",
    );

    const { plan, privateKeys } = docker();
    const taken = await world({
      plan: { ...plan, adminPorts: [{ ...PAGE, port: 5432 }] },
      privateKeys,
    });
    expect((await refused(taken, () => grant(taken))).message).toContain("the service db's port");

    const nodes = [
      { name: "app", address: "100.64.0.10", filtered: true },
      { name: "data", address: "100.64.0.11", filtered: true },
    ];
    const mesh = await world({
      plan: withNetwork(plan, {
        members: [],
        devices: [],
        grants: [],
        publicSsh: true,
        mesh: { provider: "tailscale", tags: ["tag:opscrew-shop"], acceptDns: false, nodes },
      }),
      privateKeys,
    });
    const onMesh = await refused(mesh, () => grant(mesh));
    expect(onMesh.message).toContain("only a mesh");
    expect(onMesh.hint).toContain("opscrew vpn add laptop");

    const behind = networked(splitPlan({ app: "own-tunnel" }), {
      app: { udpPortsInUse: [], wireguardInterfaces: [] },
    });
    const tunnel = await world(withPage(behind));
    expect((await refused(tunnel, () => grant(tunnel))).message).toContain("no public address");
    for (const each of [w, taken, mesh, tunnel]) expect(each.inspected).toEqual([]);
  });
});

describe("opscrew vpn grant for a native game's admin page", () => {
  it("opens it in ufw to the device once the game's settings have a password", async () => {
    const base = native("ut99server");
    const w = await world(base);
    const prefix = prefixOf(base.plan);

    const result = await vpnGrantPage(w.deps, "laptop", "dashboard", { services: w.services });

    expect(w.checked).toEqual(["shop System/ut99server.ini AdminPassword"]);
    const [apply] = w.applies;
    expect(apply?.plan.steps[0]).toMatchObject({
      id: "admin-ports",
      title: `Open the admin page dashboard (TCP port 8080) on ${prefix}.1 to the device laptop`,
      params: { address: `${prefix}.1`, rules: `8080=${prefix}.100` },
    });
    // The game listens on the host, so Docker's filter has no rule for it.
    expect(stepOf(apply?.plan, "network-filter")?.params.rules).toBe("");
    expect(result.url).toBe(`http://${prefix}.1:8080`);
    const text = w.deps.reporter.text();
    expect(text).toContain("serverfiles/System/ut99server.ini");
    expect(text).not.toContain("opscrew provision");
    expect(JSON.stringify(w.deps.audit.entries)).toContain("has a password (read-only)");
  });

  it.each([
    ["ut99server", "[UTServerAdmin.UTServerAdmin]"],
    ["kf2server", "[Engine.AccessControl]"],
  ])("refuses %s while its password is empty or the shipped one", async (game, section) => {
    const w = await world(native(game), { password: "not set" });
    const error = await refused(w, () =>
      // The user's word doesn't replace the check.
      vpnGrantPage(w.deps, "laptop", "dashboard", { passwordSet: true, services: w.services }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("empty or the one the game ships with");
    expect(error.hint).toContain(`Set AdminPassword under ${section}`);
    expect(w.handler.requests).toEqual([]);
  });

  it("asks about 7 Days to Die, whose first user is made in the game", async () => {
    const w = await world(native("sdtdserver"));
    const error = await refused(w, () =>
      vpnGrantPage(w.deps, "laptop", "dashboard", { services: w.services }),
    );
    expect(error.hint).toContain("createwebuser");
    await vpnGrantPage(w.deps, "laptop", "dashboard", { passwordSet: true, services: w.services });
    expect(w.checked).toEqual([]);
    expect(w.deps.reporter.text()).toContain("createwebuser");
  });

  it("stops at a firewall that doesn't keep others out, recording no grant", async () => {
    const fresh = freshFacts({ user: "deploy", privilege: "docker" });
    const w = await world(native("ut99server"), {
      facts: {
        firewall: {
          ...fresh.firewall,
          ufw: "active",
          ufwRules: [{ rule: "allow 8080/tcp", comment: null }],
        },
      },
    });
    const error = await refused(w, () =>
      vpnGrantPage(w.deps, "laptop", "dashboard", { services: w.services }),
    );
    expect(error.message).toContain("already lets others reach the admin page dashboard");
    expect(w.handler.requests).toEqual([]);
  });
});

describe("opscrew vpn revoke for an admin page", () => {
  it("closes the port to the device, and says when the deploy takes the page off", async () => {
    const base = docker([LAPTOP, PHONE]);
    const w = await world(base);
    const result = await vpnRevokePage(w.deps, "laptop", "dashboard", { services: w.services });
    expect(result).toMatchObject({ device: "laptop", service: "dashboard", applied: true });
    expect(w.handler.requests[0]?.title).toBe(
      "Close the admin page dashboard (TCP port 8080) on server app to device laptop",
    );
    expect(stepOf(w.applies[0]?.plan, "network-filter")?.params.rules).toBe(
      `8080=${prefixOf(base.plan)}.101`,
    );
    expect(await w.grants()).toEqual([PHONE]);
    expect(w.deps.reporter.text()).toContain("already has open goes on until it closes");
    expect(w.deps.reporter.text()).toContain("`opscrew vpn remove laptop`");
    expect(w.deps.reporter.text()).not.toContain("opscrew provision");

    await vpnRevokePage(w.deps, "phone", "dashboard", { services: w.services });
    expect(stepOf(w.applies[1]?.plan, "network-filter")?.params.rules).toBe("");
    expect(await w.grants()).toEqual([]);
    expect(w.deps.reporter.text()).toContain("Run `opscrew provision`");
  });

  it("removes OpsCrew's own ufw rule of a native game's page, and only that", async () => {
    const base = native("ut99server", [LAPTOP]);
    const prefix = prefixOf(base.plan);
    const fresh = freshFacts({ user: "deploy", privilege: "docker" });
    const rule = `allow in on wg-opscrew0 from ${prefix}.100 to ${prefix}.1 port 8080 proto tcp`;
    const w = await world(base, {
      facts: {
        firewall: {
          ...fresh.firewall,
          ufw: "active",
          ufwRules: [
            { rule, comment: "opscrew-admin-page" },
            { rule: "allow 9443/tcp", comment: "mine" },
          ],
        },
      },
    });
    await vpnRevokePage(w.deps, "laptop", "dashboard", { services: w.services });
    const step = stepOf(w.applies[0]?.plan, "admin-ports");
    expect(step).toMatchObject({ state: "change", params: { rules: "" } });
    expect(await w.grants()).toEqual([]);
    expect(w.deps.reporter.text()).toContain(
      "success: Device laptop may no longer open the admin page dashboard.",
    );
    expect(w.deps.reporter.text()).not.toContain("warn:");
  });

  describe.each([
    ["ufw off", { ufw: "inactive" as const, more: [] }],
    ["a rule it can't read", { ufw: "active" as const, more: ["allow 'My Panel'"] }],
  ])("with %s, where no page could be opened", (_, { ufw, more }) => {
    /** The native game, whose server has the page's rule for each device in `opened`. */
    async function spoiled(base: Base, opened: string[]) {
      const fresh = freshFacts({ user: "deploy", privilege: "sudo" });
      const prefix = prefixOf(base.plan);
      return world(base, {
        facts: {
          privilege: "sudo",
          firewall: {
            ...fresh.firewall,
            ufw,
            ufwRules: [
              ...opened.map((last) => ({
                rule: `allow in on wg-opscrew0 from ${prefix}.${last} to ${prefix}.1 port 8080 proto tcp`,
                comment: "opscrew-admin-page",
              })),
              ...more.map((rule) => ({ rule, comment: null })),
            ],
          },
        },
      });
    }

    it("still refuses to open the page", async () => {
      const w = await spoiled(native("ut99server"), []);
      await refused(w, () => vpnGrantPage(w.deps, "laptop", "dashboard", { services: w.services }));
    });

    it("revokes the page from one of two devices, and from the last", async () => {
      const base = native("ut99server", [LAPTOP, PHONE]);
      const w = await spoiled(base, ["100", "101"]);
      await vpnRevokePage(w.deps, "phone", "dashboard", { services: w.services });
      expect(stepOf(w.applies[0]?.plan, "admin-ports")).toMatchObject({
        state: "change",
        params: { rules: `8080=${prefixOf(base.plan)}.100`, closing: true },
      });
      await vpnRevokePage(w.deps, "laptop", "dashboard", { services: w.services });
      expect(stepOf(w.applies[1]?.plan, "admin-ports")).toMatchObject({
        state: "change",
        params: { rules: "", closing: true },
      });
      expect(await w.grants()).toEqual([]);
    });

    it("removes a device from the network", async () => {
      const w = await spoiled(native("ut99server", [LAPTOP]), ["100"]);
      await vpnRemove(w.deps, "phone", { services: w.services });
      expect(w.applies.map((a) => a.server)).toEqual(["app", "data"]);
      expect(stepOf(w.applies[0]?.plan, "admin-ports")).toMatchObject({
        state: "in-place",
        params: { closing: true },
      });
      const after = await readArtifact("plan", w.deps.paths.files.plan);
      expect(after.network?.devices.map((d) => d.name)).toEqual(["laptop"]);
    });

    it("revokes a database on the game's own server", async () => {
      const login: Grant = { device: "phone", service: "mysql", access: "read-only" };
      const { plan, privateKeys } = native("ut99server", [LAPTOP]);
      const network = plan.network as Network;
      const local = DeployPlanSchema.parse({
        ...plan,
        servers: undefined,
        services: plan.services.map(({ server: _server, ...rest }) => rest),
        network: {
          ...network,
          members: network.members.filter((member) => member.name === "app"),
          grants: [LAPTOP, login],
        },
      });
      const w = await spoiled({ plan: local, privateKeys }, ["100"]);
      await vpnRevoke(w.deps, "phone", "mysql", { services: w.services });
      expect(w.applies.map((a) => a.server)).toEqual(["app", "app"]);
      expect(stepOf(w.applies[1]?.plan, "grant")?.params).toMatchObject({ remove: true });
      expect(await w.grants()).toEqual([LAPTOP]);
    });
  });

  it.each([
    ["a rule that opens it to everyone", "active" as const, ["allow 8080/tcp"], '"allow 8080/tcp"'],
    ["ufw off", "inactive" as const, [], "The firewall ufw is off on this server"],
  ])(
    "warns that the page is still open after the last revoke with %s",
    async (_, ufw, more, why) => {
      const base = native("ut99server", [LAPTOP]);
      const prefix = prefixOf(base.plan);
      const fresh = freshFacts({ user: "deploy", privilege: "sudo" });
      const rule = `allow in on wg-opscrew0 from ${prefix}.100 to ${prefix}.1 port 8080 proto tcp`;
      const w = await world(base, {
        facts: {
          privilege: "sudo",
          firewall: {
            ...fresh.firewall,
            ufw,
            ufwRules: [
              { rule, comment: "opscrew-admin-page" },
              ...more.map((one) => ({ rule: one, comment: null })),
            ],
          },
        },
      });
      await vpnRevokePage(w.deps, "laptop", "dashboard", { services: w.services });
      expect(await w.grants()).toEqual([]);
      expect(w.applies[0]?.plan.findings).toEqual([]);
      const warning = w.deps.reporter.lines.find((line) => line.level === "warn")?.message;
      expect(warning).toContain("OpsCrew's own firewall rule for device laptop is gone");
      expect(warning).toContain(why);
      expect(warning).toContain("sudo ufw");
      expect(w.deps.reporter.text()).not.toContain("may no longer open");
    },
  );

  it("warns too when only the server's script saw that ufw is off", async () => {
    const note = "The firewall ufw is off on this server.";
    const w = await world(native("ut99server", [LAPTOP]), { notes: [note] });
    await vpnRevokePage(w.deps, "laptop", "dashboard", { services: w.services });
    const text = w.deps.reporter.text();
    expect(text).toContain(`warn: ${note}`);
    expect(text).toContain("may still be open to it and to others");
    expect(text).not.toContain("may no longer open");
  });

  it("looks for the rules on a server they couldn't be read from", async () => {
    const w = await world(native("ut99server", [LAPTOP]), { facts: { network: null } });
    await vpnRevokePage(w.deps, "laptop", "dashboard", { services: w.services });
    expect(stepOf(w.applies[0]?.plan, "admin-ports")).toMatchObject({
      state: "change",
      params: { rules: "", closing: true },
    });
  });

  it("refuses a device without the grant, and a device can't leave with one", async () => {
    const w = await world(docker([LAPTOP]));
    expect((await refused(w, () => vpnRevokePage(w.deps, "phone", "dashboard"))).message).toContain(
      "Device phone may not open the admin page dashboard",
    );
    // The page's grant is no login.
    expect((await refused(w, () => vpnRevoke(w.deps, "laptop", "dashboard"))).message).toContain(
      "no login to dashboard",
    );
    const left = await refused(w, () => vpnRemove(w.deps, "laptop", { services: w.services }));
    expect(left.message).toContain("still has access to dashboard");
    expect(left.hint).toContain("`opscrew vpn revoke laptop dashboard`");
  });
});
