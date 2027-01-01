/**
 * The native game's agent while a start script runs (issue #609), under a real systemd: an Ubuntu
 * 24.04 container with the rendered units, helpers and sudoers file, Node.js and node-ws from the
 * distribution, a stand-in for LinuxGSM's script, and a small dashboard the agent connects to. The
 * container is restarted, as a server is rebooted. Runs only with OPSCREW_DOCKER_TESTS=1.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  linuxGsmStepScripts,
  nativeAgentFiles,
  planLinuxGsm,
  renderLinuxGsmUnit,
} from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nativePlan } from "../workflow/__fixtures__/native-servers";
import { renderGameAgentBounds } from "./game-agent";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";
const NAME = `opscrew-start-agent-${process.pid}`;
const DOCKERFILE = `FROM ${UBUNTU}
RUN apt-get update -qq \\
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus tmux procps sudo nodejs node-ws openssl curl \\
 && rm -rf /var/lib/apt/lists/* \\
 && systemctl mask getty.target console-getty.service systemd-logind.service
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
`;
const docker = (args: string[], input?: string) => {
  const done = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: 600_000,
    ...(input === undefined ? {} : { input }),
  });
  return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
};
const must = (args: string[], input?: string): string => {
  const done = docker(args, input);
  if (done.exitCode !== 0) throw new Error(`docker ${args[0]}: ${done.stderr}${done.stdout}`);
  return done.stdout.trim();
};
const skipReason =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run it"
    : docker(["info", "--format", "{{.OSType}}"]).stdout.trim() !== "linux"
      ? "no Docker engine for Linux containers is running"
      : undefined;
if (skipReason) console.warn(`[iac-templates] skipping the agent and start script: ${skipReason}`);

const HOME = "/srv/gamesrv/bot";
const USER = "gamesrv-bot";
const UNIT = "opscrew-gamesrv-bot.service";
const AGENT = "opscrew-game-agent-bot.service";
const PROPERTIES = `${HOME}/serverfiles/server.properties`;
const LAST = "/var/lib/opscrew-gamesrv/bot/last-start";
const SCRIPT = `#!/bin/bash
sha256sum "$OPSCREW_GAME_FILES/server.properties" > before
while [ -e slow ]; do sleep 1; done
sha256sum "$OPSCREW_GAME_FILES/server.properties" > after
`;
const GAME = `#!/bin/bash
case "$1" in
  start) echo started >> starts; tmux -L mcserver-1 new-session -d -s mcserver "sleep 100000" ;;
  stop) tmux -L mcserver-1 kill-server || true ;;
esac
`;
/** The dashboard: `POST /` sends the body to the agent and answers with its reply. */
const DASHBOARD = `const fs = require("node:fs");
const { WebSocketServer } = require("/usr/share/nodejs/ws");
const tls = { key: fs.readFileSync("/etc/dash/key.pem"), cert: fs.readFileSync("/etc/dash/cert.pem") };
let agent; let id = 0; const waiting = new Map();
const server = require("node:https").createServer(tls).listen(8443, "127.0.0.1");
new WebSocketServer({ server }).on("connection", (socket) => {
  agent = socket;
  socket.on("close", () => { if (agent === socket) agent = undefined; });
  socket.on("message", (data) => {
    const frame = JSON.parse(data);
    waiting.get(frame.requestId)?.(frame);
  });
});
require("node:http").createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; }).on("end", () => {
    if (agent === undefined) return response.end("{}");
    const requestId = "r-" + ++id;
    waiting.set(requestId, (frame) => response.end(JSON.stringify(frame)));
    agent.send(JSON.stringify({ requestId, ...JSON.parse(body) }));
  });
}).listen(8080, "127.0.0.1");
`;

const plan: DeployPlan = DeployPlanSchema.parse({
  ...nativePlan(),
  gameServer: {
    runtime: "linuxgsm",
    linuxgsm: { serverScript: "mcserver", startScript: { path: "mods.sh" } },
    agent: {
      enabled: true,
      console: "rcon",
      rcon: { port: 27020, passwordVar: "RCON_PASSWORD" },
      allowedActions: ["status", "start", "stop", "restart", "world-backup", "game-update"],
      worldDir: "world",
      backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
      updateLimits: {
        requireBackupFirst: true,
        minIntervalSeconds: 600,
        minFreeDiskMb: 100,
        buildMarkerPath: "version.txt",
      },
    },
  },
});

type Reply = Record<string, unknown>;
const sh = (script: string, input?: string) =>
  docker(["exec", "-i", NAME, "sh", "-c", script], input);
const ok = (script: string, input?: string) =>
  must(["exec", "-i", NAME, "sh", "-c", script], input);
