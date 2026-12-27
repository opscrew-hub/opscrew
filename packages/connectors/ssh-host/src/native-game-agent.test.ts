import { readdirSync } from "node:fs";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyApproved, desiredFor } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { inspectLinuxGsm, planLinuxGsm } from "./linuxgsm";
import { nativeAgentFiles } from "./native-game-agent";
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
const runtime = "/run/opscrew-game-agent-arma";

it("doesn't wait for the game at boot when a start script may hold it up (#609)", () => {
  const unitOf = (startScript?: true) =>
    nativeAgentFiles(base.app, base.serverScript, {
      ...nativeAgent(),
      ...(startScript ? { startScript } : {}),
    }).unit;
  expect(unitOf()).toContain("After=network-online.target opscrew-gamesrv-arma.service\n");
  expect(unitOf(true)).toBe(
    unitOf().replace(
      "After=network-online.target opscrew-gamesrv-arma.service\n",
      "After=network-online.target\n",
    ),
  );
});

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
    agent,
    permissions: files.find((text) => /^deploy ALL=/m.test(text)),
    helper: files.find((text) => text.startsWith("#!/bin/sh")),
    bounds: sha256Hex(agent.boundsJson),
  };
}

function updateScript(h: ShellHarness) {
  const { helper: update, agent } = dataPayload(["game-update"]);
  if (!update) throw new Error("Missing update helper");
  h.write("/var/lib/opscrew-game-agent/arma/.keep", "");
  h.write(`${dir}/agent.mjs`, agent.script);
  h.write(`${dir}/bounds.json`, agent.boundsJson);
  h.write(`${runtime}/.keep`, "");
  h.stub("mountpoint", "exit 0");
  h.stub("stat", "echo 0:0:644:1");
  // The service manager launches the same fixed helper, independently of the caller.
  h.stub(
    "systemd-run",
    `while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
[ "$#" -eq 3 ] && [ "$2" = "${helpers}update-arma" ] && [ "$3" = --worker ] || exit 93
if [ -f "$S/disconnect" ]; then
  { /bin/sh "$S/../script.sh" --worker; echo "$?" > "$S/result"; } | :
else
  exec /bin/sh "$S/../script.sh" --worker
fi`,
  );
  h.stub(
    "runuser",
    `[ "$1" = -u ] && [ "$2" = gamesrv-arma ] || exit 91
case "$*" in
  *--backup-before-update)
    [ -e "$S/ready" ] || exit 1
    echo '{"ok":true,"backupId":"world-2026-01-01T12-00-00-000Z-0123456789ab","buildBefore":"sha256:${sha256Hex("before")}"}' ;;
  *--build-after-update)
    echo '{"ok":true,"buildAfter":"sha256:${sha256Hex("after")}"}' ;;
  *armarserver*update*)
    if [ -e "$S/terminate" ]; then kill -TERM "$PPID"; else touch "$S/updated"; fi ;;
  *) exit 92 ;;
esac`,
  );
  return update
    .replaceAll("/var/lib/opscrew-game-agent", h.posix("/var/lib/opscrew-game-agent"))
    .replaceAll("/usr/bin/systemd-run", "systemd-run")
    .replaceAll("/usr/bin/mountpoint", "mountpoint")
    .replaceAll("/usr/bin/install", "install")
    .replaceAll("/usr/bin/stat", "stat")
    .replaceAll("/usr/bin/systemctl", "systemctl")
    .replaceAll("/usr/sbin/runuser", "runuser")
    .replaceAll("/usr/bin/flock", "flock");
}

