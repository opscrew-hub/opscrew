import { readFile, stat } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { deviceConfigFile, loginFilePath, type VpnServices } from "@opscrew/agents";
import { firstAppLook, freshFacts, testKeyMaker, testPlan } from "@opscrew/agents/testing";
import {
  type ApplyOptions,
  type ApplyResult,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  RemoteExec,
} from "@opscrew/contracts";
import { resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { writeProjectPlan } from "../ui/__fixtures__/deploy";
import {
  auditText,
  projectContext,
  run,
  type TempProject,
  tempProject,
} from "../ui/__fixtures__/harness";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

/** The harness's clock. */
const NOW = new Date("2026-10-11T12:00:00.000Z");

/** Approves every request that reaches it and records it. */
class ApproveAll implements ApprovalHandler {
  readonly requests: ApprovalRequest[] = [];
  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    this.requests.push(request);
    return { approved: true, approver: "test", decidedAt: NOW.toISOString() };
  }
}

/**
 * A deployed single-server app (Postgres `db` next to it) with fake servers: the host adapter's
 * inspection and apply, the key maker and WireGuard's read. `approvals` replaces the CLI's own
 * handler (none: the `--approve <hash>` handler of a script).
 */
async function setup(options: { approvals?: ApprovalHandler; interactive?: boolean } = {}) {
  project = await tempProject();
  await writeProjectPlan(project, testPlan({ deployed: true, userSecret: false }));
  const paths = resolveProjectPaths(project.root, { env: project.env });
  const applies: { server: string; plan: HostPlan; options: ApplyOptions }[] = [];
  const keys = testKeyMaker("device");
  const vpn: VpnServices = {
    // The login becomes root through Docker (the privilege probe's answer); the fake host
    // adapter does the rest.
    remote: async (server): Promise<RemoteExec> => ({
      host: server,
      run: async () => ({ exitCode: 0, stdout: "docker\n", stderr: "" }),
    }),
    host: {
      inspect: async () => freshFacts({ user: "deploy", privilege: "docker" }),
      async apply(remote: RemoteExec, plan: HostPlan, o: ApplyOptions): Promise<ApplyResult> {
        if (o.approvedHash !== hostPlanHash(plan)) throw new Error("host plan hash mismatch");
        applies.push({ server: remote.host, plan, options: o });
        return {
          applied: plan.steps.filter((s) => s.state === "change").map((s) => s.id),
          skipped: [],
        };
      },
    },
    keys,
    // Every device's last handshake on the app's server was 5 seconds ago.
    readWireGuard: async () =>
      keys.made.map((pair) => ({
        publicKey: pair.publicKey,
        latestHandshake: new Date(NOW.getTime() - 5_000),
        allowedIps: [],
      })),
    // No app from another repository on the server.
    otherApps: await firstAppLook(paths),
  };
  const ctx = projectContext(project, {
    interactive: options.interactive ?? false,
    services: {
      vpn,
      ...(options.approvals === undefined ? {} : { approvalHandler: options.approvals }),
    },
  });
  return { ctx, paths, applies, keys, project };
}