const put = (path: string, text: string, mode: string, owner = "root:root") =>
  ok(
    `mkdir -p "$(dirname ${path})" && cat > ${path} && chown ${owner} ${path} && chmod ${mode} ${path}`,
    text,
  );
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, look: () => T | undefined | false, seconds = 60): Promise<T> {
  for (let i = 0; i < seconds; i += 1) {
    const found = look();
    if (found !== undefined && found !== false) return found;
    await sleep(1_000);
  }
  throw new Error(
    `${what} did not happen: ${sh(`systemctl status ${AGENT} ${UNIT}; journalctl -n 60 --no-pager`).stdout}`,
  );
}
/** One action through the dashboard; `{}` while no agent is connected. */
const ask = (action: string): Reply =>
  JSON.parse(
    sh("curl -sS --max-time 90 -d @- http://127.0.0.1:8080/", JSON.stringify({ action })).stdout ||
      "{}",
  );
const booted = () =>
  until("the boot", () =>
    ["running", "degraded", "starting"].includes(sh("systemctl is-system-running").stdout.trim()),
  );
const password = () => randomBytes(20).toString("hex");
const credentials = (rcon: string) =>
  put(
    "/srv/apps/bot/game-agent.env",
    `OPSCREW_GAME_AGENT_URL=wss://127.0.0.1:8443/agent\nOPSCREW_GAME_AGENT_TOKEN=opscrew_game_agent_${fakeSecret(
      "generic-password",
      "start-agent",
    )
      .replace(/[^A-Za-z0-9]/g, "")
      .padEnd(43, "x")}\nOPSCREW_GAME_RCON_PASSWORD=${rcon}\n`,
    "600",
    "deploy:deploy",
  );
const starts = () => sh(`wc -l < ${HOME}/starts`).stdout.trim();

