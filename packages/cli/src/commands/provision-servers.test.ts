import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  allocateNetwork,
  type LaterPlan,
  type NotChecked,
  type ProvisionResult,
  type RunProvisionOptions,
} from "@opscrew/agents";
import { mailPlan, testKeyMaker, testPlan } from "@opscrew/agents/testing";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { resolveProjectPaths } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { CliContext } from "../context";
import { withServices } from "../deps";
import { writeProjectPlan } from "../ui/__fixtures__/deploy";
import { projectContext, run, type TempProject, tempProject } from "../ui/__fixtures__/harness";
import { resultLine } from "../ui/events/result";
import { type InfraFlags, runInfraCommand } from "./provision";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

/** The deployed app with Postgres (`db`) moved to the Hetzner server `data`, switched there. */
function switchedPlan(): DeployPlan {
  const base = testPlan({ deployed: true, userSecret: false });
  const split = {
    ...base,
    servers: [
      {
        name: "data",
        target: {
          provider: "hetzner" as const,
          mode: "vps-compose" as const,
          location: "nbg1",
          serverType: "cx23",
          backups: true,
        },
      },
    ],
    services: base.services.map((s) => (s.name === "db" ? { ...s, server: "data" } : s)),
  };
  const { network } = allocateNetwork(split, {}, testKeyMaker());
  return DeployPlanSchema.parse({
    ...split,
    network,
    move: { service: "db", from: "app", to: "data", step: "switched", copy: "dump" },
  });
}

async function setup(plan: DeployPlan) {
  project = await tempProject();
  const planFile = await writeProjectPlan(project, plan);
  return { ctx: projectContext(project), planFile, root: project.root };
}

/**
 * The deploy user's shell on the app's server, where the old copy of `db` stays: the app's
 * settings (the new copy's address is not in them, so nothing points at the old one) and every
 * other command succeeding, each recorded.
 */
function oldServerShell() {
  const commands: string[] = [];
  const remote = (host: string): RemoteExec => ({
    host,
    run: async (command) => {
      commands.push(command);
      return { exitCode: 0, stdout: command.startsWith("cat ") ? "PORT=3000\n" : "", stderr: "" };
    },
  });
  return { remote, commands };
}

/** The switched plan with the old server's shell and the database's generated password. */
async function switched() {
  const s = await setup(switchedPlan());
  const paths = resolveProjectPaths(s.root, { env: s.ctx.env });
  await mkdir(paths.projectHomeDir, { recursive: true });
  await writeFile(
    path.join(paths.projectHomeDir, "generated_values.json"),
    JSON.stringify({ dbPassword: randomBytes(12).toString("hex") }),
  );
  const shell = oldServerShell();
  withServices(s.ctx, { provision: { remote: shell.remote } });
  return { ...s, paths, shell };
}

describe("opscrew provision --finish-move in a script", () => {
  it("deletes the old copy with --confirm <service> and clears the move", async () => {
    const { ctx, paths, shell } = await switched();
    expect(await run(ctx, "provision", "--finish-move", "--confirm", "db"), ctx.errors).toBe(0);
    expect(ctx.output).toContain("(confirmed with --confirm db)");
    expect(shell.commands.at(-1)).toMatch(/docker rm -f .* -rf \/d\/db$/);
    const plan = await readArtifact("plan", paths.files.plan);
    expect(plan.move).toBeUndefined();
    expect(plan.deployment.placement).toEqual({ db: "data" });
    const approvals = (await readFile(paths.files.approvals, "utf8")).trim().split("\n");
    expect(approvals.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        kind: "remote-exec",
        approved: true,
        approver: "--approve and --confirm flags",
        allowDestroy: true,
      }),
    );
  });

  it("deletes nothing without --confirm", async () => {
    const { ctx, planFile, shell } = await switched();
    const before = await readFile(planFile, "utf8");
    expect(await run(ctx, "provision", "--finish-move")).toBe(1);
    expect(ctx.errors).toContain("add --confirm db");
    expect(shell.commands.some((command) => command.includes("rm -f"))).toBe(false);
    expect(await readFile(planFile, "utf8")).toBe(before);
  });
});

