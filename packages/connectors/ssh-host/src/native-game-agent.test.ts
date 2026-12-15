import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { hostPlanHash } from "./hash";
import { inspectLinuxGsm, planLinuxGsm } from "./linuxgsm";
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

describe("native LinuxGSM action agent (#381)", () => {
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
    for (const params of [{ script: "different" }, { allowedActions: "start" }, { unitSha256: sha256Hex("other") }]) {
      expect(() => stepScripts(plan, { ...step, params: { ...step.params, ...params } })).toThrow();
    }
    expect(hostPlanHash(planLinuxGsm({ ...base, nativeAgent: { ...agent, script: "updated" } }))).not.toBe(hostPlanHash(plan));
    expect(() => planLinuxGsm({ ...base, nativeAgent: nativeAgent(["game-update"]) })).toThrow();
    expect(() => planLinuxGsm({ ...base, nativeAgent: { ...agent, boundsJson: agent.boundsJson.replace("arma", "other") } })).toThrow();
  });

  it.skipIf(!BASH_AVAILABLE)("installs, converges, changes grants and removes only the agent, including credentials", async () => {
    const h = new ShellHarness();
    try {
      const run = (script: string, input?: string) =>
        h.run(script.replace(/\/etc\/sudoers\.d|\/usr\/local\/libexec/g, (p) => h.posix(p)), input);
      const inspect = () =>
        inspectLinuxGsm({
          host: "localhost",
          run: async (command) => {
            const result = run(command);
            return { ...result, exitCode: result.status ?? 1, timedOut: false };
          },
        }, base.app, base.serverScript);
      h.write("/etc/systemd/system/opscrew-gamesrv-arma.service", "existing game");
      h.write("/etc/sudoers.d/.keep", "");
      h.write(credentials, "opaque\n");
      h.stub("apt-get", "exit 0");
      h.stub("id", "echo 42");
      h.stub("node", "exit 0");
      h.stub("visudo", "exit 0");
      h.stub("runuser", 'shift 3; exec "$@"');
      h.stub("stat", `case "$3" in
  */sudoers.d/*) echo 0:0:440 ;;
  */libexec/*|*/game-agent/arma) echo 0:0:755 ;;
  *) echo 0:0:644 ;;
esac`);
      h.stub("systemctl", `case "$1" in
  enable) touch "$S/enabled" ;;
  restart|start) touch "$S/active" ;;
  stop) rm -f "$S/active" ;;
  disable) rm -f "$S/active" "$S/enabled" ;;
  is-active) [ -f "$S/active" ] ;;
  is-enabled) [ -f "$S/enabled" ] ;;
  is-failed) exit 1 ;;
esac`);
      const install = (actions: string[]) => {
        const plan = planLinuxGsm({ ...base, nativeAgent: nativeAgent(actions) });
        const step = plan.steps[1];
        if (!step) throw new Error("Missing agent");
        const scripts = stepScripts(plan, step);
        expect(run(scripts.check).stdout).toContain("state=change");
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
      expect(h.read(sudoers)).toContain("/usr/bin/systemctl restart opscrew-gamesrv-arma.service");
      expect(h.read(sudoers)).toContain(`${helpers}send-arma ""`);
      expect(h.read(sudoers)).toContain(`${helpers}tail-arma ""`);
      expect(h.read(`${helpers}tail-arma`)).toContain("capture-pane");
      expect(h.read(sudoers)).not.toMatch(/update|systemctl start |systemctl stop |\*/);
      install(["status"]);
      expect(h.read(sudoers)).toContain("/usr/bin/systemctl is-active opscrew-gamesrv-arma.service");
      expect(h.read(sudoers)).not.toMatch(/restart|send-|tail-|update/);
      expect(h.exists(`${helpers}send-arma`)).toBe(false);
      expect(h.exists(`${helpers}tail-arma`)).toBe(false);
      const current = await inspect();
      expect(planLinuxGsm({ ...base, nativeAgent: nativeAgent(), current }).steps[1]?.state).toBe("in-place");
      h.write(`${dir}/agent.mjs`, "// drift");
      expect(planLinuxGsm({ ...base, nativeAgent: nativeAgent(), current: await inspect() }).steps[1]?.state).toBe("change");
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
      expect(h.calls().join("\n")).not.toMatch(/systemctl (start|stop|restart|disable|enable).*opscrew-gamesrv-/);
    } finally {
      h.dispose();
    }
  }, 60_000);
});
