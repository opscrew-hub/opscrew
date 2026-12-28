import {
  type HostFacts,
  networkFileHashes,
  networkFilterFileHashes,
  networkUfwRules,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { renderServerCompose } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, networkInterface } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { networkSteps, serverNetworkInputs, wireGuardPresharedKey } from "../network";
import { recordGeneratedEntries } from "../shared/app-secrets";
import { nativeWorld } from "../status/__fixtures__/native";
import { APP_HOST, DATA_HOST, splitWorld } from "../status/__fixtures__/split";
import { freshFacts } from "../testing";
import { serversDrift } from "./servers";

const NO_NETWORK: NonNullable<HostFacts["network"]> = {
  dropIn: null,
  interfaces: [],
  filterUnit: null,
  filters: [],
};

/** A server OpsCrew created as inspection reports it, through Docker, with the app's folder. */
function serverFacts(extra: Partial<HostFacts> = {}): HostFacts {
  return {
    ...freshFacts({ user: "deploy", privilege: "docker" }),
    dirs: [{ path: "/srv/apps/shop", kind: "dir", owner: "deploy", group: "deploy", mode: "750" }],
    network: NO_NETWORK,
    ...extra,
  };
}

/** `facts` with the server's network, filter and ufw rules exactly as provision plans them. */
function inPlace(plan: DeployPlan, name: string, facts: HostFacts): HostFacts {
  const { published, localPorts } = serverNetworkInputs(plan, name, true);
  const steps = networkSteps(plan, name, {
    endpoints: { app: APP_HOST, data: DATA_HOST },
    wireguardInterfaces: facts.wireguardInterfaces,
    published,
    sshPort: 22,
  });
  const network = { ...steps.network, localPorts };
  const files = networkFileHashes(network);
  const filter = networkFilterFileHashes(steps.filter);
  return {
    ...facts,
    webFilter: { ...facts.webFilter, backend: "iptables" },
    firewall: { ...facts.firewall, ufw: "active", ufwRules: networkUfwRules(network) },
    network: {
      dropIn: files.dropIn,
      interfaces: [
        {
          name: network.interface,
          config: files.config,
          publicKey: network.publicKey,
          enabled: true,
          active: true,
          addresses: [network.address],
          peers: network.peers.map((peer) => peer.publicKey),
        },
      ],
      filterUnit: filter.unit,
      filters: [
        {
          name: network.interface,
          script: filter.script,
          dropIn: filter.dropIn,
          enabled: true,
          active: true,
          jump: true,
          rules: steps.filter.rules,
        },
      ],
    },
  };
}