describe("opscrew provision --server-lost in a script", () => {
  /** The deployed app, with the login of the user's own server `old` that is out of its plan. */
  async function lost(plan = testPlan({ deployed: true, userSecret: false })) {
    const s = await setup(plan);
    const paths = resolveProjectPaths(s.root, { env: s.ctx.env });
    const file = path.join(paths.stateDir, "server.json");
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        servers: { old: { ipv4: "203.0.113.40" } },
        ownServers: { old: { host: "203.0.113.40", port: 22, user: "root", agent: true } },
      }),
    );
    withServices(s.ctx, {
      retarget: {
        lostProbe: {
          port: async (host) => (host === "github.com" ? "open" : "silent"),
          web: async () => ({ kind: "silent" }),
        },
        sleep: async () => undefined,
      },
    });
    return { ...s, record: async () => JSON.parse(await readFile(file, "utf8")) };
  }

  it("shows what is given up, and forgets the server with its hash and its name", async () => {
    const { ctx, record } = await lost();
    expect(await run(ctx, "provision", "--server-lost", "old")).toBe(1);
    expect(ctx.output).toContain("Server old is given up");
    expect((await record()).ownServers.old).toBeDefined();
    const hash = /--approve ([0-9a-f]{64})/.exec(ctx.errors)?.[1] ?? "";
    expect(hash).not.toBe("");
    const approved = ["--approve", hash, "--confirm", "old"];
    expect(await run(ctx, "provision", "--server-lost", "old", ...approved), ctx.errors).toBe(0);
    expect(ctx.output).toContain("run `opscrew provision` to take that server out");
    expect((await record()).ownServers).toBeUndefined();
  });

  it("refuses in a terminal without the Steam login its next run needs, and forgets nothing (#636)", async () => {
    const base = testPlan({ deployed: true, userSecret: false });
    const { record, root } = await lost(
      DeployPlanSchema.parse({
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "arma3server" } },
      }),
    );
    if (project === undefined) throw new Error("No project.");
    const terminal = projectContext(project, { interactive: true });
    const paths = resolveProjectPaths(root, { env: terminal.env });
    const before = await record();
    expect(await run(terminal, "provision", "--server-lost", "old")).toBe(2);
    expect(terminal.errors).toContain("arma3server needs a Steam login");
    expect(terminal.errors).toContain("Nothing was changed.");
    expect(terminal.output).not.toContain("Server old is given up");
    expect(await record()).toEqual(before);
    await expect(readFile(paths.files.approvals, "utf8")).rejects.toThrow("ENOENT");
  });

  it("refuses in a terminal when the Buildpacks builder dropped the app's version, and forgets nothing", async () => {
    const base = testPlan({ deployed: true, userSecret: false });
    const { record } = await lost(
      DeployPlanSchema.parse({
        ...base,
        app: {
          ...base.app,
          build: {
            builder: "buildpacks",
            chosen: "auto",
            reason: "test",
            runtime: { language: "go", version: "1.25" },
            probe: "bash",
          },
        },
      }),
    );
    if (project === undefined) throw new Error("No project.");
    const terminal = projectContext(project, { interactive: true });
    const before = await record();
    expect(await run(terminal, "provision", "--server-lost", "old")).not.toBe(0);
    expect(terminal.errors).toContain("Go 1.25");
    expect(terminal.errors).toContain("Nothing was changed.");
    expect(terminal.output).not.toContain("Server old is given up");
    expect(await record()).toEqual(before);
  });

  it("refuses flags that say something else", async () => {
    const { ctx, record } = await lost();
    expect(await run(ctx, "provision", "--server-lost", "old", "--plan-only")).toBe(2);
    expect(await run(ctx, "provision", "--server-lost", "old", "--finish-move")).toBe(2);
    expect(await run(ctx, "provision", "--confirm-off", "old")).toBe(2);
    expect(ctx.errors).toContain("--confirm-off goes only with --server-lost");
    expect((await record()).ownServers.old).toBeDefined();
  });
});

