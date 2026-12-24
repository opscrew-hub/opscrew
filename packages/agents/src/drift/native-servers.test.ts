import type { HostFacts } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { renderServerCompose } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { nativeWorld } from "../status/__fixtures__/native";
import { APP_HOST, DATA_HOST } from "../status/__fixtures__/split";
import { freshFacts } from "../testing";
import { containerDifferences, expectedRuntimeFiles, runtimeFileDetails } from "./host";
import { linuxGsmDrift } from "./linuxgsm";
import { serversDrift } from "./servers";

const VERSION = { opscrewVersion: "0.0.0" };

/** A server's facts with the app's folder in place and no private network set up yet. */
function serverFacts(extra: Partial<HostFacts> = {}): HostFacts {
  return {
    ...freshFacts({ user: "deploy", privilege: "docker" }),
    dirs: [{ path: "/srv/apps/shop", kind: "dir", owner: "deploy", group: "deploy", mode: "750" }],
    network: { dropIn: null, interfaces: [], filterUnit: null, filters: [] },
    ...extra,
  };
}

type RuntimeFile = HostFacts["runtimeFiles"][number];

const file = (name: string, sha256: string | null = null): RuntimeFile =>
  ({
    app: "shop",
    name,
    kind: "file",
    owner: "deploy",
    group: "deploy",
    mode: "600",
    sha256,
  }) as RuntimeFile;
const absent = (name: string): RuntimeFile =>
  ({ app: "shop", name, kind: "absent", sha256: null }) as RuntimeFile;

/** The native game with every service beside it on the game host. */
function onGameHost(plan: DeployPlan): DeployPlan {
  const { servers: _servers, network: _network, ...rest } = plan;
  return {
    ...rest,
    services: plan.services.map(({ server: _server, ...service }) => service),
  } as DeployPlan;
}

describe("drift of a native game with its database on another server (093)", () => {
  const { plan } = nativeServersPlan({ host: "own", game: "armarserver" });

  it("misses no container on the game host, where nothing runs in Docker", () => {
    expect(containerDifferences(plan, [], true, APP_SERVER)).toEqual([]);
    // Its database's container is still expected on server data, and on one host.
    expect(containerDifferences(plan, [], true, "data")).toHaveLength(1);
    expect(containerDifferences(onGameHost(plan), [], true)).toHaveLength(1);
  });

  it("expects only the game's login in the app's folder on the game host", () => {
    const names = ["compose.yaml", "site", ".env", "app.env", "db.env"];
    const facts = (present: string[]) =>
      serverFacts({
        runtimeFiles: names.map((name) => (present.includes(name) ? file(name) : absent(name))),
      });
    const expected = expectedRuntimeFiles(plan, VERSION);
    expect(runtimeFileDetails(facts(["app.env"]), "shop", expected, true)).toEqual([]);
    const missing = runtimeFileDetails(facts([]), "shop", expected, true);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain("/srv/apps/shop/app.env");
    expect(missing[0]).toContain("is missing");
  });

  it("still expects the Compose file and the database's settings with the database on the game host", () => {
    const expected = expectedRuntimeFiles(onGameHost(plan), VERSION);
    const facts = serverFacts({
      runtimeFiles: ["compose.yaml", "site", ".env", "app.env", "db.env"].map(absent),
    });
    const paths = runtimeFileDetails(facts, "shop", expected, true).map((d) => d.split(" ")[0]);
    expect(paths.sort()).toEqual([
      "/srv/apps/shop/app.env",
      "/srv/apps/shop/compose.yaml",
      "/srv/apps/shop/db.env",
    ]);
  });

  it("reads both servers and names each, never another game's containers (094)", async () => {
    const w = await nativeWorld();
    const compose = renderServerCompose(w.plan, "data");
    const inspected: string[] = [];
    const notes: string[] = [];
    const found = await serversDrift(w.deps, w.plan, notes, {
      services: { remote: w.remote },
      inspect: async (remote) => {
        inspected.push(remote.host);
        return remote.host === DATA_HOST
          ? serverFacts({
              runtimeFiles: [file("compose.yaml", sha256Hex(compose.content)), file("db.env")],
              containers: [
                { name: "survival-db-1", project: "survival", ports: "", running: false },
              ],
            })
          : serverFacts();
      },
    });
    expect([...new Set(inspected)].sort()).toEqual([APP_HOST, DATA_HOST].sort());
    expect(notes).toEqual([]);
    const lines = found.map((d) => `${d.title}: ${d.detail}`);
    expect(lines.every((line) => /^Server (app|data): /.test(line))).toBe(true);
    expect(lines.some((line) => line.startsWith("Server app: "))).toBe(true);
    // The database has no container, whatever the other game runs there.
    expect(lines.join("\n")).toContain("No container of the app exists on the server");
    expect(lines.join("\n")).not.toContain("survival");
    for (const secret of w.secrets) expect(JSON.stringify(found)).not.toContain(secret);
  });

  it("names the game host in what differs of the game's own setup", async () => {
    const w = await nativeWorld();
    const hosts: string[] = [];
    const remote = (host: string): RemoteExec => ({
      host,
      run: async () => {
        hosts.push(host);
        return {
          exitCode: 0,
          stdout: [
            "game_files=absent",
            "user=absent",
            "home=absent",
            "tmux_dir=absent",
            "server_script=absent",
            "unit_active=inactive",
            "unit_enabled=no",
            "unit_failed=no",
          ].join("\n"),
          stderr: "",
        };
      },
    });
    const found = await linuxGsmDrift(w.deps, w.plan, { remote }, []);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((d) => d.title.startsWith("Server app: "))).toBe(true);
    expect(new Set(hosts)).toEqual(new Set([APP_HOST]));
  });
});