describe("serversDrift: every server of a split app (US2 #4)", () => {
  it("names the server of each difference: the network's steps, the Compose file, env files and containers", async () => {
    const world = await splitWorld();
    const compose = renderServerCompose(world.plan, "data");
    const inspected: { host: string; rootImage?: string }[] = [];
    const facts: Record<string, HostFacts> = {
      [APP_HOST]: serverFacts(),
      [DATA_HOST]: serverFacts({
        runtimeFiles: [
          { app: "shop", name: "compose.yaml", kind: "file", sha256: sha256Hex("edited") },
          {
            app: "shop",
            name: "db.env",
            kind: "file",
            owner: "deploy",
            group: "deploy",
            mode: "644",
            sha256: null,
          },
        ],
        containers: [{ name: "shop-db-1", project: "shop", ports: "", running: false }],
      }),
    };
    const notes: string[] = [];
    const differences = await serversDrift(world.deps, world.plan, notes, {
      services: { remote: world.remote },
      inspect: async (remote: RemoteExec, options) => {
        inspected.push({ host: remote.host, ...options });
        return facts[remote.host] as HostFacts;
      },
    });
    expect(notes).toEqual([]);
    // Both servers OpsCrew created are read as root through Docker, with the pinned image.
    expect(inspected.map((i) => i.host)).toEqual([APP_HOST, DATA_HOST]);
    expect(inspected.every((i) => i.rootImage !== undefined)).toBe(true);
    const lines = differences.map((d) => `${d.title}: ${d.detail}`);
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^Server app: The private network \(WireGuard\): The WireGuard interface wg-opscrew\d+ is missing/,
      ),
    );
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^Server data: The private network \(WireGuard\): The WireGuard interface wg-opscrew\d+ is missing/,
      ),
    );
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^Server data: The private network's filter .*: The private network's filter on wg-opscrew\d+ is missing/,
      ),
    );
    expect(lines).toContainEqual(
      "Server data: OpsCrew's runtime files of the app: /srv/apps/shop/compose.yaml differs from what OpsCrew renders from opscrew/plan.yaml now: it was edited on the server, or the deploy workflow has not copied the current version yet. Re-run the latest run of the deploy workflow in GitHub Actions (or push a commit): it copies OpsCrew's version to the server.",
    );
    expect(
      lines.some((l) => l.startsWith("Server data:") && l.includes("db.env holds secrets")),
    ).toBe(true);
    expect(lines).toContain("Server data: The app's containers: shop-db-1 is stopped.");
    // Nothing about the app's own components on the extra server.
    expect(lines.some((l) => l.startsWith("Server data:") && l.includes("(web)"))).toBe(false);
    expect(differences.every((d) => /^Server (app|data): /.test(d.title))).toBe(true);
    expect(JSON.stringify(differences)).not.toContain(DATA_HOST);
    expect(compose.path).toContain("data");
  });

  it("finds nothing on an extra server whose Compose file and containers are OpsCrew's", async () => {
    const world = await splitWorld();
    const compose = renderServerCompose(world.plan, "data");
    const differences = await serversDrift(world.deps, world.plan, [], {
      services: { remote: world.remote },
      inspect: async (remote) =>
        remote.host === DATA_HOST
          ? serverFacts({
              network: null,
              runtimeFiles: [
                {
                  app: "shop",
                  name: "compose.yaml",
                  kind: "file",
                  sha256: sha256Hex(compose.content),
                },
                {
                  app: "shop",
                  name: "db.env",
                  kind: "file",
                  owner: "deploy",
                  group: "deploy",
                  mode: "600",
                  sha256: null,
                },
              ],
              containers: [{ name: "shop-db-1", project: "shop", ports: "", running: true }],
            })
          : serverFacts({ network: null }),
    });
    expect(differences).toEqual([]);
  });

  it("checks a copy's app.env.previous, the values a rollback puts back, as it checks app.env; none is no difference", async () => {
    const world = await splitWorld();
    // Server data runs a copy of the app beside the database.
    const plan = DeployPlanSchema.parse({
      ...world.plan,
      app: { ...world.plan.app, servers: ["data"] },
    });
    const previous = (file: HostFacts["runtimeFiles"][number] | undefined) =>
      serversDrift(world.deps, plan, [], {
        services: { remote: world.remote },
        inspect: async (remote) =>
          serverFacts({
            network: null,
            runtimeFiles: remote.host === DATA_HOST && file !== undefined ? [file] : [],
          }),
      }).then((found) =>
        found.map((d) => `${d.title}: ${d.detail}`).filter((l) => l.includes("app.env.previous")),
      );

    expect(
      await previous({ app: "shop", name: "app.env.previous", kind: "absent", sha256: null }),
    ).toEqual([]);
    expect(
      await previous({
        app: "shop",
        name: "app.env.previous",
        kind: "file",
        owner: "root",
        group: "root",
        mode: "644",
        sha256: null,
      }),
    ).toEqual([
      "Server data: OpsCrew's runtime files of the app: /srv/apps/shop/app.env.previous is owned by root:root, so the deploy workflow (which logs in as deploy) may not be able to replace it. Run `chown deploy:deploy /srv/apps/shop/app.env.previous` as root on the server.",
      "Server data: OpsCrew's runtime files of the app: /srv/apps/shop/app.env.previous holds secrets but other users on the server can read it (mode 644). Run `chmod 600 /srv/apps/shop/app.env.previous` on the server.",
    ]);
  });

  it("says when a server's network state could not be read, and when a server is unreachable", async () => {
    const world = await splitWorld();
    const notes: string[] = [];
    const differences = await serversDrift(world.deps, world.plan, notes, {
      services: { remote: world.remote },
      inspect: async (remote) => {
        if (remote.host === DATA_HOST) {
          throw new OpsCrewError("COMMAND_FAILED", "OpsCrew could not read the server's state.");
        }
        return serverFacts({ network: null });
      },
    });
    expect(differences).toEqual([]);
    expect(notes[0]).toContain("could not read the private network's state on server app");
    expect(notes[1]).toMatch(/^OpsCrew could not compare server data\./);
  });

  it("reads no server for a plan without a private network", async () => {
    const world = await splitWorld();
    const { network: _none, servers: _servers, ...rest } = world.plan;
    const services = rest.services.map(({ server: _s, ...s }) => s);
    const differences = await serversDrift(
      world.deps,
      { ...rest, services } as typeof world.plan,
      [],
      {
        services: { remote: world.remote },
        inspect: async () => {
          throw new Error("no inspection");
        },
      },
    );
    expect(differences).toEqual([]);
    expect(world.commands).toEqual([]);
  });

  it("finds no difference when every server's network and filter are as the plan wants", async () => {
    const world = await splitWorld();
    const plan = world.plan;
    const compose = renderServerCompose(plan, "data");
    const notes: string[] = [];
    const differences = await serversDrift(world.deps, plan, notes, {
      services: { remote: world.remote },
      inspect: async (remote) =>
        remote.host === DATA_HOST
          ? inPlace(
              plan,
              "data",
              serverFacts({
                runtimeFiles: [
                  {
                    app: "shop",
                    name: "compose.yaml",
                    kind: "file",
                    sha256: sha256Hex(compose.content),
                  },
                  {
                    app: "shop",
                    name: "db.env",
                    kind: "file",
                    owner: "deploy",
                    group: "deploy",
                    mode: "600",
                    sha256: null,
                  },
                ],
                containers: [{ name: "shop-db-1", project: "shop", ports: "", running: true }],
              }),
            )
          : inPlace(plan, "app", serverFacts()),
    });
    expect(notes).toEqual([]);
    expect(differences).toEqual([]);
  });

  it("flags missing recorded PSKs as drift and advises rotating legacy peers without PSKs (#196)", async () => {
    const world = await splitWorld();
    const plan = world.plan;
    const compose = renderServerCompose(plan, "data");
    const makeInPlace = (
      name: string,
      facts: HostFacts,
      presharedPeers: ReadonlySet<string>,
      livePskPeers: readonly string[],
    ): HostFacts => {
      const { published, localPorts } = serverNetworkInputs(plan, name, true);
      const steps = networkSteps(plan, name, {
        endpoints: { app: APP_HOST, data: DATA_HOST },
        wireguardInterfaces: facts.wireguardInterfaces,
        published,
        sshPort: 22,
        ...(presharedPeers.size > 0 ? { presharedPeers } : {}),
      });
      const network = { ...steps.network, localPorts };
      const files = networkFileHashes(network);
      const filter = networkFilterFileHashes(steps.filter);
      return {
        ...facts,
        webFilter: { ...facts.webFilter, backend: "iptables" },
        firewall: { ...facts.firewall, ufw: "active", ufwRules: networkUfwRules(network) },
        network: {
          dropIn: files.dropIn,
          interfaces: [
            {
              name: network.interface,
              config: files.config,
              publicKey: network.publicKey,
              enabled: true,
              active: true,
              addresses: [network.address],
              peers: network.peers.map((peer) => peer.publicKey),
              presharedPeers: [...livePskPeers],
            },
          ],
          filterUnit: filter.unit,
          filters: [
            {
              name: network.interface,
              script: filter.script,
              dropIn: filter.dropIn,
              enabled: true,
              active: true,
              jump: true,
              rules: steps.filter.rules,
            },
          ],
        },
      };
    };
    const dataRuntime = serverFacts({
      runtimeFiles: [
        {
          app: "shop",
          name: "compose.yaml",
          kind: "file",
          sha256: sha256Hex(compose.content),
        },
        {
          app: "shop",
          name: "db.env",
          kind: "file",
          owner: "deploy",
          group: "deploy",
          mode: "600",
          sha256: null,
        },
      ],
      containers: [{ name: "shop-db-1", project: "shop", ports: "", running: true }],
    });

    // Legacy deployment: no recorded PSK, live server reports presharedPeers: [] -> no drift, clear advisory note.
    const legacyNotes: string[] = [];
    const legacyDiffs = await serversDrift(world.deps, plan, legacyNotes, {
      services: { remote: world.remote },
      inspect: async (remote) =>
        remote.host === DATA_HOST
          ? makeInPlace("data", dataRuntime, new Set(), [])
          : makeInPlace("app", serverFacts(), new Set(), []),
    });
    expect(legacyDiffs).toEqual([]);
    expect(legacyNotes).toEqual([expect.stringContaining("opscrew rotate network")]);

    // Recorded PSKs missing on server -> flagged as network drift without leaking PSK values.
    const psk = wireGuardPresharedKey();
    const deviceNames = (plan.network?.devices ?? []).map((d) => d.name);
    const recordedEntries: Record<string, string> = { "app:data": psk };
    for (const dev of deviceNames) {
      recordedEntries[`app:${dev}`] = wireGuardPresharedKey();
      recordedEntries[`data:${dev}`] = wireGuardPresharedKey();
    }
    await recordGeneratedEntries(world.deps, "networkPresharedKeys", recordedEntries);
    const missingNotes: string[] = [];
    const missingDiffs = await serversDrift(world.deps, plan, missingNotes, {
      services: { remote: world.remote },
      inspect: async (remote) =>
        remote.host === DATA_HOST
          ? makeInPlace("data", dataRuntime, new Set(["app", ...deviceNames]), [])
          : makeInPlace("app", serverFacts(), new Set(["data", ...deviceNames]), []),
    });
    expect(missingDiffs.map((d) => d.area)).toEqual(["network", "network"]);
    expect(missingDiffs.every((d) => d.restoredByProvision)).toBe(true);
    expect(JSON.stringify(missingDiffs)).not.toContain(psk);
    expect(missingNotes).toEqual([]);

    // Recorded PSKs loaded on both servers -> zero drift and zero advisory notes.
    const appPub = plan.network?.members.find((m) => m.name === "app")?.publicKey as string;
    const dataPub = plan.network?.members.find((m) => m.name === "data")?.publicKey as string;
    const devicePubs = (plan.network?.devices ?? []).map((d) => d.publicKey);
    const cleanNotes: string[] = [];
    const cleanDiffs = await serversDrift(world.deps, plan, cleanNotes, {
      services: { remote: world.remote },
      inspect: async (remote) =>
        remote.host === DATA_HOST
          ? makeInPlace("data", dataRuntime, new Set(["app", ...deviceNames]), [
              appPub,
              ...devicePubs,
            ])
          : makeInPlace("app", serverFacts(), new Set(["data", ...deviceNames]), [
              dataPub,
              ...devicePubs,
            ]),
    });
    expect(cleanDiffs).toEqual([]);
    expect(cleanNotes).toEqual([]);

    // Server has PSKs loaded, but this computer lacks networkPresharedKeys (#196 review finding 1):
    // MUST NOT report a `restoredByProvision: true` diff telling the user to strip PSKs with provision;
    // MUST report an explicit `restoredByProvision: false` finding advising secrets restore / rotate network.
    const freshComputer = await splitWorld();
    const missingLocalNotes: string[] = [];
    const missingLocalDiffs = await serversDrift(
      freshComputer.deps,
      freshComputer.plan,
      missingLocalNotes,
      {
        services: { remote: freshComputer.remote },
        inspect: async (remote) => {
          const freshAppPub = freshComputer.plan.network?.members.find((m) => m.name === "app")
            ?.publicKey as string;
          const freshDataPub = freshComputer.plan.network?.members.find((m) => m.name === "data")
            ?.publicKey as string;
          const freshDeviceNames = (freshComputer.plan.network?.devices ?? []).map((d) => d.name);
          const freshDevicePubs = (freshComputer.plan.network?.devices ?? []).map(
            (d) => d.publicKey,
          );
          const freshCompose = renderServerCompose(freshComputer.plan, "data");
          const freshDataRuntime = serverFacts({
            runtimeFiles: [
              {
                app: "shop",
                name: "compose.yaml",
                kind: "file",
                sha256: sha256Hex(freshCompose.content),
              },
              {
                app: "shop",
                name: "db.env",
                kind: "file",
                owner: "deploy",
                group: "deploy",
                mode: "600",
                sha256: null,
              },
            ],
            containers: [{ name: "shop-db-1", project: "shop", ports: "", running: true }],
          });
          const mk = (
            srv: string,
            base: HostFacts,
            pskNames: ReadonlySet<string>,
            livePubs: readonly string[],
          ): HostFacts => {
            const { published, localPorts } = serverNetworkInputs(freshComputer.plan, srv, true);
            const st = networkSteps(freshComputer.plan, srv, {
              endpoints: { app: APP_HOST, data: DATA_HOST },
              wireguardInterfaces: base.wireguardInterfaces,
              published,
              sshPort: 22,
              ...(pskNames.size > 0 ? { presharedPeers: pskNames } : {}),
            });
            const net = { ...st.network, localPorts };
            const files = networkFileHashes(net);
            const filter = networkFilterFileHashes(st.filter);
            return {
              ...base,
              webFilter: { ...base.webFilter, backend: "iptables" },
              firewall: { ...base.firewall, ufw: "active", ufwRules: networkUfwRules(net) },
              network: {
                dropIn: files.dropIn,
                interfaces: [
                  {
                    name: net.interface,
                    config: files.config,
                    publicKey: net.publicKey,
                    enabled: true,
                    active: true,
                    addresses: [net.address],
                    peers: net.peers.map((peer) => peer.publicKey),
                    presharedPeers: [...livePubs],
                  },
                ],
                filterUnit: filter.unit,
                filters: [
                  {
                    name: net.interface,
                    script: filter.script,
                    dropIn: filter.dropIn,
                    enabled: true,
                    active: true,
                    jump: true,
                    rules: st.filter.rules,
                  },
                ],
              },
            };
          };
          return remote.host === DATA_HOST
            ? mk("data", freshDataRuntime, new Set(["app", ...freshDeviceNames]), [
                freshAppPub,
                ...freshDevicePubs,
              ])
            : mk("app", serverFacts(), new Set(["data", ...freshDeviceNames]), [
                freshDataPub,
                ...freshDevicePubs,
              ]);
        },
      },
    );
    expect(missingLocalDiffs.length).toBeGreaterThanOrEqual(2);
    expect(missingLocalDiffs.every((d) => d.restoredByProvision === false)).toBe(true);
    expect(missingLocalDiffs.every((d) => d.detail.includes("opscrew secrets restore"))).toBe(true);
    expect(missingLocalDiffs.every((d) => d.detail.includes("opscrew rotate network"))).toBe(true);
  });

  it("wires storageHostDrift into serversDrift for a storage server (B3)", async () => {
    const world = await splitWorld({ data: "own" });
    const storagePlan = DeployPlanSchema.parse({
      ...world.plan,
      dns: { ...world.plan.dns, domain: "example.com" },
      services: world.plan.services.filter((s) => s.server !== "data"),
      network: world.plan.network ? { ...world.plan.network, grants: [] } : undefined,
      servers: [
        {
          name: "data",
          target: { provider: "own", mode: "vps-compose", arch: "amd64" },
          storage: {
            kind: "sftp-links",
            hostname: "files.example.com",
            dir: "/srv/storage",
            mount: true,
          },
        },
      ],
    });
    const notes: string[] = [];
    const differences = await serversDrift(world.deps, storagePlan, notes, {
      services: { remote: world.remote },
      inspect: async () => serverFacts(),
      inspectDataVolume: async () => ({
        mounted: false,
        marker: null,
        sizeBytes: null,
        usedBytes: null,
        diskBytes: null,
        filesystemBytes: null,
      }),
    });
    expect(differences.some((d) => d.title.includes("Storage volume"))).toBe(true);
  });
});

