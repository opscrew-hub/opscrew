import { mkdir, writeFile } from "node:fs/promises";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { serversDrift } from "../drift/servers";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { HostKeyStop } from "../shared/host-keys";
import { updateServerAddresses } from "../shared/server-record";
import {
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  fingerprintOf,
  hostKeyBlob,
  ownRunner,
} from "../testing";
import { componentStatusReport } from "./run";

const WRONG = fingerprintOf(hostKeyBlob("ssh-ed25519", "someone-else"));
const DATA_IPV4 = "203.0.113.40";

/** The app and its database on two servers of the user's, their logins known, no key pinned. */
async function job(variable: string) {
  const facts = { udpPortsInUse: [], wireguardInterfaces: [] };
  const plan = {
    ...networked(splitPlan({ app: "own", data: "own" }), { app: facts, data: facts }).plan,
    deployment: {
      lastApplyAt: "2026-10-14T11:00:00.000Z",
      firstDeployAt: "2026-10-14T11:20:00.000Z",
    },
  };
  const runner = ownRunner();
  const deps = await createTestPhaseDeps({ runner });
  deps.env.OPSCREW_HOST_KEY = variable;
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await mkdir(deps.paths.projectHomeDir, { recursive: true });
  await writeFile(deps.paths.files.deployKey, "a placeholder for the deploy key\n");
  await updateServerAddresses(deps.paths, () => ({
    schemaVersion: 1,
    own: { host: "203.0.113.30", port: 22, user: "root", agent: true, reachable: true },
    servers: { data: { ipv4: DATA_IPV4 } },
    ownServers: { data: { host: DATA_IPV4, port: 22, user: "root", agent: true } },
  }));
  const loggedInToData = () =>
    runner.calls.some((c) => c.command === "ssh" && c.args.includes(`root@${DATA_IPV4}`));
  return { plan, deps, loggedInToData };
}

describe("the user's own servers' fingerprints in status and drift", () => {
  it("logs in to both servers with both keys", async () => {
    const both = await job(`${ED25519_FINGERPRINT},data=${ED25519_FINGERPRINT}`);
    const { lines } = await componentStatusReport(both.deps, both.plan);
    expect(lines.join("\n")).not.toContain("SSH host key");
    expect(both.loggedInToData()).toBe(true);
  });

  it("names the server whose key is missing, and never logs in to it", async () => {
    const one = await job(ED25519_FINGERPRINT);
    const { lines } = await componentStatusReport(one.deps, one.plan);
    expect(lines.join("\n")).toContain("first connection to server data");
    expect(lines.join("\n")).toContain(`data=${ED25519_FINGERPRINT}`);
    expect(one.loggedInToData()).toBe(false);
  });

  it("stops the command on a wrong key, never a note beside the other server's results", async () => {
    const wrong = await job(`${ED25519_FINGERPRINT},data=${WRONG}`);
    await expect(componentStatusReport(wrong.deps, wrong.plan)).rejects.toThrow(HostKeyStop);
    await expect(serversDrift(wrong.deps, wrong.plan, [])).rejects.toThrow(HostKeyStop);
    expect(wrong.loggedInToData()).toBe(false);
  });
});
