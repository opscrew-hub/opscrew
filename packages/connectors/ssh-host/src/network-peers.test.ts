// Feature 100 (T10020): servers created on demand leave the private network of one of the app's
// servers, now and after a restart, and nothing else changes there.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { describe, expect, it, onTestFinished } from "vitest";
import { ShellHarness } from "./__fixtures__/shell-harness";
import { type NetworkStepParams, networkConfig } from "./network";
import { dropNetworkPeers, dropNetworkPeersScript } from "./network-peers";

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const key = () => randomBytes(32).toString("base64");
const IMAGE = `docker.io/library/caddy:2@sha256:${"a".repeat(64)}`;
const CONFIG = "/etc/wireguard/wg-opscrew4.conf";

const peer = (name: string, at: number) => ({
  name,
  publicKey: key(),
  allowedIp: `10.200.4.${at}/32`,
  endpoint: `203.0.113.${at}:51824`,
  keepalive: 25,
});
const [app, data, web, job] = [
  peer("app", 1),
  peer("data", 3),
  peer("web-9", 90),
  peer("job-9", 91),
];
const configOf = (peers: NetworkStepParams["peers"]) =>
  networkConfig({
    interface: "wg-opscrew4",
    address: "10.200.4.2/24",
    port: 51824,
    publicKey: key(),
    peers,
    otherInterfaces: [],
    sshPort: 22,
    localPorts: [],
  });

describe.skipIf(!SH_OK)("servers that leave the private network of one server", () => {
  function server(up: boolean) {
    const h = new ShellHarness();
    onTestFinished(() => h.dispose());
    h.stub("wg", `if [ "$1" = show ]; then [ -f "$S/up" ]; fi`);
    if (up) h.write("/state/up", "");
    h.write(CONFIG, configOf([app, data, web, job]));
    return h;
  }
  const drop = (h: ShellHarness, keys: string[]) =>
    h.run(dropNetworkPeersScript({ interface: "wg-opscrew4", publicKeys: keys }));

  it("are gone from the running interface and from its file, which is else as it was", () => {
    const h = server(true);
    const keys = [web.publicKey, job.publicKey];
    for (let run = 0; run < 2; run++) {
      expect(drop(h, keys)).toMatchObject({ status: 0, stderr: "" });
      expect(h.read(CONFIG)).toBe(configOf([app, data]));
    }
    expect(h.calls().filter((call) => call.startsWith("wg set"))).toEqual(
      [...keys, ...keys].map((each) => `wg set wg-opscrew4 peer ${each} remove`),
    );
  });

  it("don't come back with an interface that is down, or was the only one's peers", () => {
    const h = server(false);
    expect(
      drop(
        h,
        [app, data, web, job].map((each) => each.publicKey),
      ).status,
    ).toBe(0);
    expect(h.read(CONFIG)).toBe(configOf([]));
    expect(h.calls().some((call) => call.startsWith("wg set"))).toBe(false);
  });
});

describe("dropNetworkPeers", () => {
  it("runs as root through the pinned image, and says what failed", async () => {
    const calls: string[] = [];
    let answer = { exitCode: 0, stdout: "", stderr: "" };
    const remote = {
      host: "data",
      run: async (command: string) => {
        calls.push(command);
        return calls.length % 2 === 1 ? { exitCode: 0, stdout: "docker\n", stderr: "" } : answer;
      },
    };
    const peers = { interface: "wg-opscrew4", publicKeys: [web.publicKey] };
    await dropNetworkPeers(remote, peers, { rootImage: IMAGE });
    expect(calls[1]).toContain(`${IMAGE} nsenter`);
    answer = { exitCode: 1, stdout: "", stderr: "opscrew: A server could not be taken off.\n" };
    await expect(dropNetworkPeers(remote, peers, { rootImage: IMAGE })).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: "A server could not be taken off.",
    });
  });

  it("takes nothing but an OpsCrew interface and keys", () => {
    for (const bad of [
      { interface: "eth0", publicKeys: [web.publicKey] },
      { interface: "wg-opscrew4", publicKeys: ["$(reboot)"] },
      { interface: "wg-opscrew4", publicKeys: [] },
    ]) {
      expect(() => dropNetworkPeersScript(bad)).toThrow();
    }
  });
});