describe("serversDrift: a native game's admin pages in ufw (feature 120)", () => {
  /** The game with the page `dashboard` on 8080, granted to the laptop, and its drift. */
  async function pageWorld(change: { rules?: (rule: string) => string[]; filter?: boolean }) {
    const world = await nativeWorld({ game: "mcserver" });
    const plan = DeployPlanSchema.parse({
      ...world.plan,
      adminPorts: [{ name: "dashboard", port: 8080 }],
      network: {
        ...world.plan.network,
        grants: [{ device: "laptop", service: "dashboard", access: "admin" }],
      },
    });
    const member = plan.network?.members.find(({ name }) => name === "app");
    if (member === undefined) throw new Error("the fixture's network has no app server");
    const iface = networkInterface(member);
    const rule = `allow in on ${iface} from ${world.prefix}.100 to ${world.prefix}.1 port 8080 proto tcp`;
    const differences = await serversDrift(world.deps, plan, [], {
      services: { remote: world.remote },
      inspect: async (remote) => {
        if (remote.host !== APP_HOST) return serverFacts({ network: null });
        const facts = inPlace(plan, "app", serverFacts());
        return {
          ...facts,
          firewall: {
            ...facts.firewall,
            ufwDefaults: { incoming: "deny", outgoing: "allow", routed: "disabled" },
            ufwRules: [
              ...facts.firewall.ufwRules,
              ...(change.rules?.(rule) ?? [rule]).map((one) => ({
                rule: one,
                comment: "opscrew-admin-page",
              })),
            ],
          },
          ...(change.filter === true && facts.network
            ? {
                network: {
                  ...facts.network,
                  filters: facts.network.filters.map((one) => ({
                    ...one,
                    script: sha256Hex("edited"),
                  })),
                },
              }
            : {}),
        };
      },
    });
    return {
      world,
      iface,
      differences: differences.filter((d) => d.title.startsWith("Server app: ")),
    };
  }

  const TITLE = "Server app: The game's admin pages (only granted devices, in ufw)";
  const RESTORE = "Run `opscrew provision` to put back the plan's rules.";
  const MISSING = `A firewall rule for the admin page dashboard (TCP port 8080) is missing, so a device granted it can't open it. ${RESTORE}`;

  it("finds nothing while the rule is the plan's", async () => {
    expect((await pageWorld({})).differences).toEqual([]);
  });

  it("names the page whose rule is missing", async () => {
    const { differences } = await pageWorld({ rules: () => [] });
    expect(differences).toEqual([
      { area: "admin-ports", title: TITLE, detail: MISSING, restoredByProvision: true },
    ]);
  });

  it("names the page whose rule was changed or added, and never an address", async () => {
    const { world, differences } = await pageWorld({
      rules: (rule) => [rule.replace(/from \S+/, "from any")],
    });
    expect(differences.map((d) => `${d.title}: ${d.detail}`)).toEqual([
      `${TITLE}: A firewall rule for the admin page dashboard (TCP port 8080) was changed: a device granted it can't open it, and the rule there isn't in the plan. ${RESTORE}`,
    ]);
    const added = await pageWorld({
      rules: (rule) => [rule, rule.replace(/\.100 /, ".101 "), rule.replace("8080", "9090")],
    });
    expect(added.differences.map((d) => d.detail)).toEqual([
      `The firewall has a rule for the admin page dashboard (TCP port 8080) that isn't in the plan, so a device without a grant may open it. OpsCrew's firewall rule for TCP port 9090 belongs to no admin page of the plan. ${RESTORE}`,
    ]);
    expect(JSON.stringify([differences, added.differences])).not.toContain(world.prefix);
  });

  it("names the plan's page first, then the ports of no page by number, however ufw lists them", async () => {
    const more = (rule: string) => [
      rule,
      rule.replace("8080", "10090"),
      rule.replace("8080", "9090"),
      rule.replace(/\.100 /, ".101 "),
    ];
    for (const rules of [more, (rule: string) => more(rule).reverse()]) {
      const { differences } = await pageWorld({ rules });
      const text = differences.map((d) => d.detail).join();
      expect(text.match(/TCP port \d+/g)).toEqual([
        "TCP port 8080",
        "TCP port 9090",
        "TCP port 10090",
      ]);
    }
  });

  it("still describes a changed filter as before, alone and beside a missing rule", async () => {
    const { iface, differences } = await pageWorld({ filter: true });
    const filter = {
      area: "network-filter",
      title:
        "Server app: The private network's filter (only the app's servers and granted devices)",
      detail: `The private network's filter on ${iface} differs from the plan: its rules, unit or Docker's drop-in were changed, or the plan's grants changed since the last provision.`,
      restoredByProvision: true,
    };
    expect(differences).toEqual([filter]);
    const both = await pageWorld({ filter: true, rules: () => [] });
    expect(both.differences).toEqual([
      { area: "admin-ports", title: TITLE, detail: MISSING, restoredByProvision: true },
      filter,
    ]);
  });
});
