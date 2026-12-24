// Feature 100 (T10020): the one command `app` can run on a created server, in a real shell against a
// fake `docker` (ADR 0042, amendment of 2026-12-23, points 10 and 11).
import { spawnSync } from "node:child_process";
import { chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import { ed25519PublicKey } from "./__fixtures__/helpers";
import { ShellHarness } from "./__fixtures__/shell-harness";
import {
  COPY_CONTROL_BUSY_EXIT,
  COPY_CONTROL_IDLE_WORKERS_REL,
  COPY_CONTROL_SCRIPT,
  CopyControlStatsSchema,
  CopyControlStatusSchema,
  CopyControlWorkerStatusSchema,
  renderCopyControlScript,
} from "./copy-control";
import {
  CREATED_BOOT_FILE,
  CREATED_COPY_FAILED_EXIT,
  CREATED_COPY_SCRIPT,
  CREATED_RUN_DIR,
  createdCopyKeyLine,
  createdImageName,
  renderCreatedCopyScript,
} from "./created-copy";

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const hex = (digit: string) => digit.repeat(64);
const STAMP = hex("a");
const BOOT = hex("b");
const IMAGE = createdImageName("shop", "web-8", hex("c"));
const APP = "/srv/apps/shop";
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** A created server that runs `service`, with the containers `state` says. */
class CreatedServer {
  readonly h = new ShellHarness();

  constructor(
    private readonly service: string,
    state: { runs?: boolean; images?: readonly string[] } = {},
  ) {
    onTestFinished(() => this.h.dispose());
    this.h.write(CREATED_COPY_SCRIPT, this.h.rooted(renderCreatedCopyScript()));
    this.h.write(COPY_CONTROL_SCRIPT, this.h.rooted(renderCopyControlScript({ workers: true })));
    chmodSync(this.h.native(COPY_CONTROL_SCRIPT), 0o755);
    this.h.write(`${APP}/.keep`, "");
    this.h.write(`${CREATED_RUN_DIR}/.keep`, "");
    this.h.write(CREATED_BOOT_FILE, `${BOOT}\n`);
    this.h.write("/var/lib/opscrew-ready", "");
    this.h.write("/state/images", (state.images ?? [IMAGE]).map((i) => `${i}\n`).join(""));
    if (state.runs === true) this.h.write("/state/up", "c1\n");
    this.h.stub("flock", '[ ! -f "$S/busy" ]', { log: false });
    this.h.stub(
      "docker",
      `case "$1" in
  ps) cat "$S/up" 2>/dev/null || true ;;
  image) grep -qxF "$3" "$S/images" ;;
  images) cat "$S/images" ;;
  rmi) grep -vxF "$2" "$S/images" > "$S/images.new"; mv "$S/images.new" "$S/images" ;;
  load) cat > "$S/loaded" ;;
  inspect) echo "true 0" ;;
  compose) : ;;
esac`,
    );
  }

  /** `command` as `app` sends it, through the key line's own command. */
  ask(command: string | undefined, input = "", args: readonly string[] = ["shop", this.service]) {
    const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
    delete env.SSH_ORIGINAL_COMMAND;
    if (command !== undefined) env.SSH_ORIGINAL_COMMAND = command;
    return spawnSync(
      "sh",
      [
        "-c",
        'PATH="$1/bin:/usr/bin:/bin"; export PATH; shift; exec sh "$@"',
        "_",
        this.h.root,
        this.h.posix(CREATED_COPY_SCRIPT),
        ...args,
      ],
      { cwd: join(this.h.dir, "work"), encoding: "utf8", env, input },
    );
  }

  /** Sends the copy's files, its start script doing what `start` says. */
  put(start = "exit 0", files: Record<string, string> = {}, stamp = STAMP) {
    const all = { "compose.yaml": "services: {}\n", "start.sh": `${start}\n`, ...files };
    const lines = Object.entries(all).map(([name, text]) => `${name} ${b64(text)}\n`);
    return this.ask(`put ${stamp}`, `${lines.join("")}end\n`);
  }

  about(image?: string): string[] {
    return this.ask(image === undefined ? "about" : `about ${image}`)
      .stdout.trim()
      .split(" ");
  }
}

describe("the key line of a created server", () => {
  it("allows only this command, for one app and one service", () => {
    const key = ed25519PublicKey();
    const bare = key.split(" ").slice(0, 2).join(" ");
    expect(createdCopyKeyLine(key, "shop", "mailer")).toBe(
      `restrict,command="/usr/local/sbin/opscrew-created-copy shop mailer" ${bare} opscrew-copy-control:shop`,
    );
    for (const service of ["", "a b", 'a"', "A", "-a"]) {
      expect(() => createdCopyKeyLine(key, "shop", service)).toThrow();
    }
  });
});

describe.skipIf(!SH_OK)("what a created server answers", () => {
  it("says which first-boot file made it, what it runs, and whether the image is there", () => {
    const fresh = new CreatedServer("app", { images: [] });
    expect(fresh.about()).toEqual(["created", "1", BOOT, "-", "stopped", "-"]);
    expect(fresh.about(IMAGE).at(-1)).toBe("no");
    const runs = new CreatedServer("app", { runs: true });
    runs.h.write(`${CREATED_RUN_DIR}/stamp`, `${STAMP}\n`);
    expect(runs.about(IMAGE)).toEqual(["created", "1", BOOT, STAMP, "running", "yes"]);
  });

  it("answers nothing until its first boot is over, which can end with a restart", () => {
    const server = new CreatedServer("app");
    unlinkSync(server.h.native("/var/lib/opscrew-ready"));
    for (const command of ["about", "load", `put ${STAMP}`, `use ${STAMP} ${IMAGE} start`]) {
      const res = server.ask(command);
      expect(res.status, command).toBe(3);
      expect(res.stderr, command).toContain("first-boot");
    }
    server.h.write("/var/lib/opscrew-ready", "");
    server.h.write("/run/opscrew-reboot-pending", "");
    expect(server.ask("about").status).toBe(3);
    unlinkSync(server.h.native("/run/opscrew-reboot-pending"));
    expect(server.ask("about").status).toBe(0);
  });

  it("says that a worker ends its last job, which takes no other", () => {
    const server = new CreatedServer("mailer", { runs: true });
    server.h.write(`${APP}/${COPY_CONTROL_IDLE_WORKERS_REL}/mailer`, "");
    expect(server.about()[4]).toBe("ending");
  });

  it("answers as a stopped copy before anything was sent to it", () => {
    const web = new CreatedServer("app");
    expect(CopyControlStatusSchema.parse(JSON.parse(web.ask("status").stdout))).toEqual({
      app: "shop",
      running: false,
      status: "missing",
      restarts: 0,
    });
    expect(CopyControlStatsSchema.parse(JSON.parse(web.ask("stats").stdout)).running).toBe(false);
    expect(web.ask("stop").status).toBe(0);
    const worker = new CreatedServer("mailer");
    expect(
      CopyControlWorkerStatusSchema.parse(JSON.parse(worker.ask("worker-status mailer").stdout)),
    ).toEqual({ app: "shop", worker: "mailer", containers: 0, running: 0, exitCode: null });
    expect(worker.ask("worker-stop mailer").status).toBe(0);
  });

  it("answers through the copy command once it has a copy", () => {
    const worker = new CreatedServer("mailer", { runs: true });
    worker.h.write(`${APP}/compose.yaml`, "services: {}\n");
    expect(JSON.parse(worker.ask("worker-status mailer").stdout)).toMatchObject({ running: 1 });
    expect(JSON.parse(worker.ask("worker-stop mailer").stdout)).toMatchObject({ action: "stop" });
    expect(worker.about()[4]).toBe("ending");
  });

  it("refuses every other command, changing nothing", () => {
    const server = new CreatedServer("app", { runs: true });
    for (const command of [
      undefined,
      "",
      "sh",
      "start",
      `start ${IMAGE}`,
      "about  x",
      "about; id",
      "about ghcr.io/acme/shop:1",
      `about ${createdImageName("other", "web-8", hex("c"))}`,
      "put",
      "put abc",
      `use ${STAMP} ${IMAGE}`,
      `use ${STAMP} ${IMAGE} again`,
      `use ../x ${IMAGE} keep`,
      "worker-status app",
      "worker-start app",
      "load x",
    ]) {
      const res = server.ask(command);
      expect(res.status, String(command)).toBe(2);
      expect(res.stderr, String(command)).toContain("refused");
    }
    const worker = new CreatedServer("mailer");
    for (const command of ["status", "stop", "worker-stop reports", "worker-start mailer"]) {
      expect(worker.ask(command).status, command).toBe(2);
    }
    for (const args of [
      ["shop"],
      ["shop", "app", "x"],
      ["../x", "app"],
      ["shop", "a/b"],
      ["other", "app"],
    ]) {
      expect(server.ask("about", "", args).status).toBe(2);
    }
    expect(server.h.calls().filter((call) => !call.startsWith("docker ps"))).toEqual([]);
  });
});

describe.skipIf(!SH_OK)("bringing a created server to a release", () => {
  it("takes the image and the files on stdin, and switches a copy that runs", () => {
    const secret = fakeSecret("generic-password");
    const server = new CreatedServer("app", { runs: true });
    server.h.write(`${APP}/worker.db.env`, "OLD=1\n");
    expect(server.ask("load", "an image").status).toBe(0);
    expect(server.h.read("/state/loaded")).toBe("an image");
    const put = server.put('echo "$1" > ran', { "app.env": `KEY=${secret}\n` });
    expect(put.status).toBe(0);
    // Until it is told to use them, nothing of what it runs changed.
    expect(server.h.exists(`${APP}/compose.yaml`)).toBe(false);
    const res = server.ask(`use ${STAMP} ${IMAGE} keep`);
    expect(res.status).toBe(0);
    expect(server.h.read(`${APP}/ran`)?.trim()).toBe(IMAGE);
    expect(server.h.read(`${APP}/app.env`)).toBe(`KEY=${secret}\n`);
    expect(server.h.exists(`${APP}/worker.db.env`)).toBe(false);
    expect(server.h.exists(`${CREATED_RUN_DIR}/on`)).toBe(true);
    expect(server.about()[3]).toBe(STAMP);
    expect(put.stdout + put.stderr + res.stdout + res.stderr).not.toContain(secret);
    expect(server.h.calls().join("\n")).not.toContain(secret);
  });

  it("removes the images of the releases before it", () => {
    const before = createdImageName("shop", "web-8", hex("d"));
    const server = new CreatedServer("app", { runs: true, images: [before, IMAGE] });
    server.put();
    expect(server.ask(`use ${STAMP} ${IMAGE} keep`).status).toBe(0);
    expect(server.h.read("/state/images")).toBe(`${IMAGE}\n`);
  });

  it("never starts one that was stopped meanwhile, unless it is told to", () => {
    const server = new CreatedServer("mailer");
    const idle = `${APP}/${COPY_CONTROL_IDLE_WORKERS_REL}/mailer`;
    server.h.write(idle, "");
    server.put("echo started > ran");
    expect(JSON.parse(server.ask(`use ${STAMP} ${IMAGE} keep`).stdout).action).toBe("none");
    server.h.write("/state/up", "c1\n");
    expect(JSON.parse(server.ask(`use ${STAMP} ${IMAGE} keep`).stdout).action).toBe("none");
    expect(server.h.exists(`${APP}/ran`)).toBe(false);
    expect(server.ask(`use ${STAMP} ${IMAGE} start`).status).toBe(0);
    expect(server.h.exists(`${APP}/ran`)).toBe(true);
    expect(server.h.exists(idle)).toBe(false);
  });

  it("is on nothing after a start that failed, and says only what the start script itself said", () => {
    const secret = fakeSecret("generic-password");
    const server = new CreatedServer("app", { runs: true });
    server.h.write(`${CREATED_RUN_DIR}/stamp`, `${hex("e")}\n`);
    server.put(
      `echo "line 3: unexpected character in ${secret}" >&2; echo "why: It is not healthy."; exit 1`,
    );
    const res = server.ask(`use ${STAMP} ${IMAGE} keep`);
    expect(res.status).toBe(CREATED_COPY_FAILED_EXIT);
    expect(res.stdout).toBe("It is not healthy.\n");
    expect(res.stderr).toBe("");
    expect(server.about()[3]).toBe("-");
    // It can be tried again without sending anything anew.
    expect(server.ask(`use ${STAMP} ${IMAGE} keep`).status).toBe(CREATED_COPY_FAILED_EXIT);
    server.put(`echo "${secret}"; exit 1`);
    expect(server.ask(`use ${STAMP} ${IMAGE} keep`).stdout).toBe("Docker didn't start it.\n");
  });

  it("never uses files that were cut off, or others than it is told", () => {
    const server = new CreatedServer("app", { runs: true });
    expect(
      server.ask(`put ${STAMP}`, `compose.yaml ${b64("x")}\nstart.sh ${b64("x")}\n`).status,
    ).toBe(2);
    expect(server.ask(`put ${STAMP}`, `start.sh ${b64("x")}\nend\n`).status).toBe(2);
    expect(server.ask(`put ${STAMP}`, `../../x ${b64("x")}\nend\n`).status).toBe(2);
    expect(server.ask(`use ${STAMP} ${IMAGE} keep`).status).toBe(3);
    server.put("exit 0", {}, hex("f"));
    expect(server.ask(`use ${STAMP} ${IMAGE} keep`).status).toBe(3);
    expect(server.h.exists(`${APP}/compose.yaml`)).toBe(false);
  });

  it("needs the image there first", () => {
    const server = new CreatedServer("app", { runs: true, images: [] });
    server.put();
    const res = server.ask(`use ${STAMP} ${IMAGE} keep`);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("image-missing");
  });

  it("says that it is at work when a start or a stop is", () => {
    const server = new CreatedServer("app", { runs: true });
    server.put();
    server.h.write("/state/busy", "");
    expect(server.ask(`use ${STAMP} ${IMAGE} keep`).status).toBe(COPY_CONTROL_BUSY_EXIT);
    expect(server.about()[4]).toBe("running");
  });
});