describe("opscrew provision --allow-downtime in a script", () => {
  it("approves a move's window, and still refuses a deletion or a plan --approve does not name", async () => {
    const { ctx } = await setup(switchedPlan());
    const hash = "a".repeat(64);
    const decisions: Record<string, boolean> = {};
    await runInfraCommand(
      ctx,
      "provision",
      { approve: [hash], allowDowntime: true },
      async (deps) => {
        const ask = async (name: string, request: ApprovalRequest) => {
          decisions[name] = (await deps.approvals.request(request)).approved;
        };
        await ask("window", {
          kind: "remote-exec",
          title: "Maintenance window: stop shop and move db from the app's server to server data",
          details: "…",
        });
        await ask("deletion", {
          kind: "iac-apply",
          title: "Delete server data",
          details: "…",
          planHash: hash,
          allowDestroy: true,
          confirmPhrase: "shop-data",
        });
        await ask("other plan", {
          kind: "iac-apply",
          title: "Apply the plan",
          details: "…",
          planHash: "b".repeat(64),
        });
        await ask("named plan", {
          kind: "iac-apply",
          title: "Apply",
          details: "…",
          planHash: hash,
        });
        return { applied: false, outputs: {} };
      },
    );
    expect(decisions).toEqual({
      window: true,
      deletion: false,
      "other plan": false,
      "named plan": true,
    });
    expect(ctx.output).toContain("(allowed with --allow-downtime)");
  });
});

describe("opscrew provision --finish-move", () => {
  it("only deletes a moved service's old copy: without a move there is nothing to delete", async () => {
    const { ctx } = await setup(testPlan({ deployed: true, userSecret: false }));
    expect(await run(ctx, "provision", "--finish-move")).toBe(1);
    expect(ctx.errors).toContain("No service is moving between the app's servers");
  });

  it("refuses --plan-only, --approve and --allow-downtime, which it has no use for", async () => {
    const { ctx } = await setup(switchedPlan());
    expect(await run(ctx, "provision", "--finish-move", "--plan-only")).toBe(2);
    expect(ctx.errors).toContain("so it does not go with --plan-only.");
    const hash = "a".repeat(64);
    expect(await run(ctx, "provision", "--finish-move", "--approve", hash)).toBe(2);
    expect(await run(ctx, "provision", "--finish-move", "--allow-downtime")).toBe(2);
  });

  it("checks --confirm against the moved service's name before anything runs", async () => {
    const { ctx, planFile } = await setup(switchedPlan());
    const before = await readFile(planFile, "utf8");
    expect(await run(ctx, "provision", "--finish-move", "--confirm", "shop")).toBe(1);
    expect(ctx.errors).toContain("--confirm shop does not match the moved service's name");
    expect(ctx.errors).toContain("opscrew provision --finish-move --confirm db");
    expect(await readFile(planFile, "utf8")).toBe(before);
  });

  it("documents --finish-move and --allow-downtime in its help", async () => {
    const { ctx } = await setup(switchedPlan());
    expect(await run(ctx, "provision", "--help")).toBe(0);
    expect(ctx.output).toContain("--finish-move");
    expect(ctx.output).toContain("--allow-downtime");
  });
});

