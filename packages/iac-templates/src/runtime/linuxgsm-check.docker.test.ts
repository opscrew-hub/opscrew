/**
 * The check of `app.healthCheck.kind: linuxgsm` (#650) against LinuxGSM's real image, with its
 * smallest game (Multi Theft Auto, a download of some 30 MB), as OpsCrew's Compose file runs it: all
 * capabilities dropped but the ones the guide names, `no-new-privileges`, the deploy user's ids and
 * the game's tmux folder on its own volume. It goes through a first install, a new release, a release
 * whose start can't download LinuxGSM's files, and LinuxGSM's own `stop`. Next to that, the check in
 * the moment the image moves the game user's home, and on a start that hangs.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and Docker on Linux, and downloads the image and the game.
 * Removes the containers, volumes, networks, images and folder it makes.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { skipReason } from "../workflow/__fixtures__/sh";
import { linuxgsmFailed, linuxgsmRecreate, linuxgsmWait } from "../workflow/linuxgsm-wait";
import { buildGameAppPlan, MULTI_GAME_APP_SPECS } from "./__fixtures__/game-apps/plans";
import { renderCompose } from "./index";
import { LINUXGSM_CHECK } from "./linuxgsm-check";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping LinuxGSM's image on Docker: ${reason}`);

/** `gameservermanagers/gameserver:mta` of 2026-12-26. */
const LINUXGSM_IMAGE =
  "gameservermanagers/gameserver:mta@sha256:651c06760cc3873bb6a3ed5a1de21219759b1780c082f556b1fd85092bd457ba";

const APP = `lgsm${randomBytes(3).toString("hex")}`;
const image = (tag: string) => `opscrew-${APP}:${tag}`;
const RELEASES = {
  v1: ["LABEL release=v1"],
  v2: ["LABEL release=v2"],
  // LinuxGSM fetches a missing module when a command needs it, here from an account that isn't there.
  broken: ["RUN rm /app/lgsm/modules/command_start.sh", `ENV LGSM_GITHUBUSER=opscrew-${APP}-none`],
};

const plan = (() => {
  const [spec] = MULTI_GAME_APP_SPECS;
  if (spec === undefined) throw new Error("There is no game to test with.");
  const base = buildGameAppPlan(spec, { appName: APP, memoryMb: 2048 });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      publicPorts: undefined,
      healthCheck: { kind: "linuxgsm" },
      capAdd: ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER", "KILL"],
    },
  });
})();

let dir = "";
const compose = (...args: string[]) => docker(["compose", ...args], { cwd: dir });
const inspect = (format: string) =>
  docker(["inspect", "--format", format, compose("ps", "-aq", "app")]);
