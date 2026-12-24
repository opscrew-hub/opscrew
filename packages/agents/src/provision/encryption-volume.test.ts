/**
 * An encrypted app's data on a cloud volume (feature 081), in whole `opscrew provision` runs
 * (#536): the infrastructure's plan deletes the volume once encryption is off, so the data is moved
 * out before that plan is even made, and no plan deletes the volume while the server still has the
 * app's container.
 */
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import type { ApprovalRequest, IacApproval, RemoteExec, ResourceChange } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  fakeSharedCloudflare,
  planJsonFor,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

const PLAIN = "/srv/data/shop/db";
const INSIDE = "/srv/crypt/shop/data/db";

const DELETED: ResourceChange[] = [
  ["hcloud_volume_attachment", "this"],
  ["hcloud_volume", "this"],
].map(([type, name]) => ({
  address: `module.volume_app.${type}.${name}`,
  type: type as string,
  name: name as string,
  provider: "registry.opentofu.org/hetznercloud/hcloud",
  action: "delete" as const,
}));

/** A fake engine that records its plans and applies in `events`, beside the server's scripts. */
class EventEngine extends FakeEngine {
  constructor(
    readonly events: string[],
    scenario: ConstructorParameters<typeof FakeEngine>[0],
  ) {
    super(scenario);
  }
  override async plan(...args: Parameters<FakeEngine["plan"]>) {
    this.events.push("plan");
    return super.plan(...args);
  }
  override async apply(dir: string, planFile: string, approval: IacApproval) {
    this.events.push("apply");
    return super.apply(dir, planFile, approval);
  }
}

async function setup(
  o: {
    encrypted?: boolean;
    /** The server can't be asked about its container. */
    silent?: boolean;
    /** Only an empty folder of a set-up that never finished is there. */
    leftFolder?: boolean;
    answer?: (request: ApprovalRequest) => boolean;
  } = {},
) {
  const base = testPlan({ postgres: true, deployed: true, userSecret: false });
  const project = await createProject(
    o.encrypted === true
      ? DeployPlanSchema.parse({ ...base, dataEncryption: { backing: "file", sizeGb: 20 } })
      : base,
  );
  const events: string[] = [];
  const engine = new EventEngine(events, { changes: DELETED, planJson: planJsonFor() });
  const handler = new ScriptedApprovalHandler(o.answer ?? (() => true));
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  const state = { container: o.leftFolder !== true };
  const remote = (host: string): RemoteExec => {
    const ready = readyRemote(host);
    return {
      host,
      run: async (command, options) => {
        const text = `${command}\n${options?.input ?? ""}`;
        const says = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: "" });
        if (text.includes("printf 'present")) {
          if (o.silent === true) return says("", 255);
          return says(state.container || o.leftFolder === true ? "present\n" : "absent\n");
        }
        if (o.silent === true && text.includes("opscrew-host")) return says("", 255);
        if (/opscrew-host: privilege\b/.test(text)) return says("docker\n");
        if (text.includes("data-crypt.inspect")) {
          const yes = state.container ? "yes" : "no";
          return says(
            `backing=${state.container ? "volume" : ""}\nbackingPresent=${yes}\nmounted=${yes}\n`,
          );
        }
        if (text.includes("crypt-move-inventory-in")) return says("");
        if (text.includes("crypt-move-inventory-out")) {
          return says(`data\tdb\t${INSIDE}\t${PLAIN}\t4000000\nholds\t${INSIDE}\n`);
        }
        if (/opscrew-host: crypt-move-out\b(?!-)/.test(text)) {
          events.push("move out");
          state.container = false;
          return says("");
        }
        return ready.run(command, options);
      },
    };
  };
  const services: ProvisionServices = {
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github: new FakeGitHub(),
    tcpConnect: async () => true,
    remote,
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
  };
  return { deps, services, events, handler };
}

const isMoveOut = (request: ApprovalRequest) => request.confirmPhrase === "shop-encryption";

describe.skipIf(!findExecutable("git"))("an encrypted app's cloud volume (#536)", () => {
  it("is emptied into the server's disk before the plan that deletes it is made", async () => {
    const s = await setup();
    await runProvision(s.deps, { services: s.services });
    expect(s.events.slice(0, 2)).toEqual(["move out", "plan"]);
    expect(s.events).toContain("apply");
    expect(s.events.filter((event) => event === "move out")).toHaveLength(1);
    expect(s.handler.requests.filter(isMoveOut)).toHaveLength(1);
  });

  it("stays when the move out isn't approved: nothing is planned or applied", async () => {
    const s = await setup({ answer: (request) => !isMoveOut(request) });
    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(s.events).toEqual([]);
  });

  it("is never deleted while the server still has the app's container, or can't be asked", async () => {
    // The plan keeps encryption on, but in a file: the volume it no longer lists holds the data.
    for (const silent of [false, true]) {
      const s = await setup({ encrypted: true, silent });
      await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("shop-app-volume"),
      });
      expect(s.events).not.toContain("apply");
      expect(s.handler.requests.some((request) => request.kind === "iac-apply")).toBe(false);
    }
  });

  it("goes when all that is left on the server is an empty folder", async () => {
    const s = await setup({ leftFolder: true });
    await runProvision(s.deps, { services: s.services });
    expect(s.events).toEqual(["plan", "apply"]);
    expect(s.handler.requests.some(isMoveOut)).toBe(false);
  });

  it("is only named in a plan-only run, whose move out comes first", async () => {
    const s = await setup();
    await runProvision(s.deps, { services: s.services, planOnly: true });
    expect(s.events).not.toContain("apply");
    expect(s.events).not.toContain("move out");
    // It writes the rendered files, as every plan-only run does.
    expect(s.handler.requests.filter(({ kind }) => kind !== "repo-write")).toEqual([]);
    expect(s.deps.reporter.text()).toContain("shop-encryption");
  });
});
