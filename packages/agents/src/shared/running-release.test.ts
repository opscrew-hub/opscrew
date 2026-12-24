import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordApprovedControllerHash } from "../status/controllers";
import { createTestPhaseDeps, ownPlan, portainerPlan, SERVER_IPV4, testPlan } from "../testing";
import { CrashLoopServer, withCrashLoop } from "./__fixtures__/crash-loop-server";
import { recordOwnServer } from "./index";
import { runningRelease } from "./running-release";

const LABELLED = `sha256:${"a".repeat(64)}`;
const EARLIER = `sha256:${"b".repeat(64)}`;

async function asked(plan: DeployPlan) {
  const deps = await createTestPhaseDeps();
  await recordOwnServer(deps.paths, { host: SERVER_IPV4, port: 22, user: "root", agent: true });
  // Neither the plan's setting nor this computer's record is what leaves the server out.
  await recordApprovedControllerHash(deps.paths, "crash-loop", "c".repeat(64));
  const server = new CrashLoopServer(LABELLED);
  server.goBack(LABELLED, EARLIER);
  const release = await runningRelease(
    deps,
    { ...plan, scaling: withCrashLoop(testPlan()).scaling },
    { remote: server.remote },
    { label: LABELLED, repository: server.repository },
  );
  return { server, release };
}

describe("runningRelease", () => {
  it("asks no server for an app in the user's Portainer", async () => {
    const { server, release } = await asked(portainerPlan());
    expect(release).toEqual({ state: "labelled" });
    expect(server.commands).toEqual([]);
  });

  it("asks the user's own server as its admin, who can read the controller's files", async () => {
    const { server, release } = await asked(ownPlan());
    expect(release).toMatchObject({ state: "other", digest: EARLIER });
    expect(server.commands).toHaveLength(1);
    expect(server.commands[0]).toContain("sudo -n sh -c");
  });
});