describe("opscrew provision --confirm in a script, without --approve", () => {
  const LIFT = "1".repeat(64);
  const DELETION = "2".repeat(64);
  const lift: ApprovalRequest = {
    kind: "iac-apply",
    title: "Lift delete protection on shop-data",
    details: `update module.server_data.hcloud_server.this\nPlan hash: ${LIFT}`,
    planHash: LIFT,
  };
  const deletion: ApprovalRequest = {
    kind: "iac-apply",
    title: "Apply the infrastructure plan",
    details: "…",
    planHash: DELETION,
    allowDestroy: true,
    confirmPhrase: "shop-data",
  };

  /** The app without its extra server `data`, and the saved plan that deletes it. */
  async function removal() {
    const s = await setup(testPlan({ deployed: true, userSecret: false }));
    const paths = resolveProjectPaths(s.root, { env: s.ctx.env });
    await mkdir(paths.files.plansDir, { recursive: true });
    const deletes = (address: string, type: string) => ({
      address,
      type,
      name: "this",
      provider: "hcloud",
      action: "delete",
    });
    await writeFile(
      path.join(paths.files.plansDir, "2026-10-31T08-00-00-000Z.tfplan.json"),
      JSON.stringify({
        planHash: DELETION,
        target: { projectId: paths.projectId, environment: "prod" },
        planFile: path.join(paths.files.plansDir, "2026-10-31T08-00-00-000Z.tfplan"),
        dir: "infra",
        engine: { name: "tofu", version: "1.10.0", binary: "tofu" },
        createdAt: "2026-10-31T08:00:00.000Z",
        changes: [
          deletes("module.server_data.hcloud_server.this", "hcloud_server"),
          deletes("module.server_data.hcloud_firewall.this", "hcloud_firewall"),
        ],
        counts: { create: 0, update: 0, delete: 2, replace: 0 },
        hasDestroy: true,
        policy: [],
        planJson: {},
      }),
    );
    return { ...s, paths };
  }

  /** Runs provision with `flags` on a phase that asks for the lift and the deletion. */
  async function provision(ctx: CliContext, flags: InfraFlags) {
    const decisions: Record<string, boolean> = {};
    let options: RunProvisionOptions = {};
    await runInfraCommand(ctx, "provision", flags, async (deps, given) => {
      options = given;
      decisions.lift = (await deps.approvals.request(lift)).approved;
      decisions.deletion = (await deps.approvals.request(deletion)).approved;
      return { applied: false, outputs: {}, planHash: DELETION };
    });
    return { decisions, options };
  }

  it("lifts the protection its names cover, then only plans and prints the --approve command", async () => {
    const { ctx, paths } = await removal();
    const { decisions, options } = await provision(ctx, { confirm: ["shop-data"] });
    expect(options).toMatchObject({ planOnly: true, liftConfirmedBy: ["shop-data"] });
    // The names approve the lift; the deletion still needs its hash.
    expect(decisions).toEqual({ lift: true, deletion: false });
    // The lift is shown, its hash too, before it is granted.
    const shown = ctx.output.indexOf(`Plan hash: ${LIFT}`);
    expect(shown).toBeGreaterThan(-1);
    expect(ctx.output.indexOf("update module.server_data.hcloud_server.this")).toBeLessThan(shown);
    expect(
      ctx.output.indexOf(
        "Lift delete protection on shop-data (confirmed with --confirm shop-data)",
      ),
    ).toBeGreaterThan(shown);
    expect(ctx.output).toContain(`opscrew provision --approve ${DELETION} --confirm shop-data`);
    const approvals = (await readFile(paths.files.approvals, "utf8")).trim().split("\n");
    expect(approvals.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ planHash: LIFT, approved: true, approver: "--confirm flags" }),
    );
  });

  it("refuses the lift outside that run: with --approve, which runs without it, or with --plan-only", async () => {
    for (const flags of [
      { confirm: ["shop-data"], approve: [DELETION] },
      { confirm: ["shop-data"], planOnly: true },
    ]) {
      const { ctx } = await removal();
      const { decisions, options } = await provision(ctx, flags);
      expect(options.liftConfirmedBy).toBeUndefined();
      expect(decisions.lift).toBe(false);
      await project?.cleanup();
    }
  });

  it("leaves the lift to the prompt in a terminal", async () => {
    project = await tempProject();
    await writeProjectPlan(project, testPlan({ deployed: true, userSecret: false }));
    const ctx = projectContext(project, { interactive: true });
    let options: RunProvisionOptions = {};
    await runInfraCommand(ctx, "provision", { confirm: ["shop-data"] }, async (_deps, given) => {
      options = given;
      return { applied: false, outputs: {} };
    });
    expect(options.planOnly).toBeUndefined();
    expect(options.liftConfirmedBy).toBeUndefined();
  });
});