describe.skipIf(skipReason !== undefined)("the agent while a start script runs (#609)", () => {
  beforeAll(async () => {
    must(["build", "-q", "-t", NAME, "-"], DOCKERFILE);
    must([
      ...["run", "-d", "--name", NAME, "--privileged", "--cgroupns=private"],
      ...["--tmpfs", "/run", "--tmpfs", "/run/lock", NAME],
    ]);
    await booted();
    ok(`useradd --create-home deploy
useradd --system --home-dir ${HOME} --shell /usr/sbin/nologin ${USER}
install -d -m 0755 /srv/apps /srv/gamesrv /var/lib/opscrew-gamesrv /var/lib/opscrew-gamesrv/bot
install -d -m 0750 -o deploy -g deploy /srv/apps/bot
install -d -m 0750 -o ${USER} -g ${USER} ${HOME} ${HOME}/serverfiles
install -d -m 0700 -o ${USER} -g ${USER} ${HOME}/.tmux ${HOME}/game-backups
install -d -m 0700 /var/lib/opscrew-game-agent /var/lib/opscrew-game-agent/bot
mkdir -p /etc/dash && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 -keyout /etc/dash/key.pem -out /etc/dash/cert.pem 2>/dev/null
chmod 644 /etc/dash/cert.pem`);
    put(`${HOME}/mcserver`, GAME, "755");
    put(
      PROPERTIES,
      "motd=A server\nenable-rcon=false\nrcon.password=\nrcon.port=25575\n",
      "600",
      `${USER}:${USER}`,
    );
    // The helper and the release come out of the approved step itself.
    ok("mkdir -p /tmp/repo && cat > /tmp/repo/mods.sh", SCRIPT);
    const release = Buffer.from(ok("cd /tmp/repo && tar -cf - mods.sh | base64 -w 0"), "base64");
    const [step] = planLinuxGsm({
      enabled: true,
      app: "bot",
      serverScript: "mcserver",
      linuxgsmUrl:
        "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
      linuxgsmSha256: "a".repeat(64),
      startScript: { path: "mods.sh", files: [], sha256: sha256Hex(SCRIPT), release },
    }).steps;
    if (step === undefined) throw new Error("no step");
    const [helper = "", archive = ""] = (linuxGsmStepScripts(step).payload ?? "").split("\n");
    ok(
      "mkdir -p /usr/local/libexec && base64 -d > /usr/local/libexec/opscrew-linuxgsm-start-bot && chmod 755 /usr/local/libexec/opscrew-linuxgsm-start-bot",
      helper,
    );
    ok(
      "base64 -d > /srv/apps/bot/game-release.tar && chown deploy:deploy /srv/apps/bot/game-release.tar",
      archive,
    );
    put(
      `/etc/systemd/system/${UNIT}`,
      renderLinuxGsmUnit({ app: "bot", serverScript: "mcserver", startScript: true }),
      "644",
    );

    const boundsJson = renderGameAgentBounds(plan)?.content ?? "";
    const script = renderNativeGameAgentScript(plan);
    const files = nativeAgentFiles("bot", "mcserver", { boundsJson, script, startScript: true });
    put("/etc/opscrew/game-agent/bot/agent.mjs", script, "644");
    put("/etc/opscrew/game-agent/bot/bounds.json", boundsJson, "644");
    put(`/etc/systemd/system/${AGENT}`, files.unit, "644");
    put(
      `/etc/systemd/system/${AGENT}.d/ca.conf`,
      "[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=/etc/dash/cert.pem\n",
      "644",
    );
    put("/usr/local/libexec/opscrew-linuxgsm-data-bot", files.dataHelper ?? "", "755");
    put("/usr/local/libexec/opscrew-linuxgsm-update-bot", files.updateHelper ?? "", "755");
    put("/etc/sudoers.d/opscrew-game-agent-bot", files.sudoers, "440");
    credentials(password());
    put("/etc/dash/dashboard.cjs", DASHBOARD, "644");
    put(
      "/etc/systemd/system/dashboard.service",
      "[Service]\nExecStart=/usr/bin/node /etc/dash/dashboard.cjs\nRestart=always\n[Install]\nWantedBy=multi-user.target\n",
      "644",
    );
    ok(`systemctl daemon-reload && systemctl enable --now dashboard.service ${UNIT} ${AGENT}`);
    await until("the agent's status", () => ask("status").status === "running");
  }, 600_000);
  afterAll(() => {
    docker(["rm", "-f", "-v", NAME]);
    docker(["rmi", "-f", NAME]);
  });

  it("answers after a reboot while the script runs, changes nothing beside it, and stops it", async () => {
    const before = starts();
    const next = password();
    // A new password waits to be written, which the agent does only while this game is stopped.
    credentials(next);
    ok(`touch ${HOME}/slow`);
    must(["restart", "-t", "60", NAME]);
    await booted();
    const status = await until("the agent's answer", () => {
      const reply = ask("status");
      return reply.ok === true && reply;
    });
    expect(status).toMatchObject({ status: "activating", startScript: { state: "running" } });
    for (const action of ["start", "restart", "world-backup", "game-update"]) {
      expect(ask(action)).toMatchObject({
        error: expect.stringContaining("The game is starting or stopping"),
      });
    }
    // Longer than the agent waits between two looks at RCON's settings.
    await sleep(15_000);
    expect(sh(`systemctl is-active ${UNIT}`).stdout.trim()).toBe("activating");
    expect(ok(`sha256sum ${PROPERTIES}`)).toBe(ok(`cat ${HOME}/before`));
    expect(ok(`cat ${PROPERTIES}`)).not.toContain(next);

    expect(ask("stop")).toMatchObject({ ok: true });
    expect(sh(`systemctl is-active ${UNIT}`).stdout.trim()).toBe("inactive");
    expect(ok(`cat ${LAST}`)).toMatch(/^outcome=stopped\n/);
    expect(ask("status")).toMatchObject({ status: "exited", startScript: { state: "stopped" } });
    expect(starts()).toBe(before);
    // Now that nothing runs, the agent writes the settings.
    await until("RCON's settings", () => ok(`cat ${PROPERTIES}`).includes(next));
  }, 300_000);

  it("writes RCON's settings before the script and none beside it, in the agent's own start", async () => {
    const before = Number(starts());
    const next = password();
    credentials(next);
    ok(`touch ${HOME}/slow`);
    must([
      "exec",
      "-d",
      NAME,
      "sh",
      "-c",
      `curl -sS -d '{"action":"start"}' http://127.0.0.1:8080/ > /tmp/start.json`,
    ]);
    await until("the script", () => ask("status").status === "activating");
    // The set-up before this start wrote the password that was there then.
    const later = password();
    credentials(later);
    await sleep(12_000);
    expect(ok(`sha256sum ${PROPERTIES}`)).toBe(ok(`cat ${HOME}/before`));
    expect(ok(`cat ${PROPERTIES}`)).not.toContain(later);
    ok(`rm ${HOME}/slow`);
    await until("the game", () => ask("status").status === "running");
    expect(ok(`cat ${HOME}/after`)).toBe(ok(`cat ${HOME}/before`));
    expect(Number(starts())).toBe(before + 1);
    expect(JSON.parse(ok("cat /tmp/start.json"))).toMatchObject({ ok: true, status: 204 });
  }, 300_000);

  it("ends the agent's own start at a stop", async () => {
    // The agent may be writing the password of the test before: a stop waits for that (#776).
    const stopped = ask("stop");
    expect(stopped, JSON.stringify(stopped)).toMatchObject({ ok: true });
    const before = starts();
    ok(`touch ${HOME}/slow`);
    must([
      "exec",
      "-d",
      NAME,
      "sh",
      "-c",
      `curl -sS -d '{"action":"start"}' http://127.0.0.1:8080/ > /tmp/start.json`,
    ]);
    await until("the script", () => ask("status").status === "activating");
    expect(ask("stop")).toMatchObject({ ok: true });
    const reply = await until("the start's reply", () => {
      const text = ok("cat /tmp/start.json");
      return text !== "" && (JSON.parse(text) as Reply);
    });
    expect(reply).toMatchObject({ ok: false, startScript: { state: "stopped" } });
    expect(starts()).toBe(before);
    expect(ask("status")).toMatchObject({ status: "exited" });
  }, 300_000);
});
