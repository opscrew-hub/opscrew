import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyApproved, desiredFor } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { inspectLinuxGsm, planLinuxGsm } from "./linuxgsm";
import { planHost, planTeardown } from "./plan";
import { runAsOf, stepScripts } from "./steps";

const base = {
  app: "arma",
  enabled: true,
  serverScript: "armarserver",
  linuxgsmUrl:
    "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
  linuxgsmSha256: sha256Hex("bootstrap"),
} as const;

const nativeAgent = (actions: string[] = ["status"]) => ({
  script: "// deployed native agent\n",
  boundsJson: JSON.stringify({
    schemaVersion: 1,
    app: base.app,
    service: "opscrew-gamesrv-arma.service",
    environment: "prod",
    allowedActions: actions,
    console: "linuxgsm",
  }),
});

const unit = "opscrew-game-agent-arma.service";
const path = `/etc/systemd/system/${unit}`;
const dir = "/etc/opscrew/game-agent/arma";
const sudoers = "/etc/sudoers.d/opscrew-game-agent-arma";
const helpers = "/usr/local/libexec/opscrew-linuxgsm-";
const credentials = "/srv/apps/arma/game-agent.env";

function dataPayload(actions: string[]) {
  const agent = nativeAgent(actions);
  agent.boundsJson = JSON.stringify({
    ...JSON.parse(agent.boundsJson),
    worldDir: "world",
    backupLimits: { dir: "archives", maxCount: 3, minFreeDiskMb: 100 },
    updateLimits: { requireBackupFirst: true, minFreeDiskMb: 100, minIntervalSeconds: 600 },
    writableConfigs: [{ path: "settings.ini", allowedKeys: ["Motd"] }],
  });
  const plan = planLinuxGsm({ ...base, nativeAgent: agent });
  const step = plan.steps[1];
  if (!step) throw new Error("Missing agent");
  const files =
    stepScripts(plan, step)
      .payload?.trim()
      .split("\n")
      .map((line) => Buffer.from(line, "base64").toString()) ?? [];
  return {
    permissions: files.find((text) => text.includes("Defaults:deploy")),
    helper: files.find((text) => text.startsWith("#!/bin/sh")),
    bounds: sha256Hex(agent.boundsJson),
  };
}

