import type { RemoteExec } from "@opscrew/contracts";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { updateServerAddresses } from "../shared";
import { createTestPhaseDeps, ownPlan, SERVER_IPV4 } from "../testing";
import { promotionStatusReport } from "./promotion";

const DATA_IPV4 = "203.0.113.20";
const OLD = `ghcr.io/acme/shop@sha256:${"1".repeat(64)}`;
const NEW = `ghcr.io/acme/shop@sha256:${"2".repeat(64)}`;

/** What the read of one server prints: its canary (none), release, promoted image and proxy. */
function output(release: string, promoted: string, canary = ""): string {
  const rollout = { enabled: canary !== "", percentage: canary === "" ? 0 : 10 };
  return [
    "---OPSCREW_CANARY---",
    canary === "" ? "false||0|" : `true|${canary}|0|/shop-canary-1|2026-12-01T10:00:00Z`,
    "---OPSCREW_RELEASE---",
    release,
    promoted,
    "---OPSCREW_PROXY_JSON---",
    JSON.stringify({ shop: { rollout } }),
    "",
  ].join("\n");
}

/** The app on its server and on `data`, each answering with its text (none: it can't be reached). */
async function world(answers: Record<string, string>, canary = true) {
  const base = networked(splitPlan()).plan;
  const plan: DeployPlan = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, servers: ["data"] },
    ...(canary ? { scaling: { canary: { enabled: true } } } : {}),
  });
  const deps = await createTestPhaseDeps();
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    deployment: { ipv4: SERVER_IPV4 },
    servers: { data: { ipv4: DATA_IPV4 } },
  }));
  const asked: string[] = [];
  const remote = (host: string): RemoteExec => ({
    host,
    run: async () => {
      asked.push(host);
      const stdout = answers[host];
      return stdout === undefined
        ? { exitCode: 1, stdout: "", stderr: "Docker could not say" }
        : { exitCode: 0, stdout, stderr: "" };
    },
  });
  return { report: await promotionStatusReport(deps, plan, { remote }), asked };
}

describe("a canary's promotion that never finished, in the status (#611, finding 6)", () => {
  it("says where it is done, where not, and what to run", async () => {
    const { report } = await world({
      [SERVER_IPV4]: output(OLD, NEW),
      [DATA_IPV4]: output(OLD, "", NEW),
    });
    expect(report.unfinishedPromotion).toEqual({
      image: NEW,
      promoted: ["app"],
      waiting: ["data"],
      command: "opscrew canary promote",
    });
    expect(report.lines).toEqual([
      `Canary promotion: not finished for ${NEW} (done on server app, not done on server data).`,
      "  Unless its deploy runs now, run `opscrew canary promote`.",
    ]);
  });

  it("says nothing once it finished, nor of a copy's file after a rollback", async () => {
    for (const [app, data] of [
      [output(NEW, ""), output(NEW, "")],
      [output(OLD, ""), output(OLD, NEW)],
    ]) {
      const { report } = await world({ [SERVER_IPV4]: app ?? "", [DATA_IPV4]: data ?? "" });
      expect(report).toEqual({ lines: [] });
    }
  });

  it("says that a canary restarts, and how often (#611, finding 15)", async () => {
    const restarting = output(OLD, "", NEW).replace(
      "|0|/shop-canary-1|2026-12-01T10:00:00Z",
      "|7|/shop-canary-1|2026-12-01T10:00:00Z|true|2026-12-01T10:05:00Z|unhealthy\n2026-12-01T10:05:01Z",
    );
    const { report } = await world({
      [SERVER_IPV4]: output(OLD, "", NEW),
      [DATA_IPV4]: restarting,
    });
    expect(report.canary).toEqual([
      { server: "app", state: "running", restarts: 0, image: NEW },
      { server: "data", state: "restarting", restarts: 7, image: NEW, health: "unhealthy" },
    ]);
    expect(report.lines).toEqual([
      "Canary on server data: restarting (7 restarts), unhealthy. `opscrew canary abort` takes it away.",
    ]);
  });

  it("says so when a server can't be read, and reads none for a plan without canaries", async () => {
    const { report } = await world({ [SERVER_IPV4]: output(OLD, NEW) });
    expect(report.unfinishedPromotion).toBeUndefined();
    expect(report.lines).toEqual([
      expect.stringMatching(/could not read the canary on server data.*`opscrew canary status`/),
    ]);
    const without = await world({}, false);
    expect(without.report).toEqual({ lines: [] });
    expect(without.asked).toEqual([]);
  });

  it("reads your own server's canary in the root image, as `canary status` does (#784)", async () => {
    const base = ownPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, edge: "caddy" },
      scaling: { canary: { enabled: true } },
    });
    const deps = await createTestPhaseDeps();
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      own: { host: SERVER_IPV4, port: 22, user: "ops", agent: true },
    }));
    const commands: string[] = [];
    const remote = (host: string): RemoteExec => ({
      host,
      run: async (command) => {
        commands.push(command);
        const probe = command.includes("# opscrew-host: privilege");
        return { exitCode: 0, stdout: probe ? "docker\n" : output(OLD, ""), stderr: "" };
      },
    });
    const report = await promotionStatusReport(deps, plan, { remote });
    expect(report.lines.join()).not.toContain("could not read the canary");
    expect(commands.at(-1)).toMatch(/^docker run --rm -i --privileged /);
    expect(commands.at(-1)).toContain(IMAGES.caddy.ref);
  });
});