describe("opscrew provision --confirm for a mail server's DNS (103)", () => {
  it("takes the words of a record that isn't OpsCrew's, with its hash, and no other name", async () => {
    const close = setMailServerEnabledForTests(true);
    try {
      const base = testPlan({ domain: "mail.example.com", deployed: true });
      const { healthPath: _path, port: _port, ...app } = base.app;
      const { ctx } = await setup(
        DeployPlanSchema.parse({
          ...base,
          app: { ...app, name: "post", env: [], healthCheck: { kind: "process" } },
          services: [],
          codeChanges: [],
          deploy: { strategy: "recreate" },
          security: { ...base.security, httpAllowedFrom: "any" },
          dns: { ...base.dns, domain: "mail.example.com", zone: "example.com", proxied: false },
          mailServer: {
            runtime: "mailcow",
            hostname: "mail.example.com",
            domain: "example.com",
            timezone: "Europe/Berlin",
          },
        }),
      );
      const hash = "4".repeat(64);
      const ask = async (flags: InfraFlags) => {
        let approved: boolean | undefined;
        await runInfraCommand(ctx, "provision", flags, async (deps) => {
          const decision = await deps.approvals.request({
            kind: "iac-apply",
            title: "Replace the MX example.com record",
            details: "…",
            planHash: hash,
            allowDestroy: true,
            confirmPhrase: "MX example.com",
          });
          approved = decision.approved;
          return { applied: false, outputs: {} };
        });
        return approved;
      };
      expect(await ask({ approve: [hash], confirm: ["MX", "example.com"] })).toBe(true);
      expect(await ask({ approve: [hash], confirm: ["MX"] })).toBe(false);
      await expect(ask({ approve: [hash], confirm: ["MX", "example.net"] })).rejects.toMatchObject({
        error: { code: "APPROVAL_REFUSED" },
      });
    } finally {
      close();
    }
  });
});

