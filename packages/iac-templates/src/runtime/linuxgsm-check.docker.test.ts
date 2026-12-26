/**
 * The check of `app.healthCheck.kind: linuxgsm` (#650) against LinuxGSM's real image, with its
 * smallest game (Multi Theft Auto, a download of some 30 MB), as OpsCrew's Compose file runs it: all
 * capabilities dropped but the ones the guide names, `no-new-privileges`, the deploy user's ids and
 * the game's tmux folder on its own volume. It goes through a first install, a new release, a release
 * whose start can't download LinuxGSM's files, and LinuxGSM's own `stop`.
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
import { buildGameAppPlan, MULTI_GAME_APP_SPECS } from "./__fixtures__/game-apps/plans";
import { renderCompose } from "./index";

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
    // Compose names the project after the folder's `compose.yaml`, or the folder.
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
    expect(compose("exec", "-T", "app", "pgrep", "-fa", "mta-server64")).toContain("mta-server64");

    release("v2");
    console.log("second release:", (await until((word) => word === "running", 10)).join(" > "));

    release("broken");
    await wait(150_000);
    expect(inspect("{{.State.Status}} {{.RestartCount}}")).toBe("running 0");
    expect(health().word).toBe("down");
    expect(health().status).not.toBe("healthy");

    release("v2");
    await until((word) => word === "running", 10);
    compose("exec", "-T", "app", "sh", "-c", 'gosu "$USER" "./$GAMESERVER" stop');
    await until((word) => word === "stopped", 2);
    expect(inspect("{{.State.Status}}")).toBe("running");
  }, 2_700_000);
});