describe("native LinuxGSM action agent (#381)", () => {
  it("emits only the approved commands without overriding the host's sudo defaults (#386)", () => {
    const { permissions } = dataPayload(["status", "console-command", "game-update"]);
    expect(permissions?.trim().split("\n").slice(1)).toEqual([
      `deploy ALL=(root) NOPASSWD: ${helpers}update-arma ""`,
      `deploy ALL=(gamesrv-arma) NOPASSWD: ${helpers}send-arma ""`,
      "deploy ALL=(root) NOPASSWD: /usr/bin/systemctl is-active opscrew-gamesrv-arma.service",
    ]);
  });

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
    expect(update.permissions).not.toMatch(/data-|systemctl|systemd-run|--worker|send-|tail-|\*/);
  });

  it("isolates the update and pins both approved files across agent reinstalls", () => {
    const { helper, bounds } = dataPayload(["game-update"]);
    expect(helper).toContain(
      "/usr/bin/systemd-run --wait --pipe --collect --unit=opscrew-game-update-arma",
    );
    expect(helper).toContain("--property=TasksMax=512");
    expect(helper).toContain("--property=RuntimeMaxSec=135min");
    expect(helper).toContain("--property=TimeoutStopSec=6min");
    expect(helper).toContain(`--property=TemporaryFileSystem=${runtime}:`);
    for (const mode of ["--backup-before-update", "--build-after-update"]) {
      expect(helper).toContain(
        `OPSCREW_GAME_BOUNDS_FILE=${runtime}/bounds.json OPSCREW_GAME_BOUNDS_SHA256=${bounds} /usr/bin/node ${runtime}/agent.mjs ${mode}`,
      );
    }
    for (const action of ["stop", "start"]) {
      expect(helper).toContain(
        `/usr/bin/timeout -k 15s 5m /usr/bin/systemctl ${action} opscrew-gamesrv-arma.service`,
      );
    }
    expect(helper).not.toContain("$@");
  });

  it.skipIf(!BASH_AVAILABLE)(
    "rejects replaced agent files before stopping and keeps the approved snapshot after stopping",
    () => {
      const h = new ShellHarness();
      try {
        const script = updateScript(h);
        const { agent } = dataPayload(["game-update"]);
        h.write("/state/ready", "yes");
        h.stub(
          "systemctl",
          `case "$1" in
  show) echo active ;;
  stop) echo changed > "${h.posix(dir)}/bounds.json"; echo changed > "${h.posix(dir)}/agent.mjs" ;;
esac`,
        );
        for (const [file, original] of [
          ["agent.mjs", agent.script],
          ["bounds.json", agent.boundsJson],
        ] as const) {
          h.write(`${dir}/${file}`, "changed");
          expect(h.run(script).status).not.toBe(0);
          expect(h.calls()).not.toContain("systemctl stop opscrew-gamesrv-arma.service");
          h.write(`${dir}/${file}`, original);
        }
        const ok = h.run(script);
        expect(ok.status, ok.stderr).toBe(0);
        expect(h.read(`${runtime}/agent.mjs`)).toBe(agent.script);
        expect(h.read(`${runtime}/bounds.json`)).toBe(agent.boundsJson);
        expect(h.read(`${dir}/bounds.json`)).toContain("changed");
      } finally {
        h.dispose();
      }
    },
    120_000,
  );

  it.skipIf(!BASH_AVAILABLE).each(["active", "inactive"])(
    "handles TERM during an update of an initially %s game",
    (state) => {
      const h = new ShellHarness();
      try {
        const script = updateScript(h);
        h.write("/state/ready", "yes");
        h.write("/state/terminate", "yes");
        h.stub("systemctl", `if [ "$1" = show ]; then echo ${state}; fi`);
        expect(h.run(script).status).toBe(1);
        expect(h.calls().some((line) => line.includes("armarserver update"))).toBe(true);
        expect(h.calls().some((line) => line.includes("--build-after-update"))).toBe(false);
        expect(h.calls().filter((line) => /^systemctl (start|stop) /.test(line))).toEqual(
          state === "active"
            ? [
                "systemctl stop opscrew-gamesrv-arma.service",
                "systemctl start opscrew-gamesrv-arma.service",
              ]
            : [],
        );
      } finally {
        h.dispose();
      }
    },
    120_000,
  );

  it.skipIf(!BASH_AVAILABLE)(
    "finishes the update and restores the game even if the agent closes its output pipe",
    () => {
      const h = new ShellHarness();
      try {
        const script = updateScript(h);
        h.write("/state/ready", "yes");
        h.write("/state/disconnect", "yes");
        h.stub("systemctl", 'if [ "$1" = show ]; then echo active; fi');
        h.run(script);
        expect(h.read("/state/result")?.trim()).toBe("0");
        expect(h.exists("/state/updated")).toBe(true);
        expect(h.calls().some((line) => line.includes("--build-after-update"))).toBe(true);
        expect(h.calls()).toContain("systemctl start opscrew-gamesrv-arma.service");
      } finally {
        h.dispose();
      }
    },
    120_000,
  );

  it.skipIf(!BASH_AVAILABLE)(
    "never updates without a backup and enforces cooldown across invocations",
    () => {
      const h = new ShellHarness();
      try {
        const script = updateScript(h);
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
      { installationSha256: sha256Hex("previous sudo permissions") },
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
        h.stub(
          "visudo",
          `[ "$1" = -cf ] && [ -s "$2" ] && [ -f "$S/accept-policy" ] || exit 1
if grep -q '^Defaults' "$2"; then exit 1; fi`,
        );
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
        const install = async (actions: string[]) => {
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
            // A rejected drop-in must leave the unit unstarted and eligible for retry.
            const rejected = run(scripts.apply, scripts.payload);
            expect(rejected.status).not.toBe(0);
            expect(rejected.stderr).toContain("sudo permissions failed validation");
            expect(h.exists(sudoers)).toBe(false);
            expect(h.calls()).not.toContain(`systemctl start ${unit}`);
            const current = await inspect();
            expect(current.nativeAgentPresent).toBe(true);
            expect(current.nativeAgentSha256).toBeUndefined();
            const retry = planLinuxGsm({ ...base, nativeAgent: nativeAgent(actions), current });
            expect(retry.steps[1]?.state).toBe("change");
            h.write("/state/accept-policy", "yes");
          }
          const applied = run(scripts.apply, scripts.payload);
          expect(applied.status, applied.stderr).toBe(0);
          const verified = run(scripts.verify);
          expect(verified.status, verified.stderr).toBe(0);
          expect(run(scripts.check).stdout).toContain("state=in-place");
        };
        const actions = ["status", "restart", "console-command", "console-stream"];
        await install(actions);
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
        // Existing helpers used a bare session name where tmux expects a pane target.
        for (const kind of ["send", "tail"]) {
          const file = `${helpers}${kind}-arma`;
          const installed = h.read(file);
          if (!installed) throw new Error(`Missing ${kind} helper`);
          expect(installed).toContain('-t "=armarserver:"');
          h.write(file, installed.replaceAll('=armarserver:"', '=armarserver"'));
        }
        const upgrade = planLinuxGsm({
          ...base,
          nativeAgent: nativeAgent(actions),
          current: await inspect(),
        });
        expect(upgrade.steps[1]?.state).toBe("change");
        await install(actions);
        expect(h.read(`${helpers}tail-arma`)).toContain(
          'capture-pane -p -J -S -200 -t "=armarserver:"',
        );
        expect(h.read(`${helpers}send-arma`)).toContain('send-keys -t "=armarserver:" Enter');
        expect(h.read(sudoers)).not.toMatch(/update|systemctl start |systemctl stop |\*/);
        await install(["status"]);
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
        // Whether the installed agent has RCON, from its bounds: the setting, not the word.
        expect(current.nativeAgentRcon).toBeUndefined();
        const installedBounds = h.read(`${dir}/bounds.json`) ?? "";
        h.write(`${dir}/bounds.json`, '{"console":"rcon"}');
        expect((await inspect()).nativeAgentRcon).toBeUndefined();
        h.write(`${dir}/bounds.json`, '{\n  "rcon": {\n    "port": 19999\n  }\n}\n');
        expect((await inspect()).nativeAgentRcon).toBe(true);
        h.write(`${dir}/bounds.json`, installedBounds);
        h.write(`${dir}/agent.mjs`, "// drift");
        expect(
          planLinuxGsm({ ...base, nativeAgent: nativeAgent(), current: await inspect() }).steps[1]
            ?.state,
        ).toBe("change");
        expect(h.read(credentials)).toBe("opaque\n");
        // Without RCON in the bounds, the password an earlier plan's deploy left goes, or the agent
        // would refuse the file; its other lines stay, and no copy is left behind.
        h.write(credentials, `opaque\nOPSCREW_GAME_RCON_PASSWORD=${"r".repeat(32)}\n`);
        const again = planLinuxGsm({ ...base, nativeAgent: nativeAgent() });
        const reinstall = again.steps[1];
        if (!reinstall) throw new Error("Missing agent");
        const { apply, payload } = stepScripts(again, reinstall);
        const reinstalled = run(apply, payload);
        expect(reinstalled.status, reinstalled.stderr).toBe(0);
        expect(h.read(credentials)).toBe("opaque\n");
        expect(readdirSync(h.native("/srv/apps/arma"))).toEqual(["game-agent.env"]);
        const disabled = planLinuxGsm({ ...base, current });
        const remove = disabled.steps[0];
        expect(remove?.params.remove).toBe(true);
        if (!remove) throw new Error("Missing removal step");
        const cleanup = stepScripts(disabled, remove);
        h.write("/srv/apps/arma/game-agent.rcon-refused", "opaque\n");
        const result = run(cleanup.apply);
        expect(result.status, result.stderr).toBe(0);
        expect(run(cleanup.verify).status).toBe(0);
        expect(run(cleanup.check).stdout).toContain("state=in-place");
        for (const file of [path, sudoers, credentials, `${dir}/agent.mjs`, `${dir}/bounds.json`]) {
          expect(h.exists(file), file).toBe(false);
        }
        expect(readdirSync(h.native("/srv/apps/arma"))).toEqual([]);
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

describe("typed config bounds (feature 089, T8909)", () => {
  /** Hashes that bind a native agent's host step, recorded before feature 089. */
  function hashes(agent: { script: string; boundsJson: string }) {
    const plan = planLinuxGsm({ ...base, nativeAgent: agent });
    const step = plan.steps[1];
    if (!step) throw new Error("Missing agent");
    return {
      plan: hostPlanHash(plan),
      script: step.params.scriptSha256,
      installation: step.params.installationSha256,
      payload: sha256Hex(stepScripts(plan, step).payload ?? ""),
    };
  }

  it("keeps every existing native agent's host step, fingerprint and plan hash byte for byte", () => {
    expect({
      status: hashes(nativeAgent()),
      console: hashes(nativeAgent(["status", "restart", "console-command", "console-stream"])),
      data: hashes(dataPayload(["world-backup", "config-edit"]).agent),
      update: hashes(dataPayload(["game-update"]).agent),
    }).toMatchInlineSnapshot(`
      {
        "console": {
          "installation": "fb95b595ce7298aed4fa2a05a5f6b7cb03e759615e37be212bec06d5a882d89c",
          "payload": "5de3cc194f3c05e92297ae56fc418e2f41e3b5f02db76a41c799a86b8c70803f",
          "plan": "1510815b7e9e48cac68b105bdbba4ede3669a63b8bd64fc9a5d4577527d9e331",
          "script": "803f488169e5de8ca3e07947c6c10407991d0c6d2c306faa264ad21c7f5508d9",
        },
        "data": {
          "installation": "d8f81ac0bcacefe2e39838c22a98a916740f15199be218067b8bb9c2c7fa150b",
          "payload": "30bb52eb204af4bb9285b748e9fbce31f0882275424574eea9fc72035497397b",
          "plan": "51ecfee1f789e2add3346bd3d1cc2da7ffad2306aee5b082757d5d309c6a43aa",
          "script": "803f488169e5de8ca3e07947c6c10407991d0c6d2c306faa264ad21c7f5508d9",
        },
        "status": {
          "installation": "ab231079dadb1a908f103bf82848a604ec1d1e278628cc5f50b814bbda4fd2db",
          "payload": "37fd4905a6f5646e4833e22195e9a1e2e82a2ac0c4220b8170df6635daccd916",
          "plan": "091866d593f146a510120f9d4b2a49f1fa1633ea979970c94cd7f8af45c82f13",
          "script": "803f488169e5de8ca3e07947c6c10407991d0c6d2c306faa264ad21c7f5508d9",
        },
        "update": {
          "installation": "662c72861e5f2feddada49eab18667005955962a493346a3cf40d670c0ed931e",
          "payload": "3d93e7056b6148dff002d0162fa984e92b560679c2f83f73da982c9503e4fa15",
          "plan": "20723ec70b22a3b0346db8430187bdab9da21ce1c79721cc87c8bf08dcb250bd",
          "script": "803f488169e5de8ca3e07947c6c10407991d0c6d2c306faa264ad21c7f5508d9",
        },
      }
    `);
  });

  /** Bounds of a native agent for `actions` with `writableConfigs`, at `schemaVersion`. */
  function configAgent(writableConfigs: object[], schemaVersion = 2) {
    const agent = nativeAgent(["status", "config-edit"]);
    return {
      ...agent,
      boundsJson: JSON.stringify({
        ...JSON.parse(agent.boundsJson),
        schemaVersion,
        writableConfigs,
      }),
    };
  }
  const legacy = { path: "settings.ini", allowedKeys: ["Motd"] };
  const typed = {
    path: "armarserver_config.json",
    format: "json",
    fields: [
      { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128, access: "read-write" },
      { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
    ],
    requireStopped: false,
  };
  const sudoersOf = (agent: { script: string; boundsJson: string }) => {
    const plan = planLinuxGsm({ ...base, nativeAgent: agent });
    const step = plan.steps[1];
    if (!step) throw new Error("Missing agent");
    return stepScripts(plan, step)
      .payload?.trim()
      .split("\n")
      .map((text) => Buffer.from(text, "base64").toString())
      .find((text) => /^deploy ALL=/m.test(text));
  };

  it("accepts typed entries at schema version 2 and adds no sudo rule", () => {
    const agent = configAgent([legacy, typed]);
    const plan = planLinuxGsm({ ...base, nativeAgent: agent });
    expect(plan.steps[1]?.params.boundsSha256).toBe(sha256Hex(agent.boundsJson));
    expect(sudoersOf(agent)).toBe(sudoersOf(configAgent([legacy], 1)));
    expect(sudoersOf(agent)?.trim().split("\n").slice(1)).toEqual([
      `deploy ALL=(gamesrv-arma) NOPASSWD: ${helpers}data-arma ""`,
      "deploy ALL=(root) NOPASSWD: /usr/bin/systemctl is-active opscrew-gamesrv-arma.service",
    ]);
  });

  it("accepts every format of the config editor (feature 089, #565)", () => {
    for (const format of [
      ...["json", "ini", "properties", "keyvalue", "cvars", "xml", "yaml"],
      ...["armacfg", "sii", "toml", "lua", "unturned", "miniyaml"],
    ]) {
      const agent = configAgent([{ ...typed, path: "config.any", format }]);
      expect(() => planLinuxGsm({ ...base, nativeAgent: agent }), format).not.toThrow();
    }
  });

  it("installs a script of up to 512 KiB, and none above", () => {
    const sized = (bytes: number) => ({ ...configAgent([typed]), script: "x".repeat(bytes) });
    expect(() => planLinuxGsm({ ...base, nativeAgent: sized(524288) })).not.toThrow();
    expect(() => planLinuxGsm({ ...base, nativeAgent: sized(524289) })).toThrow();
  });

  it("accepts a typed file in the game user's home folder (feature 089, FR-8965)", () => {
    const home = { ...typed, root: "home", path: "Zomboid/Server/a b/pz.json" };
    expect(() => planLinuxGsm({ ...base, nativeAgent: configAgent([typed, home]) })).not.toThrow();
  });

  it("refuses typed bounds that don't fit, with a plain message", () => {
    const { access: _access, ...noAccess } = typed.fields[0] ?? {};
    for (const [writableConfigs, schemaVersion, message] of [
      [
        [legacy, typed],
        1,
        "schemaVersion must be 2 with a typed writableConfigs entry and 1 without",
      ],
      [[legacy], 2, "schemaVersion must be 2 with a typed writableConfigs entry and 1 without"],
      [[{ ...typed, fields: [noAccess] }], 2, "writableConfigs.0"],
      [[{ ...typed, format: "csv" }], 2, "writableConfigs.0"],
      [[{ ...typed, root: "etc" }], 2, "writableConfigs.0"],
      [[{ ...typed, allowedKeys: ["Motd"] }], 2, "writableConfigs.0"],
      [[{ ...legacy, format: "ini" }], 1, "writableConfigs.0"],
    ] as const) {
      const run = () =>
        planLinuxGsm({ ...base, nativeAgent: configAgent([...writableConfigs], schemaVersion) });
      expect(run).toThrow(OpsCrewError);
      expect(run).toThrow(message);
      expect(run).toThrow(
        "The native game agent's bounds don't fit what this version of OpsCrew installs",
      );
    }
  });
});

describe("game query bounds (feature 090, T9007)", () => {
  /** A native agent's step with `query` in its bounds, when given. */
  function queryAgent(query?: unknown, actions = ["status", "restart", "console-command"]) {
    const agent = nativeAgent(actions);
    if (query === undefined) return agent;
    return { ...agent, boundsJson: JSON.stringify({ ...JSON.parse(agent.boundsJson), query }) };
  }
  /** The step's installed files, decoded from its payload. */
  function files(agent: { script: string; boundsJson: string }) {
    const plan = planLinuxGsm({ ...base, nativeAgent: agent });
    const step = plan.steps[1];
    if (!step) throw new Error("Missing agent");
    const texts =
      stepScripts(plan, step)
        .payload?.trim()
        .split("\n")
        .map((line) => Buffer.from(line, "base64").toString()) ?? [];
    return {
      step,
      unit: texts.find((text) => text.includes("[Service]")),
      sudoers: texts.find((text) => /^deploy ALL=/m.test(text)),
      helpers: texts.filter((text) => text.startsWith("#!/bin/sh")),
    };
  }

  it("accepts a query with the same sudo rules, helpers and unit, bound by the bounds' hash", () => {
    const agent = queryAgent({ protocol: "a2s", port: 17777 });
    const query = files(agent);
    const without = files(queryAgent());
    expect(query.step.params.boundsSha256).toBe(sha256Hex(agent.boundsJson));
    expect(query.step.params.boundsJson).toBe(agent.boundsJson);
    expect(query.sudoers).toBe(without.sudoers);
    expect(query.helpers).toEqual(without.helpers);
    // The unit differs only by the bounds' hash it pins.
    const pin = (unit: string | undefined, json: string) =>
      unit?.replace(sha256Hex(json), "<bounds>");
    expect(query.unit).toContain(`OPSCREW_GAME_BOUNDS_SHA256=${sha256Hex(agent.boundsJson)}`);
    expect(pin(query.unit, agent.boundsJson)).toBe(pin(without.unit, queryAgent().boundsJson));
    expect(query.step.params.installationSha256).not.toBe(without.step.params.installationSha256);
    for (const port of [1, 65535]) {
      expect(() =>
        planLinuxGsm({ ...base, nativeAgent: queryAgent({ protocol: "a2s", port }) }),
      ).not.toThrow();
    }
  });

  it("refuses a query that doesn't fit, with a plain message", () => {
    for (const query of [
      { protocol: "a2s", port: 0 },
      { protocol: "a2s", port: 65536 },
      { protocol: "a2s", port: 1.5 },
      { protocol: "a2s", port: "17777" },
      { protocol: "a2s" },
      { protocol: "minecraft", port: 17777 },
      { protocol: "a2s", port: 17777, host: "127.0.0.1" },
      "a2s",
    ]) {
      const run = () => planLinuxGsm({ ...base, nativeAgent: queryAgent(query) });
      expect(run, JSON.stringify(query)).toThrow(OpsCrewError);
      expect(run, JSON.stringify(query)).toThrow(/query/);
      expect(run, JSON.stringify(query)).toThrow(
        "The native game agent's bounds don't fit what this version of OpsCrew installs",
      );
    }
  });
});

describe("controls and RCON bounds (feature 091, T9112)", () => {
  const CONTROLS = [
    { id: "gamesrv.status-now", version: 1, handler: "status" },
    {
      id: "players.ban-temporary",
      version: 2,
      handler: "players.ban",
      requires: { runtime: "linuxgsm", dialect: "arma-reforger" },
      params: { durationSeconds: { type: "integer", min: 300, max: 604800 } },
    },
  ];
  const RCON = {
    port: 19999,
    passwordVar: "RCON_PASSWORD",
    protocol: "bercon",
    dialect: "arma-reforger",
    configFile: "armarserver_config.json",
    permission: "admin",
  };
  /** A native agent whose bounds have `more`; `config-edit` brings the data helper. */
  function agentWith(more: object, actions = ["status", "config-edit"]) {
    const agent = nativeAgent(actions);
    const writableConfigs = [{ path: "settings.ini", allowedKeys: ["Motd"] }];
    return {
      ...agent,
      boundsJson: JSON.stringify({
        ...JSON.parse(agent.boundsJson),
        ...(actions.includes("config-edit") ? { writableConfigs } : {}),
        ...more,
      }),
    };
  }
  /** The step's installed files that don't hold the bounds' own hash or text. */
  function installed(agent: { script: string; boundsJson: string }) {
    const plan = planLinuxGsm({ ...base, nativeAgent: agent });
    const step = plan.steps[1];
    if (!step) throw new Error("Missing agent");
    const texts =
      stepScripts(plan, step)
        .payload?.trim()
        .split("\n")
        .map((line) => Buffer.from(line, "base64").toString()) ?? [];
    return texts
      .filter((text) => text !== agent.boundsJson)
      .map((text) => text.replaceAll(sha256Hex(agent.boundsJson), "<bounds>"));
  }

  it("accepts version 3 with controls and RCON, adding no sudo rule, helper or unit change", () => {
    const agent = agentWith({ schemaVersion: 3, rcon: RCON, controls: CONTROLS });
    const plan = planLinuxGsm({ ...base, nativeAgent: agent });
    expect(plan.steps[1]?.params.boundsSha256).toBe(sha256Hex(agent.boundsJson));
    expect(installed(agent)).toEqual(installed(agentWith({})));
    const sudoers = installed(agent).find((text) => /^deploy ALL=/m.test(text));
    expect(sudoers?.trim().split("\n").slice(1)).toEqual([
      `deploy ALL=(gamesrv-arma) NOPASSWD: ${helpers}data-arma ""`,
      "deploy ALL=(root) NOPASSWD: /usr/bin/systemctl is-active opscrew-gamesrv-arma.service",
    ]);
    // Controls alone need no helper.
    const alone = agentWith({ schemaVersion: 3, controls: CONTROLS }, ["status"]);
    expect(installed(alone)).toEqual(installed(agentWith({}, ["status"])));
  });

  it("refuses version 3 bounds that don't fit, with a plain message", () => {
    for (const [more, actions, message] of [
      [{ schemaVersion: 1, controls: CONTROLS }, undefined, "schemaVersion must be 3 with rcon"],
      [{ schemaVersion: 2, rcon: RCON }, undefined, "schemaVersion must be 3 with rcon"],
      [{ schemaVersion: 3 }, undefined, "schemaVersion must be 2 with a typed"],
      [
        { schemaVersion: 3, rcon: RCON },
        ["status", "restart"],
        "rcon needs config-edit or world-backup in allowedActions",
      ],
      [{ schemaVersion: 3, rcon: { ...RCON, protocol: "source" } }, undefined, "rcon.protocol"],
      [{ schemaVersion: 3, rcon: { ...RCON, dialect: "other" } }, undefined, "rcon.dialect"],
      [{ schemaVersion: 3, rcon: { ...RCON, host: "app" } }, undefined, "rcon"],
      [{ schemaVersion: 3, rcon: { ...RCON, port: 0 } }, undefined, "rcon.port"],
      [
        { schemaVersion: 3, rcon: { ...RCON, configFile: "../other_config.json" } },
        undefined,
        "rcon.configFile",
      ],
      [
        { schemaVersion: 3, controls: [{ ...CONTROLS[0], command: "#shutdown" }] },
        undefined,
        "controls.0",
      ],
      [{ schemaVersion: 3, controls: [{ ...CONTROLS[0], id: "bad" }] }, undefined, "controls.0.id"],
    ] as const) {
      const run = () => planLinuxGsm({ ...base, nativeAgent: agentWith(more, actions?.slice()) });
      expect(run, JSON.stringify(more)).toThrow(OpsCrewError);
      expect(run, JSON.stringify(more)).toThrow(message);
      expect(run, JSON.stringify(more)).toThrow(
        "The native game agent's bounds don't fit what this version of OpsCrew installs",
      );
    }
  });

  /** RCON of a game OpsCrew sets up itself (#600): the bounds carry its settings files. */
  const GAME = {
    writes: [
      {
        root: "data",
        file: "cstrike/cfg/cssserver.cfg",
        format: "cvars",
        password: "/rcon_password",
      },
    ],
    emptyIsOff: true,
  };
  const CONSOLE = { port: 27015, passwordVar: "RCON_PASSWORD", protocol: "source", game: GAME };
  const overRcon = (rcon: object = CONSOLE) => ({ schemaVersion: 3, console: "rcon", rcon });

  it("accepts console: rcon with the game's settings files, without the console's helper (#600)", () => {
    const actions = ["status", "config-edit", "console-command"];
    const texts = installed(agentWith(overRcon(), actions));
    const sudoers = texts.find((text) => /^deploy ALL=/m.test(text));
    expect(sudoers).toContain("opscrew-linuxgsm-data-arma");
    expect(sudoers).not.toContain("opscrew-linuxgsm-send-arma");
    const tmux = installed(agentWith({}, actions)).find((text) => /^deploy ALL=/m.test(text));
    expect(tmux).toContain("opscrew-linuxgsm-send-arma");
    // The console's lines come whole, so that the agent recognizes RCON's password in them.
    const stream = installed(agentWith(overRcon(), ["config-edit", "console-stream"]));
    expect(stream.join("\n")).toContain("capture-pane -p -J -S -200");

    // Without RCON, the files it turns off after an earlier plan's RCON.
    const off = agentWith({ schemaVersion: 3, controls: [], rconOff: GAME });
    expect(planLinuxGsm({ ...base, nativeAgent: off }).steps[1]?.params.boundsSha256).toBe(
      sha256Hex(off.boundsJson),
    );
  });

  it("accepts the other games' protocols, and no settings file only with a token (#601)", () => {
    const accepts = (rcon: object) =>
      installed(agentWith(overRcon({ ...CONSOLE, ...rcon }), ["config-edit", "console-command"]));
    const kept = { ...GAME, keepPassword: true, logsPassword: true };
    for (const protocol of ["goldsrc", "quake", "fivem", "quakeworld", "darkplaces", "webrcon"]) {
      expect(() => accepts({ protocol, game: kept }), protocol).not.toThrow();
    }
    const xml = {
      root: "data",
      file: "sdtdserver.xml",
      format: "xml",
      password: "/ServerSettings/property[@name=TelnetPassword]/@value",
    };
    expect(() => accepts({ protocol: "telnet", game: { writes: [xml] } })).not.toThrow();
    const token = { protocol: "satisfactory", game: { writes: [], token: true } };
    expect(() => accepts(token)).not.toThrow();
    const message = "must name a file, except for a game whose console takes a token";
    expect(() => accepts({ ...token, game: { ...GAME, token: true } })).toThrow(message);
    expect(() => accepts({ ...token, game: { writes: [] } })).toThrow(message);
    expect(() => accepts({ protocol: "zeromq" })).toThrow("rcon.protocol");
  });

  it("refuses settings files outside the game's own, and any mix of the two ways (#600)", () => {
    const write = GAME.writes[0];
    const files = (more: object) =>
      overRcon({ ...CONSOLE, game: { ...GAME, writes: [{ ...write, ...more }] } });
    const mix = "must be rcon with the settings files of the game's RCON, and only then";
    for (const [more, message] of [
      [files({ file: "../.ssh/config.cfg" }), "rcon.game.writes.0.file"],
      [files({ file: "/etc/passwd.cfg" }), "rcon.game.writes.0.file"],
      [files({ file: "cstrike/cfg/run.sh" }), "rcon.game.writes.0.file"],
      [files({ root: "etc" }), "rcon.game.writes.0.root"],
      [files({ format: "shell" }), "rcon.game.writes.0.format"],
      [files({ password: "rcon_password" }), "rcon.game.writes.0.password"],
      [files({ mode: "777" }), "rcon.game.writes.0"],
      [overRcon({ ...CONSOLE, game: { ...GAME, writes: [] } }), "rcon.game.writes"],
      [overRcon({ ...CONSOLE, host: "203.0.113.9" }), "rcon"],
      [overRcon(RCON), mix],
      [{ ...overRcon(), console: "linuxgsm" }, mix],
      [{ schemaVersion: 3, console: "rcon", controls: CONTROLS }, mix],
      [{ ...overRcon(), rconOff: GAME }, "rconOff goes only with controls and without rcon"],
      [{ schemaVersion: 1, rconOff: GAME }, "rconOff goes only with controls and without rcon"],
    ] as const) {
      const run = () => planLinuxGsm({ ...base, nativeAgent: agentWith(more) });
      expect(run, JSON.stringify(more)).toThrow(OpsCrewError);
      expect(run, JSON.stringify(more)).toThrow(message);
    }
    expect(() =>
      planLinuxGsm({ ...base, nativeAgent: agentWith(overRcon(), ["status", "console-command"]) }),
    ).toThrow("rcon needs config-edit or world-backup in allowedActions");
  });

  it("accepts LinuxGSM RCON files with a moderation dialect under console: linuxgsm or console: rcon (T9119)", () => {
    const mcFiles = {
      writes: [
        {
          root: "data",
          file: "server.properties",
          format: "properties",
          password: "/rcon.password",
          port: "/rcon.port",
          enabled: { pointer: "/enable-rcon", text: ["true", "false"] },
        },
      ],
      whenStopped: true,
    };
    const mcRcon = {
      port: 25575,
      passwordVar: "RCON_PASSWORD",
      protocol: "source",
      dialect: "minecraft-java",
      game: mcFiles,
    };
    for (const consoleMode of ["linuxgsm", "rcon"] as const) {
      const agent = agentWith({
        schemaVersion: 3,
        console: consoleMode,
        rcon: mcRcon,
        controls: [{ id: "players.list", version: 1, handler: "players.list" }],
      });
      expect(() => planLinuxGsm({ ...base, nativeAgent: agent }), consoleMode).not.toThrow();
    }
  });
});