describe("opscrew provision --plan-only with several servers", () => {
  it("prints each server's host plan hash in the --approve command", async () => {
    const { ctx, root } = await setup(switchedPlan());
    const paths = resolveProjectPaths(root, { env: ctx.env });
    const hashes = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];
    await mkdir(paths.files.plansDir, { recursive: true });
    // Two plans change something; the third is in place and needs no approval.
    for (const [i, hash] of hashes.entries()) {
      const state = i < 2 ? "change" : "ok";
      await writeFile(
        path.join(paths.files.plansDir, `host-${hash}.json`),
        JSON.stringify({ steps: [{ state }] }),
      );
    }
    await runInfraCommand(ctx, "provision", { planOnly: true }, async () => ({
      applied: false,
      outputs: {},
      serverHostPlanHashes: hashes,
    }));
    expect(ctx.output).toContain(`host plan for one of the app's servers:  ${hashes[0]}`);
    expect(ctx.output).toContain(`host plan for one of the app's servers:  ${hashes[1]}`);
    expect(ctx.output).not.toContain(hashes[2]);
    expect(ctx.output).toContain(`opscrew provision --approve ${hashes[0]} --approve ${hashes[1]}`);
  });

  it("ends with the plans that follow, from the result's data, after the hashes", async () => {
    const HOST = { plan: "the host plan for the new server", why: "It follows." };
    const RECORDS = { plan: "the records' plan", why: "It may.", when: "if the address changes" };
    const lastLine = async (later: LaterPlan[] | undefined, notChecked?: NotChecked[]) => {
      const { ctx } = await setup(testPlan({ userSecret: false }));
      await runInfraCommand(ctx, "provision", { planOnly: true }, async () => ({
        applied: false,
        outputs: {},
        dnsRecordsPlanHash: "1".repeat(64),
        ...(later === undefined ? {} : { later }),
        ...(notChecked === undefined ? {} : { notChecked }),
      }));
      const { output } = ctx;
      const result = resultLine(ctx, 0);
      await project?.cleanup();
      project = undefined;
      expect(output).toContain("1".repeat(64));
      expect(output.match(/More plans/g)?.length ?? 0).toBeLessThanOrEqual(1);
      return { line: output.trimEnd().split("\n").at(-1), result };
    };
    const certain = await lastLine([RECORDS, HOST]);
    expect(certain.line).toBe(
      "More plans follow after this one: the records' plan (if the address changes) and the host plan for the new server.",
    );
    expect(certain.result).toMatchObject({
      morePlans: [
        { plan: RECORDS.plan, certain: false, when: RECORDS.when },
        { plan: HOST.plan, certain: true },
      ],
    });
    expect((await lastLine([RECORDS])).line).toBe(
      "More plans may follow after this one: the records' plan (if the address changes).",
    );
    // What it couldn't look at may follow too: silence would read as "nothing more to approve".
    const unread = await lastLine(undefined, [
      { text: "The host plan for tuning (no answer)", plan: "the host plan for tuning" },
    ]);
    const when = "if there is something to change; it couldn't be checked";
    expect(unread.line).toBe(
      `More plans may follow after this one: the host plan for tuning (${when}).`,
    );
    expect(unread.result).toMatchObject({
      morePlans: [{ plan: "the host plan for tuning", certain: false, when }],
    });
    for (const none of [undefined, [{ noPlan: "a fixture", why: "Something else is left." }]]) {
      const { line, result } = await lastLine(none);
      expect(line).not.toContain("More plans");
      expect(result).not.toHaveProperty("morePlans");
    }
  });

  it("keeps the plans that follow for a script also when the run shows none", async () => {
    const run = async (result: Pick<ProvisionResult, "later" | "notChecked">) => {
      const { ctx } = await setup(testPlan({ userSecret: false }));
      await runInfraCommand(ctx, "provision", { planOnly: true }, async () => ({
        applied: false,
        outputs: {},
        ...result,
      }));
      const { output } = ctx;
      const line = resultLine(ctx, 0);
      await project?.cleanup();
      project = undefined;
      expect(output).not.toContain("More plans");
      return line;
    };
    const tuning = {
      text: "The host plan for tuning (no answer)",
      plan: "the host plan for tuning",
    };
    expect(await run({ notChecked: [tuning] })).toMatchObject({
      morePlans: [
        {
          plan: tuning.plan,
          certain: false,
          when: "if there is something to change; it couldn't be checked",
        },
      ],
    });
    const alloy = { plan: "the host plan for Alloy", why: "It follows the deploy." };
    expect(await run({ later: [alloy] })).toMatchObject({
      morePlans: [{ plan: alloy.plan, certain: true }],
    });
    expect(await run({})).not.toHaveProperty("morePlans");
  });

  it("names the plans only a message named before: the uptime report's, the records' and the logins'", async () => {
    const { ctx, root } = await setup(switchedPlan());
    const paths = resolveProjectPaths(root, { env: ctx.env });
    const [logins, records, report] = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];
    await mkdir(paths.files.plansDir, { recursive: true });
    await writeFile(
      path.join(paths.files.plansDir, `host-${report}.json`),
      JSON.stringify({ steps: [{ state: "change" }] }),
    );
    await runInfraCommand(ctx, "provision", { planOnly: true }, async () => ({
      applied: false,
      outputs: {},
      postgresLoginsPlanHash: logins,
      dnsRecordsPlanHash: records,
      uptimeReportPlanHash: report,
    }));
    expect(ctx.output).not.toContain("Nothing to apply");
    for (const hash of [logins, records, report]) {
      expect(ctx.output).toContain(`--approve ${hash}`);
    }
  });

  it("doesn't say that everything matches when a plan can't be made or checked yet", async () => {
    const { ctx } = await setup(switchedPlan());
    const later = "The private network's host plans follow once every server exists.";
    await runInfraCommand(ctx, "provision", { planOnly: true }, async () => ({
      applied: false,
      outputs: {},
      later: [{ plan: "the host plans of the private network", why: later }],
    }));
    expect(ctx.output).toContain(later);
    expect(ctx.output).not.toContain("already match");
  });
});

