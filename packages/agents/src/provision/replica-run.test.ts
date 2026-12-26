/**
 * `opscrew provision` with a PostgreSQL standby (057, design 4.): the run fills the slot's cap into
 * the plan, says what the standby brings in its output and its infrastructure approval, and, until
 * the deploy turned replication on, waits for it instead of copying.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import {
  type ApplyOptions,
  type ApplyResult,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { allocateNetwork } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { recordGeneratedEntries } from "../shared/app-secrets";
import {
  createProject,
  createTestPhaseDeps,
  ED25519,
  FakeEngine,
  FakeGitHub,
  fakeSharedCloudflare,
  freshFacts,
  ownRunner,
  readyRemote,
  ScriptedApprovalHandler,
  ScriptedRunner,
  SERVER_IPV4,
  SERVER_IPV6,
  testKeyMaker,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { laterTexts } from "./more-plans";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

const HCLOUD = fakeSecret("hcloud-token");

/** The split plan with `db`'s standby on a second extra Hetzner server, `standby`. */
function standbyPlan(): { plan: DeployPlan; privateKeys: Record<string, string> } {
  const split = splitPlan();
  const base: Omit<DeployPlan, "network"> = {
    ...split,
    servers: [
      ...(split.servers ?? []),
      {
        name: "standby",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cx23",
          backups: false,
        },
      },
    ],
    services: split.services.map((s) =>
      s.name === "db" ? { ...s, replica: { server: "standby" } } : s,
    ),
  };
  const { network, privateKeys } = allocateNetwork(base, {}, testKeyMaker("standby"));
  return { plan: withNetwork(base, network), privateKeys };
}

/** Real git, and `ssh-keyscan` answering with {@link ED25519}. */
function keyscanRunner(): ScriptedRunner {
  const own = ownRunner();
  return new ScriptedRunner(async (command, args, options) => {
    if (command === "ssh-keyscan" && !args.includes("-p")) {
      return {
        exitCode: 0,
        stdout: `${args[args.length - 1]} ssh-ed25519 ${ED25519}\n`,
        stderr: "",
      };
    }
    return own.run(command, args, options);
  });
}

async function setup() {
  const { plan, privateKeys } = standbyPlan();
  const project = await createProject(plan);
  await writeFile(join(project.root, "production.env"), "STRIPE_SECRET_KEY=kept\n");
  const engine = new FakeEngine({
    outputs: {
      server_ipv4: SERVER_IPV4,
      server_ipv6: SERVER_IPV6,
      server_id: "4711",
      server_name: "shop",
      url: `http://${SERVER_IPV4}`,
      extra_servers: {
        data: { ipv4: "203.0.113.30", ipv6: "2001:db8::30", id: "4712", name: "shop-data" },
        standby: { ipv4: "203.0.113.31", ipv6: "2001:db8::31", id: "4713", name: "shop-standby" },
      },
    },
  });
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: HCLOUD,
      OPSCREW_APP_ENV_FILE: "production.env",
    },
    runner: keyscanRunner(),
    approvalHandler: handler,
  });
  deps.redactor.addLiteral(HCLOUD, "HCLOUD_TOKEN");
  await recordGeneratedEntries(deps, "network", privateKeys);
  const remotes: string[] = [];
  const services: ProvisionServices = {
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github: new FakeGitHub(),
    tcpConnect: async () => true,
    remote: (host): RemoteExec => {
      const remote = readyRemote(host);
      return {
        host,
        run: async (command, options) => {
          remotes.push(`${host}: ${options?.input ?? command}`);
          return remote.run(command, options);
        },
      };
    },
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
    serverHost: {
      inspect: async () => freshFacts({ user: "deploy", privilege: "docker" }),
      async apply(
        _remote: RemoteExec,
        hostPlan: HostPlan,
        options: ApplyOptions,
      ): Promise<ApplyResult> {
        if (options.approvedHash !== hostPlanHash(hostPlan)) throw new Error("hash mismatch");
        return { applied: [], skipped: hostPlan.steps.map((s) => s.id) };
      },
    },
    otherApps: { inspect: noOtherApps },
  };
  return { ...project, deps, handler, services, remotes };
}

describe.skipIf(!findExecutable("git"))("runProvision with a PostgreSQL standby", () => {
  it("with --plan-only shows the cap it computes and doesn't write it into opscrew/plan.yaml", async () => {
    const s = await setup();
    const result = await runProvision(s.deps, { services: s.services, planOnly: true });
    // The standby's copy has approvals of its own later: the run doesn't pass for a finished one.
    expect(laterTexts(result.later)).toContain(
      "The standby of db still has to be copied or removed, which has approvals of its own.",
    );

    const db = (await readArtifact("plan", s.deps.paths.files.plan)).services.find(
      (service) => service.name === "db",
    );
    expect(db?.replica).toEqual({ server: "standby" });
    const cap =
      "db's replica.maxSlotWalKeepGb is 8 in this plan: the primary keeps at most 8 GB of changes for a standby that fell behind (the smaller of 10 GB and 20 % of server data's 40 GB disk). --plan-only changes nothing, so the run that applies writes it into opscrew/plan.yaml.";
    expect(s.deps.reporter.text()).toContain(cap);
    expect(s.deps.reporter.text()).not.toContain("OpsCrew set db's replica.maxSlotWalKeepGb");
  });

  it("fills the cap into the plan, says so in its output and approval, and waits for the deploy", async () => {
    const s = await setup();
    await runProvision(s.deps, { services: s.services });

    const after = await readArtifact("plan", s.deps.paths.files.plan);
    const db = after.services.find((service) => service.name === "db");
    // cx23's 40 GB disk: 20 % is 8.
    expect(db?.replica).toEqual({ server: "standby", maxSlotWalKeepGb: 8 });
    expect(DeployPlanSchema.safeParse(after).success).toBe(true);
    expect(after.deployment.replicas).toBeUndefined();

    const text = s.deps.reporter.text();
    const cap =
      "OpsCrew set db's replica.maxSlotWalKeepGb to 8 in opscrew/plan.yaml: the primary keeps at most 8 GB of changes for a standby that fell behind (the smaller of 10 GB and 20 % of server data's 40 GB disk).";
    const empty =
      "After the first deploy, `opscrew provision` copies db to server standby once you approve it: the database is new, so the first copy is empty.";
    expect(text).toContain(cap);
    expect(text).toContain(empty);
    const infra = s.handler.requests.find((r) => r.kind === "iac-apply");
    expect(infra?.details).toContain(cap);
    expect(infra?.details).toContain(empty);

    // The rendered command takes the cap.
    const compose = await readFile(
      join(s.root, "opscrew/runtime/servers/standby/compose.yaml"),
      "utf8",
    );
    expect(compose).toContain("max_slot_wal_keep_size=8GB");

    // No copy before the deploy: the look at the primary only, no approval asked for it.
    expect(s.handler.requests.some((r) => r.kind === "remote-exec")).toBe(false);
    expect(s.remotes.filter((line) => line.includes("current_setting('hba_file')"))).toHaveLength(
      1,
    );
    expect(text).toContain(
      "The standby of db on server standby gets its copy once the deploy has turned replication on for db on server data",
    );
  });
});