describe("native LinuxGSM action agent (#381)", () => {
  it("limits file access to the fixed unprivileged data helper and grants update separately", () => {
    const { permissions, helper, bounds } = dataPayload(["world-backup", "config-edit"]);
    expect(permissions).toContain(`deploy ALL=(gamesrv-arma) NOPASSWD: ${helpers}data-arma ""`);
    expect(permissions).not.toMatch(/update|systemctl|send-|tail-|\*/);
    expect(helper).toContain("OPSCREW_GAME_DATA_ROOT=/srv/gamesrv/arma/serverfiles");
    expect(helper).toContain("OPSCREW_GAME_BACKUPS_ROOT=/srv/gamesrv/arma/game-backups");
    expect(helper).toContain(`OPSCREW_GAME_BOUNDS_SHA256=${bounds}`);
    expect(helper).toContain("/usr/bin/node /run/opscrew-game-agent-arma/agent.mjs --data");
    const update = dataPayload(["game-update"]);
    expect(update.permissions).toContain(`deploy ALL=(root) NOPASSWD: ${helpers}update-arma ""`);
    expect(update.permissions).not.toMatch(/data-|systemctl|send-|tail-|\*/);
  });

  it.skipIf(!BASH_AVAILABLE)(
    "never updates without a backup and enforces cooldown across invocations",
    () => {
      const { helper: update } = dataPayload(["game-update"]);
      if (!update) throw new Error("Missing update helper");
      const h = new ShellHarness();
      try {
        h.write("/var/lib/opscrew-game-agent/arma/.keep", "");
        h.stub(
          "runuser",
          `[ "$1" = -u ] && [ "$2" = gamesrv-arma ] || exit 91
case "$*" in
  *--backup-before-update)
    [ -e "$S/ready" ] || exit 1
    echo '{"ok":true,"backupId":"world-2026-01-01T12-00-00-000Z-0123456789ab","buildBefore":"sha256:${sha256Hex("before")}"}' ;;
  *--build-after-update)
    echo '{"ok":true,"buildAfter":"sha256:${sha256Hex("after")}"}' ;;
  *armarserver*update*) touch "$S/updated" ;;
  *) exit 92 ;;
esac`,
        );
        const script = update
          .replaceAll("/var/lib/opscrew-game-agent", h.posix("/var/lib/opscrew-game-agent"))
          .replaceAll("/usr/bin/systemctl", "systemctl")
          .replaceAll("/usr/sbin/runuser", "runuser")
          .replaceAll("/usr/bin/flock", "flock");
        h.stub("systemctl", 'if [ "$1" = show ]; then echo activating; fi');
        expect(h.run(script).status).not.toBe(0);
        expect(h.calls().some((line) => line.includes("--backup-before-update"))).toBe(false);
        h.stub("systemctl", 'if [ "$1" = show ]; then echo active; fi');
        expect(h.run(script).status).not.toBe(0);
        expect(h.exists("/state/updated")).toBe(false);
        expect(h.calls()).toContain("systemctl start opscrew-gamesrv-arma.service");
        h.write("/state/ready", "yes");
        h.clearCalls();
        const ok = h.run(script);
        expect(ok.status, ok.stderr).toBe(0);
        expect(ok.stdout).toContain("backupId");
        expect(ok.stdout).toContain("buildAfter");
        expect(h.exists("/state/updated")).toBe(true);
        const calls = h.calls().join("\n");
        expect(calls.indexOf("--backup-before-update")).toBeLessThan(calls.indexOf("armarserver"));
        expect(calls.indexOf("--build-after-update")).toBeLessThan(
          calls.indexOf("systemctl start"),
        );
        h.clearCalls();
        expect(h.run(script).status).not.toBe(0);
        expect(h.calls().some((line) => line.includes("--backup-before-update"))).toBe(false);
      } finally {
        h.dispose();
      }
    },
    120_000,
  );
  it("keeps native bounds in their own host plan and removes the agent before app teardown", async () => {
    const fake = new FakeHost();
    const desired = desiredFor(fake, { linuxGsm: true });
    await applyApproved(fake, planHost(await inspectHost(fake), desired, "provision"));
    const facts = await inspectHost(fake);
    facts.gameAgentBounds = { [desired.app]: sha256Hex("native bounds") };
    facts.nativeGameAgents = [desired.app];
    expect(
      planHost(facts, desired, "provision").steps.some((step) => step.id === "game-agent"),
    ).toBe(false);
    const removal = planTeardown(
      facts,
      {
        app: desired.app,
        projectId: desired.projectId,
        deleteData: false,
      },
      "destroy",
    );
    const agent = removal.steps.find((step) => step.id === "game-agent");
    expect(agent?.params).toMatchObject({ native: true, remove: true, app: desired.app });
    expect(removal.steps.findIndex((step) => step.id === "game-agent")).toBeLessThan(
      removal.steps.findIndex((step) => step.id === "app-dirs"),
    );
  });
  it("binds the service, script, and exact grants to approval and refuses unsupported actions", () => {
    const agent = nativeAgent();
    const plan = planLinuxGsm({ ...base, nativeAgent: agent });
    const step = plan.steps[1];
    expect(step?.id).toBe("game-agent");
    if (!step) throw new Error("Missing agent step");
    expect(runAsOf(step)).toBe("root");
    expect(step.params.allowedActions).toBe("status");
    expect(step.params.scriptSha256).toBe(sha256Hex(agent.script));
    expect(step.params.boundsSha256).toBe(sha256Hex(agent.boundsJson));
    expect(step.params.unitSha256).toMatch(/^[\da-f]{64}$/);
    expect(step.title).toContain(unit);
    expect(step.title).toContain("status");
    const tampered: Record<string, string>[] = [
      { script: "different" },
      { allowedActions: "start" },
      { unitSha256: sha256Hex("other") },
    ];
    for (const params of tampered) {
      expect(() => stepScripts(plan, { ...step, params: { ...step.params, ...params } })).toThrow();
    }
    expect(
      hostPlanHash(planLinuxGsm({ ...base, nativeAgent: { ...agent, script: "updated" } })),
    ).not.toBe(hostPlanHash(plan));
    expect(() => planLinuxGsm({ ...base, nativeAgent: nativeAgent(["game-update"]) })).toThrow();
    expect(() =>
      planLinuxGsm({
        ...base,
        nativeAgent: { ...agent, boundsJson: agent.boundsJson.replace("arma", "other") },
      }),
    ).toThrow();
  });

  it.skipIf(!BASH_AVAILABLE)(
    "installs, converges, changes grants and removes only the agent, including credentials",
    async () => {
      const h = new ShellHarness();
      try {
        const run = (script: string, input?: string) =>
          h.run(
            script.replace(/\/etc\/sudoers\.d|\/usr\/local\/libexec/g, (p) => h.posix(p)),
            input,
          );
        const inspect = () =>
          inspectLinuxGsm(
            {
              host: "localhost",
              run: async (command) => {
                const result = run(command);
                return { ...result, exitCode: result.status ?? 1, timedOut: false };
              },
            },
            base.app,
            base.serverScript,
          );
        h.write("/etc/systemd/system/opscrew-gamesrv-arma.service", "existing game");
        h.write("/etc/sudoers.d/.keep", "");
        h.write(credentials, "opaque\n");
        h.stub("apt-get", "exit 0");
        h.stub("id", "echo 42");
        h.stub("node", "exit 0");
        h.stub("visudo", "exit 0");
        h.stub(
          "runuser",
          'shift 3; case "$*" in */usr/bin/node*) [ -e "$S/node-ready" ]; exit $? ;; esac; exec "$@"',
        );
        h.stub(
          "stat",
          `case "$3" in
  */sudoers.d/*) echo 0:0:440 ;;
  */libexec/*|*/game-agent/arma) echo 0:0:755 ;;
  *) echo 0:0:644 ;;
esac`,
        );
        h.stub(
          "systemctl",
          `case "$1" in
  enable) touch "$S/enabled" ;;
  restart|start) touch "$S/active" ;;
  stop) rm -f "$S/active" ;;
  disable) rm -f "$S/active" "$S/enabled" ;;
  is-active) [ -f "$S/active" ] ;;
  is-enabled) [ -f "$S/enabled" ] ;;
  is-failed) exit 1 ;;
esac`,
        );
        const install = (actions: string[]) => {
          const plan = planLinuxGsm({ ...base, nativeAgent: nativeAgent(actions) });
          const step = plan.steps[1];
          if (!step) throw new Error("Missing agent");
          const scripts = stepScripts(plan, step);
          expect(run(scripts.check).stdout).toContain("state=change");
          if (!h.exists(path)) {
            expect(scripts.apply).toContain("process.versions.node");
            const oldNode = run(scripts.apply, scripts.payload);
            expect(oldNode.status).not.toBe(0);
            expect(oldNode.stderr).toContain("18.15");
            expect(h.exists(path)).toBe(false);
            h.write("/state/node-ready", "yes");
            // A truncated payload must leave no grant pointing at an older helper.
            h.write(
              sudoers,
              "# Managed by OpsCrew (feature 082, ADR 0043). Do not edit by hand.\n",
            );
            const partial = scripts.payload?.split("\n").slice(0, 4).join("\n");
            const interrupted = run(scripts.apply, `${partial}\n`);
            expect(interrupted.status).not.toBe(0);
            expect(h.exists(sudoers)).toBe(false);
          }
          const applied = run(scripts.apply, scripts.payload);
          expect(applied.status, applied.stderr).toBe(0);
          const verified = run(scripts.verify);
          expect(verified.status, verified.stderr).toBe(0);
          expect(run(scripts.check).stdout).toContain("state=in-place");
        };
        install(["status", "restart", "console-command", "console-stream"]);
        const service = h.read(path);
        expect(service).toContain("User=deploy");
        expect(service).toContain(`BindReadOnlyPaths=${dir}:/run/opscrew-game-agent-arma`);
        expect(service).toContain("ExecStart=/usr/bin/node /run/opscrew-game-agent-arma/agent.mjs");
        expect(service).toContain(`OPSCREW_GAME_CREDENTIALS_FILE=${credentials}`);
        expect(service).toContain("InaccessiblePaths=-/run/docker.sock");
        expect(service).not.toMatch(/EnvironmentFile|NoNewPrivileges=true|ListenStream|TOKEN=/);
        expect(h.read(`${dir}/agent.mjs`)).toBe(nativeAgent().script);
        expect(h.read(sudoers)).toContain(
          "/usr/bin/systemctl restart opscrew-gamesrv-arma.service",
        );
        expect(h.read(sudoers)).toContain(`${helpers}send-arma ""`);
        expect(h.read(sudoers)).toContain(`${helpers}tail-arma ""`);
        expect(h.read(`${helpers}tail-arma`)).toContain("capture-pane");
        expect(h.read(sudoers)).not.toMatch(/update|systemctl start |systemctl stop |\*/);
        install(["status"]);
        expect(h.read(sudoers)).toContain(
          "/usr/bin/systemctl is-active opscrew-gamesrv-arma.service",
        );
        expect(h.read(sudoers)).not.toMatch(/restart|send-|tail-|update/);
        expect(h.exists(`${helpers}send-arma`)).toBe(false);
        expect(h.exists(`${helpers}tail-arma`)).toBe(false);
        const current = await inspect();
        expect(planLinuxGsm({ ...base, nativeAgent: nativeAgent(), current }).steps[1]?.state).toBe(
          "in-place",
        );
        h.write(`${dir}/agent.mjs`, "// drift");
        expect(
          planLinuxGsm({ ...base, nativeAgent: nativeAgent(), current: await inspect() }).steps[1]
            ?.state,
        ).toBe("change");
        expect(h.read(credentials)).toBe("opaque\n");
        const disabled = planLinuxGsm({ ...base, current });
        const remove = disabled.steps[0];
        expect(remove?.params.remove).toBe(true);
        if (!remove) throw new Error("Missing removal step");
        const cleanup = stepScripts(disabled, remove);
        const result = run(cleanup.apply);
        expect(result.status, result.stderr).toBe(0);
        expect(run(cleanup.verify).status).toBe(0);
        expect(run(cleanup.check).stdout).toContain("state=in-place");
        for (const file of [path, sudoers, credentials, `${dir}/agent.mjs`, `${dir}/bounds.json`]) {
          expect(h.exists(file), file).toBe(false);
        }
        expect(h.read("/etc/systemd/system/opscrew-gamesrv-arma.service")).toBe("existing game");
        expect(h.calls().join("\n")).not.toMatch(
          /systemctl (start|stop|restart|disable|enable).*opscrew-gamesrv-/,
        );
      } finally {
        h.dispose();
      }
    },
    // Git Bash starts a process for every stub and coreutils call in each convergence pass.
    process.platform === "win32" ? 420_000 : 180_000,
  );
});