describe("opscrew provision --approve <hash> --confirm <app> in a script", () => {
  const INSTALL = "3".repeat(64);
  const repair: ApprovalRequest = {
    kind: "remote-exec",
    title: "Install the new Hetzner Cloud server shop again",
    details:
      "The server at 203.0.113.10 did not finish its first-boot setup: the package install failed.",
    planHash: INSTALL,
    allowDestroy: true,
    confirmPhrase: "shop",
  };

  it("approves a new server's install by its hash and the app's name, and by nothing less", async () => {
    for (const confirm of [["shop"], []]) {
      const { ctx } = await setup(testPlan({ userSecret: false }));
      let options: RunProvisionOptions = {};
      let approved: boolean | undefined;
      const flags = { approve: [INSTALL], confirm };
      await runInfraCommand(ctx, "provision", flags, async (deps, given) => {
        options = given;
        approved = (await deps.approvals.request(repair)).approved;
        return { applied: false, outputs: {} };
      });
      expect(options.planOnly).toBeUndefined();
      expect(approved).toBe(confirm.length > 0);
      expect(ctx.output).toContain(
        confirm.length > 0
          ? `✓ ${repair.title} (confirmed with --confirm shop)`
          : "the package install failed",
      );
      await project?.cleanup();
      project = undefined;
    }
  });
});

describe("opscrew provision's last words for a mail server (103)", () => {
  const MAILCOW = "5".repeat(64);
  const RECORDS = "6".repeat(64);
  const DONE = {
    dns: true,
    applied: { mailcow: false, dns: false },
    later: [] as LaterPlan[],
    replaces: [] as { record: string; hash: string }[],
  };

  /** What `opscrew provision` prints after a run of the mail server that returned `result`. */
  async function said(
    flags: InfraFlags,
    result: Partial<ProvisionResult>,
    cloud = false,
  ): Promise<string> {
    const { ctx, root } = await setup(mailPlan({ cloud }));
    const { plansDir } = resolveProjectPaths(root, { env: ctx.env }).files;
    await mkdir(plansDir, { recursive: true });
    for (const hash of result.serverHostPlanHashes ?? []) {
      const steps = [{ id: "mailcow-install", state: "change" }];
      await writeFile(path.join(plansDir, `host-${hash}.json`), JSON.stringify({ steps }));
    }
    await runInfraCommand(ctx, "provision", flags, async () => ({
      applied: false,
      outputs: {},
      mailServer: DONE,
      ...result,
    }));
    for (const word of ["GitHub", "pull request", "deploy run"]) {
      expect(ctx.output).not.toContain(word);
    }
    await project?.cleanup();
    project = undefined;
    return ctx.output;
  }

  it("sends the user to verify, secure and snapshots, not to a deploy", async () => {
    const own = await said({}, {});
    const cloud = await said({}, { applied: true, outputs: { server_ipv4: "203.0.113.10" } }, true);
    for (const text of [own, cloud]) {
      for (const command of ["verify", "secure", "snapshot"]) {
        expect(text).toContain(`\`opscrew ${command}\``);
      }
    }
    expect(cloud).toContain("Created or updated the server at 203.0.113.10.");
  });

  it("lists mailcow's and the records' plans with --plan-only", async () => {
    const text = await said(
      { planOnly: true },
      { serverHostPlanHashes: [MAILCOW], mailDnsPlanHash: RECORDS },
    );
    expect(text).toMatch(new RegExp(`host plan for mailcow: +${MAILCOW}`));
    expect(text).toContain(`opscrew provision --approve ${MAILCOW} --approve ${RECORDS}`);
  });

  it("says with --plan-only what is left when there is no plan to approve", async () => {
    const text = await said({ planOnly: true }, {});
    expect(text).toContain("Nothing to apply: the server, mailcow and the mail DNS records");
    const later = "The host plan that installs mailcow follows.";
    const mail = { ...DONE, later: [{ plan: "the host plan that installs mailcow", why: later }] };
    const waiting = await said({ planOnly: true }, { mailServer: mail });
    expect(waiting).toContain(`Nothing to approve yet. ${later}`);
    expect(waiting).not.toContain("already match");
    const replaces = [{ record: "MX example.com", hash: RECORDS }];
    expect(await said({ planOnly: true }, { mailServer: { ...DONE, replaces } })).toContain(
      `opscrew provision --approve ${RECORDS} --confirm MX --confirm example.com`,
    );
  });
});