/** Docker's health status, and the word the check printed last. */
const health = () => {
  const [status, ...log] = inspect(
    "{{.State.Health.Status}}{{println}}{{range .State.Health.Log}}{{.Output}}{{end}}",
  ).split("\n");
  return { status, word: log.filter(Boolean).at(-1) ?? "" };
};
/** The start script's own wait for the container that runs now, as a deploy does it. */
const deployWait = () => {
  const failed = [
    "docker inspect --format '{{range .State.Health.Log}}{{.Output}}{{end}}' \"$id\"",
    ...linuxgsmFailed(plan, "opscrew logs --failed"),
  ];
  const script = ["set -eu", "MODE=deploy", ...linuxgsmWait(plan, failed), "echo waited"];
  const result = spawnSync("sh", ["-s"], { cwd: dir, input: script.join("\n"), encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};
/** A deploy of the image that already runs: the start script's own lines around `up`. */
const deployAgain = () => {
  const lines = [
    "set -eu",
    "MODE=deploy",
    ...linuxgsmRecreate(),
    "docker compose up -d --no-deps $_recreate app",
  ];
  spawnSync("sh", ["-s"], { cwd: dir, input: lines.join("\n"), encoding: "utf8" });
  return compose("ps", "-aq", "app");
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The words the check says until one of `ends`, each once in a row. */
async function until(ends: (word: string) => boolean, minutes: number): Promise<string[]> {
  const words: string[] = [];
  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline) {
    const { word } = health();
    if (word !== "" && word !== words.at(-1)) words.push(word);
    if (ends(word)) return words;
    await wait(1000);
  }
  throw new Error(
    `The check said ${words.join(", ")}.\n${docker(["logs", "--tail", "150", compose("ps", "-aq", "app")])}\n${docker(["top", compose("ps", "-aq", "app"), "-eo", "user,args"])}`,
  );
}

/** The game user's home in the running container, which the image moves in each new one. */
const home = () => compose("exec", "-T", "app", "sh", "-c", 'getent passwd "$USER" | cut -d: -f6');

/** `script` as a container's only program, in the image as it is, with the check in `$CHECK`. */
const inImage = (script: string, check = LINUXGSM_CHECK, options: string[] = []) =>
  docker([
    ...["run", "--rm", ...options, "-e", `CHECK=${check}`, "--entrypoint", "bash"],
    ...[LINUXGSM_IMAGE, "-c", script],
  ]);

const release = (tag: keyof typeof RELEASES) => {
  const { uid, gid } = { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };
  writeFileSync(
    join(dir, ".env"),
    `APP_IMAGE=${image(tag)}\nOPSCREW_DEPLOY_UID=${uid}\nOPSCREW_DEPLOY_GID=${gid}\n`,
  );
  compose("up", "-d", "--no-deps", "app");
};

describe.skipIf(Boolean(reason))("the check in LinuxGSM's image", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), `opscrew-${APP}-`));
    writeFileSync(join(dir, "compose.yaml"), renderCompose(plan).content);
    writeFileSync(join(dir, "app.env"), "");
    for (const folder of ["game-data", "game-control", "game-backups"]) {
      mkdirSync(join(dir, folder), { recursive: true });
    }
    for (const [tag, lines] of Object.entries(RELEASES)) {
      docker(["build", "-q", "-t", image(tag), "-"], {
        input: `${[`FROM ${LINUXGSM_IMAGE}`, ...lines].join("\n")}\n`,
      });
    }
  }, 900_000);

  afterAll(() => {
    if (dir === "") return;
    spawnSync("docker", ["compose", "down", "-v", "--timeout", "30"], { cwd: dir });
    const refs = [...Object.keys(RELEASES).map(image), LINUXGSM_IMAGE];
    spawnSync("docker", ["rmi", "-f", ...refs]);
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  it("says the game runs only when it does, through an install, a release, a failed start and a stop", async () => {
    release("v1");
    const install = await until((word) => word === "running", 20);
    console.log("first install:", install.join(" > "));
    expect(install).toContain("working");
    expect(health().status).toBe("healthy");
    expect(home()).toBe("/data");
    expect(compose("exec", "-T", "app", "pgrep", "-fa", "mta-server64")).toContain("mta-server64");

    release("v2");
    expect(deployWait()).toEqual({ status: 0, output: expect.stringMatching(/waited\n$/) });
    expect(health().word).toBe("running");
    expect(home()).toBe("/data");

    release("broken");
    const broken = deployWait();
    expect(broken.status).toBe(1);
    expect(broken.output).toContain("down\n");
    expect(broken.output).toContain(
      "::error::The game did not start: for up to 120 seconds in all",
    );
    expect(compose("ps", "-aq", "app")).toBe("");

    release("v2");
    await until((word) => word === "running", 10);
    compose("exec", "-T", "app", "sh", "-c", 'gosu "$USER" "./$GAMESERVER" stop');
    await until((word) => word === "stopped", 2);
    expect(inspect("{{.State.Status}}")).toBe("running");

    // Once Docker says "unhealthy", the same image again gets a new container, and one that runs stays.
    while (health().status === "healthy") await wait(1000);
    const before = compose("ps", "-aq", "app");
    const after = deployAgain();
    expect(after).not.toBe(before);
    expect(deployWait().status).toBe(0);
    expect(home()).toBe("/data");
    expect(deployAgain()).toBe(after);

    compose("restart", "app");
    await until((word) => word === "running", 10);
    expect(home()).toBe("/data");

    compose("stop", "app");
    const stopped = deployWait();
    expect(stopped.status).toBe(0);
    expect(stopped.output).toContain("::warning::The app container was stopped");
  }, 2_700_000);

  it("never keeps the image from moving the game user's home, even where one run as that user would", () => {
    // The entrypoint's own command, while checks run without a pause beside it.
    const move = [
      'for i in 1 2 3 4 5 6 7 8; do (while :; do sh -c "$CHECK" > /dev/null 2>&1; done) & done',
      "sleep 3",
      'usermod -u 1234 -m -d /data "$USER" > /dev/null 2>&1',
      'getent passwd "$USER" | cut -d: -f6',
      "kill $(jobs -p) 2> /dev/null; exit 0",
    ].join("\n");
    const asUser = 'gosu "$USER" sh -c "sleep 0.2"';
    // usermod reads another user's /proc/<pid>/root before it counts the process: without
    // CAP_SYS_PTRACE it can't, and moves the home whatever runs.
    expect(inImage(move, asUser)).toBe("/data");
    const ptrace = ["--cap-add", "SYS_PTRACE"];
    expect(inImage(move, asUser, ptrace)).toBe("/home/linuxgsm");
    expect(inImage(move, LINUXGSM_CHECK, ptrace)).toBe("/data");
  }, 300_000);

  it("runs no command that the game user's tmux server hands to its client as root", () => {
    const attack = [
      'mkdir -p /opt/f && printf "#!/bin/bash\\nsleep 1000\\n:\\n" > /opt/f/entrypoint-user.sh && chmod -R 755 /opt/f',
      '(cd /opt/f && exec gosu "$USER" bash entrypoint-user.sh) &',
      'g="$GAMESERVER"; d="/tmp/tmux-$(id -u "$USER")"; s="$d/$g-x"; mkdir -m 700 "$d"; chown "$USER" "$d"',
      'as() { TERM=screen gosu "$USER" tmux -S "$s" "$@"; }',
      'as new-session -d -s "$g" "sleep 1000"; as set-buffer x',
      `as set-option -s 'command-alias[100]' 'has-session=save-buffer /tmp/written ; has-session'`,
      'sleep 1; sh -c "$CHECK"; stat -c %U /tmp/written; rm -f /tmp/written',
      // The same question as root: that is what the check must not ask.
      'TERM=screen tmux -S "$s" has-session -t "=$g"; stat -c %U /tmp/written',
      "exit 0",
    ].join("\n");
    expect(inImage(attack).split("\n")).toEqual(["running", "linuxgsm", "root"]);
  }, 120_000);

  it("leaves no tmux client behind when the game's tmux server doesn't answer", () => {
    const frozen = [
      'mkdir -p /opt/f && printf "#!/bin/bash\\nsleep 1000\\n:\\n" > /opt/f/entrypoint-user.sh && chmod -R 755 /opt/f',
      '(cd /opt/f && exec gosu "$USER" bash entrypoint-user.sh) &',
      'g="$GAMESERVER"; d="/tmp/tmux-$(id -u "$USER")"; mkdir -m 700 "$d"; chown "$USER" "$d"',
      'TERM=screen gosu "$USER" tmux -S "$d/$g-x" new-session -d -s "$g" "sleep 1000"; sleep 1',
      'gosu "$USER" kill -STOP "$(pgrep -o tmux)"',
      'sh -c "$CHECK"; pgrep -c tmux',
      // Without the limit: Docker ends only the shell after 10 seconds.
      `sh -c "\${CHECK/timeout 5 /}" & sleep 8; kill -9 $!; sleep 1; pgrep -c tmux; exit 0`,
    ].join("\n");
    expect(inImage(frozen).split("\n")).toEqual(["down", "1", "2"]);
  }, 120_000);

  it("tells work before LinuxGSM's part from a wait, and gives a hung start five minutes", () => {
    const word = 'sh -c "$CHECK"';
    expect(inImage(`sleep 60 & sleep 1; ${word}; exit 0`)).toBe("down");
    expect(inImage(`python3 -c 'import time; time.sleep(60)' & sleep 1; ${word}; exit 0`)).toBe(
      "working",
    );
    const hung = [
      'printf "#!/bin/bash\\nsleep 1000\\n:\\n" > "/app/$GAMESERVER"; chmod 755 "/app/$GAMESERVER"',
      'gosu "$USER" "./$GAMESERVER" start &',
      `sleep 2; ${word}; sleep 305; ${word}; exit 0`,
    ].join("\n");
    expect(inImage(hung).split("\n")).toEqual(["working", "down"]);
  }, 600_000);
});