describe("opscrew vpn", () => {
  it("lists its commands, each with --app, --env and --approve", async () => {
    const { ctx } = await setup();
    expect(await run(ctx, "vpn", "--help")).toBe(0);
    for (const name of ["add", "remove", "list", "grant", "revoke", "mesh"]) {
      expect(ctx.output).toContain(name);
    }
    expect(await run(ctx, "vpn", "grant", "--help")).toBe(0);
    expect(ctx.output).toContain("--app <key>");
    expect(ctx.output).toContain("--env <name>");
    expect(ctx.output).toContain("--approve <hash>");
    expect(ctx.output).toContain("--yes-full-access");
    expect(ctx.output).toContain("--password-set");
    expect(ctx.output).toContain("--login-file");
  });

  it("adds a device, writes its configuration and draws it as a QR code without printing its key", async () => {
    const approvals = new ApproveAll();
    const { ctx, paths, applies, keys, project } = await setup({ approvals });
    expect(await run(ctx, "vpn", "add", "laptop", "--qr", "--this-computer"), ctx.errors).toBe(0);

    const plan = await readArtifact("plan", paths.files.plan);
    expect(plan.network?.devices.map((d) => d.name)).toEqual(["laptop"]);
    const device = plan.network?.devices[0]?.publicKey;
    const privateKey = keys.made.find((pair) => pair.publicKey === device)?.privateKey as string;
    const file = deviceConfigFile(paths, "laptop");
    expect(await readFile(file, "utf8")).toContain(`PrivateKey = ${privateKey}`);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(approvals.requests.map((r) => r.kind)).toEqual(["host-apply"]);
    expect(applies.map((a) => a.server)).toEqual(["app"]);
    // The QR code is drawn; the key itself is never printed, audited or written to the plan.
    expect(ctx.output).toContain("Scan it in the WireGuard app");
    expect(ctx.output).toMatch(/[▀▄█]{10}/);
    expect(`${ctx.output}${ctx.errors}`).not.toContain(privateKey);
    expect(await auditText(project)).not.toContain(privateKey);
    expect(await readFile(paths.files.plan, "utf8")).not.toContain(privateKey);
  });

  it("stops at the host plan in a script and applies it with --approve <hash>", async () => {
    const { ctx, applies } = await setup();
    expect(await run(ctx, "vpn", "add", "laptop")).toBe(1);
    const hash = /--approve ([0-9a-f]{64})/.exec(ctx.errors)?.[1];
    expect(hash, ctx.errors).toBeDefined();
    expect(ctx.errors).toContain(`opscrew vpn add laptop --approve ${hash}`);
    expect(applies).toEqual([]);

    expect(await run(ctx, "vpn", "add", "laptop", "--approve", hash as string)).toBe(0);
    expect(applies.map((a) => hostPlanHash(a.plan))).toEqual([hash]);
  });

  it("refuses an --approve value that is not a plan hash before anything runs", async () => {
    const { ctx, applies } = await setup();
    expect(await run(ctx, "vpn", "add", "laptop", "--approve", "abc")).toBe(2);
    expect(ctx.errors).toContain("64-character SHA-256 plan hash");
    expect(applies).toEqual([]);
  });

  it("lists the devices with their last handshake", async () => {
    const { ctx } = await setup({ approvals: new ApproveAll() });
    expect(await run(ctx, "vpn", "add", "laptop")).toBe(0);
    expect(await run(ctx, "vpn", "list")).toBe(0);
    expect(ctx.output).toMatch(/laptop \(10\.\d+\.\d+\.100\)/);
    expect(ctx.output).toContain("server app: up, last handshake 5 seconds ago");
  });

  it("prints a grant's password once, unredacted, and keeps it out of the audit log", async () => {
    const { ctx, project } = await setup({ approvals: new ApproveAll() });
    expect(await run(ctx, "vpn", "add", "laptop")).toBe(0);
    expect(await run(ctx, "vpn", "grant", "laptop", "db"), ctx.errors).toBe(0);
    expect(ctx.output).toMatch(/psql "postgresql:\/\/laptop@10\.\d+\.\d+\.\d+:5432\/app"/);
    const password = /Password: (\S+)/.exec(ctx.output)?.[1] as string;
    expect(password).toMatch(/^[A-Za-z0-9]{16,}$/);
    expect(ctx.output.split("Password: ")).toHaveLength(2);
    expect(ctx.output).toContain(`postgresql://laptop:${password}@`);
    expect(await auditText(project)).not.toContain(password);

    expect(await run(ctx, "vpn", "revoke", "laptop", "db"), ctx.errors).toBe(0);
    expect(await run(ctx, "vpn", "remove", "laptop"), ctx.errors).toBe(0);
  });

  it("writes the login to a file with --login-file and prints the agent's command, never the password", async () => {
    const { ctx, paths, project } = await setup({ approvals: new ApproveAll() });
    expect(await run(ctx, "vpn", "add", "laptop")).toBe(0);
    expect(await run(ctx, "vpn", "grant", "laptop", "db", "--login-file"), ctx.errors).toBe(0);
    const file = loginFilePath(paths, "laptop", "db");
    const text = await readFile(file, "utf8");
    const password = /^10\.\d+\.\d+\.\d+:5432:app:laptop:([A-Za-z0-9]{16,})\n$/.exec(text)?.[1];
    expect(password, "the file is libpq's password file").toBeDefined();
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(ctx.output).toMatch(
      /psql -w -d "postgresql:\/\/laptop@10\.\d+\.\d+\.\d+:5432\/app\?passfile=[^"]+"/,
    );
    expect(ctx.output).not.toContain("Password:");
    expect(`${ctx.output}${ctx.errors}${await auditText(project)}`).not.toContain(password);
  });

  it("lets a device open an admin page in a script with --password-set, printing no password", async () => {
    const { ctx, paths, applies } = await setup({ approvals: new ApproveAll() });
    const plan = await readArtifact("plan", paths.files.plan);
    await writeArtifact("plan", paths.files.plan, {
      ...plan,
      deploy: { ...plan.deploy, strategy: "recreate" },
      adminPorts: [{ name: "dashboard", port: 8080 }],
    });
    expect(await run(ctx, "vpn", "add", "laptop"), ctx.errors).toBe(0);
    expect(await run(ctx, "vpn", "grant", "laptop", "dashboard")).toBe(1);
    expect(ctx.errors).toContain("opscrew vpn grant laptop dashboard --password-set");
    expect(applies).toHaveLength(1);

    const args = ["vpn", "grant", "laptop", "dashboard"];
    expect(await run(ctx, ...args, "--password-set"), ctx.errors).toBe(0);
    expect(ctx.output).toMatch(/http:\/\/10\.\d+\.\d+\.1:8080/);
    expect(ctx.output).toContain("OpsCrew made no login for this page");
    expect(ctx.output).not.toContain("Password:");
    expect((await readArtifact("plan", paths.files.plan)).network?.grants).toEqual([
      { device: "laptop", service: "dashboard", access: "admin" },
    ]);

    expect(await run(ctx, "vpn", "revoke", "laptop", "dashboard"), ctx.errors).toBe(0);
    expect((await readArtifact("plan", paths.files.plan)).network?.grants).toEqual([]);
  });

  it("refuses grant in event mode before any change, naming the terminal command", async () => {
    const { ctx, applies, keys, project } = await setup({ approvals: new ApproveAll() });
    const chunks: string[] = [];
    withServices(ctx, {
      events: { input: new PassThrough(), output: { write: (text: string) => chunks.push(text) } },
    });
    const args = ["--ui", "events", "--ui-client", "opscrew-vscode"];
    expect(await run(ctx, ...args, "vpn", "grant", "laptop", "db", "--full")).toBe(1);
    expect(applies).toEqual([]);
    expect(keys.made).toEqual([]);
    expect(await auditText(project)).toBe("");
    expect(chunks.map((chunk) => JSON.parse(chunk)).at(-1)).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "INTERACTIVE_REQUIRED",
      message:
        "`opscrew vpn grant` shows the device's new password only once, and event mode never sends a new password to a client. Nothing was changed.",
      hint: "Run `opscrew vpn grant laptop db --full` in a terminal.",
    });
    // With a file, no password is shown: another reason.
    expect(await run(ctx, ...args, "vpn", "grant", "laptop", "db", "--login-file")).toBe(1);
    expect(chunks.map((chunk) => JSON.parse(chunk)).at(-1)).toMatchObject({
      message: expect.stringContaining("only for a person at a terminal"),
      hint: "Run `opscrew vpn grant laptop db --login-file` in a terminal.",
    });
    expect(ctx.output).toBe("");
  });

  it("refuses full access in a script without --yes-full-access", async () => {
    const { ctx } = await setup({ approvals: new ApproveAll() });
    expect(await run(ctx, "vpn", "add", "laptop")).toBe(0);
    expect(await run(ctx, "vpn", "grant", "laptop", "db", "--full")).toBe(1);
    expect(ctx.errors).toContain("--yes-full-access");
    expect(ctx.output).not.toContain("Password:");
  });

  it("configures a Headscale mesh via vpn mesh, prints policy/config, and never leaks the auth key", async () => {
    const authKey = fakeSecret("headscale-key");
    const approvals = new ApproveAll();
    const { ctx, paths, applies, project } = await setup({ approvals });
    ctx.env.OPSCREW_MESH_AUTHKEY = authKey;

    expect(await run(ctx, "vpn", "mesh", "--help")).toBe(0);
    const helpText = ctx.output.replace(/\s+/g, " ");
    expect(helpText).toContain("without saving plan.yaml or applying changes");
    expect(helpText).toContain("tag:opscrew-app-operator");
    expect(helpText).not.toContain("tag:opscrew-ops");

    expect(
      await run(
        ctx,
        "vpn",
        "mesh",
        "headscale",
        "--control-url",
        "https://headscale.example.com",
        "--policy",
        "--headscale-config",
      ),
      ctx.errors,
    ).toBe(0);

    expect(applies).toHaveLength(1);
    expect(applies[0]?.options.secrets?.tailscaleAuthKey).toBe(authKey);
    expect(ctx.output).toContain("Least-privilege mesh ACL policy");
    expect(ctx.output).not.toContain("autogroup:admin");
    expect(ctx.output).toContain("server_url: https://headscale.example.com");
    expect(ctx.output).toContain("ghcr.io/juanfont/headscale:v0.29.9");
    expect(`${ctx.output}${ctx.errors}`).not.toContain(authKey);
    expect(await auditText(project)).not.toContain(authKey);
    expect(await readFile(paths.files.plan, "utf8")).not.toContain(authKey);
  });
});
