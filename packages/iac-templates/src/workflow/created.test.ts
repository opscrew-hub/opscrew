// Feature 100 (T10020): what the created servers run, and how a deploy, a rollback and a canary
// treat them (ADR 0042, amendment of 2026-12-23, points 10 and 11). The scripts run in a real shell
// against a fake `docker`.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { renderEdgeSite, renderRuntimeFiles, renderServerCompose } from "../runtime";
import { poolPlan, scalingPlan } from "./__fixtures__/scaling";
import {
  bringCreatedCommands,
  CREATED_COPIES_PROGRAM,
  CREATED_GATE,
  CREATED_SERVER_ADDRESS,
  CREATED_SERVER_NAME,
  CREATED_SET,
  createdEnvFiles,
  createdServices,
} from "./created";
import { ACTIVE_COPIES_FILE, renderWorkflowFiles, rollbackCommands, switchCommands } from "./index";

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const OLD = `ghcr.io/acme/shop@sha256:${"0".repeat(64)}`;
const NEW = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;

/** The rendered files of `plan` in `created/`, by name. */
function created(plan: DeployPlan): Record<string, string> {
  return Object.fromEntries(
    renderRuntimeFiles(plan)
      .filter((file) => file.path.startsWith("opscrew/runtime/created/"))
      .map((file) => [file.path.split("/").at(-1) ?? "", file.content]),
  );
}

/** A server's folder of the app, with a `docker` that starts everything it is asked to. */
class Host {
  readonly root = mkdtempSync(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-created-"));
  readonly app = join(this.root, "apps", "shop");

  constructor(plan?: DeployPlan) {
    onTestFinished(() => rmSync(this.root, { recursive: true, force: true }));
    const bin = join(this.root, "bin");
    for (const dir of [bin, this.app, join(this.root, "edge", "sites")]) {
      mkdirSync(dir, { recursive: true });
    }
    this.write(".env", `APP_IMAGE=${OLD}\n`);
    if (plan !== undefined) {
      this.write("edge/compose.yaml", "x-opscrew-edge-version: 10\nservices: {}\n");
      const site = renderEdgeSite(plan, { originTls: { hostnames: ["shop.example.com"] } });
      for (const file of site)
        this.write(`edge/sites/${file.path.split("/").at(-1)}`, file.content);
      this.upload(plan, "first");
    }
    const shims: Record<string, string> = {
      flock: "exit 0",
      sleep: "exit 0",
      curl: '[ -z "$FAKE_UNHEALTHY" ] || exit 22',
      docker: `
printf '%s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = inspect ]; then
  case "$3" in
    *State.Running*) case "$4" in *stopped*) echo false ;; *) echo true ;; esac ;;
    *State.Status*) if [ -n "$FAKE_WORKER_STOPS" ]; then echo exited:0; else echo running:0; fi ;;
    *RestartCount*) echo 0 ;;
    *Name*) echo "/shop-app-2" ;;
  esac
  exit 0
fi
if [ "$1" = rm ]; then
  shift
  for id in "$@"; do
    if [ -f "$FAKE_LOG.ids" ]; then grep -vxF "$id" "$FAKE_LOG.ids" > "$FAKE_LOG.new"; mv "$FAKE_LOG.new" "$FAKE_LOG.ids"; fi
  done
  exit 0
fi
[ "$1" = compose ] || exit 0
shift
while [ $# -gt 0 ]; do case "$1" in -p | -f | --profile) shift 2 ;; *) break ;; esac; done
cmd="$1"; shift
case "$cmd $*" in
  "ps "*) if [ -f "$FAKE_LOG.ids" ]; then cat "$FAKE_LOG.ids"; elif [ -n "$FAKE_IDS" ]; then for id in $FAKE_IDS; do echo "$id"; done; fi ;;
  "up "*" app") { [ -f "$FAKE_LOG.ids" ] && cat "$FAKE_LOG.ids"; echo new; } > "$FAKE_LOG.up"; mv "$FAKE_LOG.up" "$FAKE_LOG.ids" ;;
  exec*"list --json"*) echo '{}' ;;
  exec*" deploy "*) [ -z "$FAKE_DEPLOY_FAILS" ] ;;
  port*) echo "10.200.4.18:18090" ;;
esac`,
    };
    for (const [name, body] of Object.entries(shims)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
  }

  /** What a deploy's upload brings for the created servers, its settings marked `values`. */
  upload(plan: DeployPlan, values: string): void {
    for (const [name, text] of Object.entries(created(plan))) this.write(`created/${name}`, text);
    for (const { file } of createdEnvFiles(plan)) this.write(file, `VALUES=${values}\n`);
  }

  write(path: string, text: string): void {
    const file = join(this.app, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  read(path: string): string {
    return readFileSync(join(this.app, path), "utf8");
  }

  /** The release and the settings the created servers follow now, or why there is none. */
  follows(): string {
    if (!existsSync(join(this.app, CREATED_SET, "image"))) return "nothing";
    const image = this.read(`${CREATED_SET}/image`).trim();
    return `${image === NEW ? "new" : image === OLD ? "old" : image} ${this.read(`${CREATED_SET}/app.env`).trim().slice("VALUES=".length)}`;
  }

  site(): string {
    return readFileSync(join(this.root, "edge", "sites", "shop.caddy"), "utf8");
  }

  log(): string {
    const file = join(this.root, "docker.log");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  run(script: string, args: readonly string[], env: Record<string, string> = {}) {
    const posix = (path: string) => path.replaceAll("\\", "/");
    return spawnSync("sh", ["-s", "--", ...args], {
      input: script,
      encoding: "utf8",
      cwd: this.app,
      env: {
        ...process.env,
        PATH: `${join(this.root, "bin")}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        OPSCREW_APPS_DIR: posix(join(this.root, "apps")),
        OPSCREW_EDGE_DIR: posix(join(this.root, "edge")),
        FAKE_LOG: posix(join(this.root, "docker.log")),
        ...env,
      },
    });
  }

  deploy(plan: DeployPlan, args: readonly string[] = [NEW, "deploy"], env = {}) {
    return this.run(switchCommands(plan, []).join("\n"), args, env);
  }

  rollback(plan: DeployPlan) {
    return this.run(rollbackCommands(plan).join("\n"), [NEW]);
  }
}

describe("what the created servers run (feature 100)", () => {
  it("is nothing for an app without a pool, in its files, scripts and workflow", () => {
    const plan = scalingPlan({ canary: true });
    expect(createdServices(plan)).toEqual([]);
    expect(createdEnvFiles(plan)).toEqual([]);
    expect(created(plan)).toEqual({});
    const [workflow] = renderWorkflowFiles(plan, testContext());
    const text = [
      ...switchCommands(plan, []),
      ...rollbackCommands(plan),
      workflow?.content ?? "",
    ].join("\n");
    expect(text).not.toMatch(/OPSCREW_POOL|controllers\/created|created-copies|created server/);
  });

  it("is a Compose file and a start script for each service on them", () => {
    expect(Object.keys(created(poolPlan())).sort()).toEqual([
      "app.compose.yaml",
      "app.start.sh",
      "mailer.compose.yaml",
      "mailer.start.sh",
    ]);
    expect(Object.keys(created(poolPlan({ webPool: false }))).sort()).toEqual([
      "mailer.compose.yaml",
      "mailer.start.sh",
    ]);
  });

  it("is what a kept copy runs, plus the folder without which nothing starts again by itself", () => {
    const kept = JSON.parse(
      JSON.stringify(
        parse(renderServerCompose(scalingPlan({ scaled: false }), "web-2").content),
      ).replaceAll("10.200.4.2:", `${CREATED_SERVER_ADDRESS}:`),
    );
    const files = created(poolPlan({ canary: true }));
    const web = parse(files["app.compose.yaml"] ?? "");
    const worker = parse(files["mailer.compose.yaml"] ?? "");
    const gate = {
      type: "bind",
      source: CREATED_GATE,
      target: "/.opscrew",
      read_only: true,
      bind: { create_host_path: false },
    };
    expect(web.services).toEqual({
      app: { ...kept.services.app, volumes: [...(kept.services.app.volumes ?? []), gate] },
      "app-proxy": kept.services["app-proxy"],
    });
    expect(worker.services).toEqual({
      mailer: { ...kept.services.mailer, volumes: [...(kept.services.mailer.volumes ?? []), gate] },
    });
  });

  it("leaves the server's name and address for the app's server to fill in", () => {
    const files = created(poolPlan());
    expect(files["app.compose.yaml"]).toContain(CREATED_SERVER_ADDRESS);
    expect(files["app.start.sh"]).toContain(CREATED_SERVER_ADDRESS);
    for (const service of ["app", "mailer"]) {
      expect(files[`${service}.start.sh`]).toContain(CREATED_SERVER_NAME);
    }
    for (const [name, text] of Object.entries(files)) {
      expect(text, name).not.toMatch(/10\.200\.4\.|web-8|job-8/);
    }
  });
});

describe.skipIf(!SH_OK)("the start script on a created server", () => {
  /** Runs `service`'s start script there, with the server's name and address in it. */
  const start = (service: string, env: Record<string, string> = {}) => {
    const host = new Host();
    const script = (created(poolPlan())[`${service}.start.sh`] ?? "")
      .replaceAll(CREATED_SERVER_NAME, "web-8")
      .replaceAll(CREATED_SERVER_ADDRESS, "10.200.4.18");
    const res = host.run(script, ["localhost/opscrew/shop-web-8:1"], env);
    return { host, res };
  };
  const image = "APP_IMAGE=localhost/opscrew/shop-web-8:1";

  it("starts a first web copy and checks it over the private network", () => {
    const { host, res } = start("app");
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(host.read(".env").trim()).toBe(image);
    expect(host.log()).toContain("--scale app=1 app");
  });

  it("removes the containers that don't run before it starts the new one", () => {
    const { host, res } = start("app", { FAKE_IDS: "stopped-1" });
    expect(res.status).toBe(0);
    const log = host.log().split("\n");
    expect(log.indexOf("rm -f stopped-1")).toBeGreaterThan(-1);
    expect(log.indexOf("rm -f stopped-1")).toBeLessThan(
      log.findIndex((l) => l.includes("--scale")),
    );
  });

  it("keeps the version before when the new one is not healthy, and says so", () => {
    const { host, res } = start("app", { FAKE_DEPLOY_FAILS: "1" });
    expect(res.status).toBe(1);
    expect(host.read(".env").trim()).toBe(`APP_IMAGE=${OLD}`);
    expect(res.stdout).toContain(
      "did not pass its health check (GET /api/health) on the server web-8",
    );
  });

  it("fails when nothing answers on the private address", () => {
    const { res } = start("app", { FAKE_UNHEALTHY: "1" });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("on the server web-8");
  });

  it("starts a worker and checks that it keeps running", () => {
    const { host, res } = start("mailer", { FAKE_IDS: "w1" });
    expect(res.status).toBe(0);
    expect(host.read(".env").trim()).toBe(image);
    const stops = start("mailer", { FAKE_IDS: "w1", FAKE_WORKER_STOPS: "1" }).res;
    expect(stops.status).toBe(1);
    expect(stops.stdout).toContain(
      "The worker mailer stopped right after its start on the server web-8",
    );
  });
});

describe.skipIf(!SH_OK)("a deploy with a pool", () => {
  const plan = poolPlan();

  it("has the created servers follow the release once the app runs it", () => {
    const host = new Host(plan);
    const res = host.deploy(plan);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(host.follows()).toBe("new first");
    expect(readdirSync(join(host.app, CREATED_SET)).sort()).toEqual([
      "app.compose.yaml",
      "app.env",
      "app.start.sh",
      "image",
      "mailer.compose.yaml",
      "mailer.start.sh",
    ]);
  });

  it("leaves them on the one before when it fails, and nothing for the rollback to put back", () => {
    const host = new Host(plan);
    expect(host.deploy(plan, [OLD, "deploy"]).status).toBe(0);
    host.upload(plan, "second");
    expect(host.deploy(plan, [NEW, "deploy"], { FAKE_DEPLOY_FAILS: "1" }).status).toBe(1);
    expect(host.follows()).toBe("old first");
    host.rollback(plan);
    expect(host.follows()).toBe("old first");
  });

  it("puts the release and settings from before back with the rollback", () => {
    const host = new Host(plan);
    expect(host.deploy(plan, [OLD, "deploy"]).status).toBe(0);
    host.upload(plan, "second");
    expect(host.deploy(plan).status).toBe(0);
    expect(host.follows()).toBe("new second");
    host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
    const back = host.rollback(plan);
    expect(back.stdout.trim().split("\n").at(-1)).toBe("restored");
    expect(host.follows()).toBe("old first");
  });

  it("leaves them nothing to follow when the pool's first deploy is rolled back", () => {
    const host = new Host(plan);
    expect(host.deploy(plan).status).toBe(0);
    host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
    expect(host.rollback(plan).stdout).toContain("restored");
    expect(host.follows()).toBe("nothing");
  });

  it("a crash-loop rollback on the server changes their image, not their settings", () => {
    const host = new Host(plan);
    expect(host.deploy(plan).status).toBe(0);
    // An upload whose deploy never started.
    host.upload(plan, "unused");
    const res = host.deploy(plan, [OLD, "rollback"], { OPSCREW_CONTROLLER_ROLLBACK: "1" });
    expect(res.status).toBe(0);
    expect(host.follows()).toBe("old first");
  });

  it("gives a created web copy traffic only while the controller lists it", () => {
    const both = poolPlan({ keptWeb: true });
    const kept = "10.200.4.2:18090";
    for (const [list, upstreams] of [
      [undefined, [kept]],
      ["web-2\nweb-9\n", [kept, "10.200.4.19:18090"]],
      ["web-8\n", ["10.200.4.18:18090"]],
      ["", []],
    ] as const) {
      const host = new Host(both);
      if (list !== undefined) host.write(ACTIVE_COPIES_FILE, list);
      expect(host.deploy(both).status).toBe(0);
      expect(host.site()).toMatch(
        new RegExp(
          `reverse_proxy ${["shop-kamal-proxy:80", ...upstreams].join(" ").replaceAll(".", "\\.")} \\{`,
        ),
      );
    }
  });

  it("the controller changes the upstreams through the kept start script, with no kept copy too", () => {
    const host = new Host(plan);
    host.write(ACTIVE_COPIES_FILE, "web-8\n");
    const res = host.deploy(plan, ["upstreams"], { OPSCREW_CONTROLLER_LOCKED: "1" });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(host.site()).toContain("reverse_proxy shop-kamal-proxy:80 10.200.4.18:18090 {");
    expect(host.read(".env").trim()).toBe(`APP_IMAGE=${OLD}`);
    expect(host.follows()).toBe("nothing");
  });
});

describe.skipIf(!SH_OK)("a canary with a pool", () => {
  const plan = poolPlan({ canary: true });

  it("is refused, changing nothing, while a created server gets visitors", () => {
    const host = new Host(plan);
    host.write(ACTIVE_COPIES_FILE, "web-9\n");
    const res = host.deploy(plan, [NEW, "canary", "10"], { FAKE_IDS: "p1" });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(
      /^::error::A server the autoscaling controller created \(web-9\) gets visitors, and a canary can't run there, so OpsCrew changed nothing\. Wait until .* set scaling\.autoscale\.minCopies and maxCopies to 1, with allowScaleInRemoval: true, in opscrew\/plan\.yaml, run opscrew provision, .* set both back after it\./m,
    );
    expect(host.log()).not.toMatch(/ pull| up /);
  });

  it("starts once they are gone, and leaves what they follow as it is", () => {
    for (const list of [undefined, "", "web-2\n"]) {
      const host = new Host(plan);
      expect(host.deploy(plan, [OLD, "deploy"]).status).toBe(0);
      if (list !== undefined) host.write(ACTIVE_COPIES_FILE, list);
      host.upload(plan, "canary");
      const res = host.deploy(plan, [NEW, "canary", "10"], { FAKE_IDS: "p1" });
      expect(res.stdout).not.toContain("::error::");
      expect(res.status).toBe(0);
      expect(host.follows()).toBe("old first");
    }
  });

  it("never stops a deploy or a rollback", () => {
    const host = new Host(plan);
    host.write(ACTIVE_COPIES_FILE, "web-9\n");
    expect(host.deploy(plan).status).toBe(0);
    expect(host.deploy(plan, [OLD, "rollback"]).status).toBe(0);
    expect(host.follows()).toBe("old first");
  });
});

describe("the deploy workflow with a pool", () => {
  const plan = poolPlan();
  const workflow = (p: DeployPlan) =>
    renderWorkflowFiles(p, testContext())
      .map((file) => file.content)
      .join("\n");
  const steps = (p: DeployPlan) =>
    parse(renderWorkflowFiles(p, testContext())[0]?.content ?? "").jobs.deploy.steps as {
      name?: string;
      if?: string;
      run?: string;
      env?: Record<string, string>;
    }[];

  it("uploads what the created servers run and their settings to the app's server only", () => {
    const upload = steps(plan).find((s) => s.name === "Upload runtime files and environment");
    expect(upload?.run).toContain("opscrew/runtime/created ");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub's syntax.
    expect(upload?.env?.OPSCREW_POOL_APP_ENV).toBe("${{ secrets.OPSCREW_POOL_APP_ENV }}");
    expect(upload?.run).toContain("umask 077 && cat > /srv/apps/shop/.upload/created/app.env");
    const files = (upload?.run ?? "").split("\n");
    expect(files.findIndex((l) => l.includes("scp -r"))).toBeLessThan(
      files.findIndex((l) => l.includes("created/app.env")),
    );
  });

  it("asks the app's server to bring them, last, whatever came of the deploy, and never fails", () => {
    const last = steps(plan).at(-1);
    expect(last?.name).toBe("Bring the copies on created servers to this release");
    expect(last?.if).toBe("always() && steps.start.outcome != 'skipped'");
    expect(last?.run).toContain(`sh ${CREATED_COPIES_PROGRAM} shop bring-all 900`);
    expect(last?.run).toMatch(/\|\| echo "::warning::OpsCrew could not finish bringing[^\n]*$/m);
  });

  it("shows what app says of a server it couldn't bring as a warning on the run", () => {
    const host = new Host();
    const commands = bringCreatedCommands(plan)
      .join("\n")
      .replaceAll(CREATED_COPIES_PROGRAM, "./copies.sh");
    // No pool is installed yet.
    expect(host.run(commands, [])).toMatchObject({ status: 0, stdout: "" });
    host.write("copies.sh", 'echo "web-8 runs $3."\necho "warning: $1 $2"\nexit 1\n');
    expect(host.run(commands, [])).toMatchObject({
      status: 0,
      stdout: "web-8 runs 900.\n::warning::shop bring-all\n",
    });
  });

  it("connects to no created server and has no token of the pool", () => {
    const text = workflow(plan);
    // The proxy's upstreams are all it knows of them, for the site it installs on the app's server.
    expect(text).not.toMatch(/(@|HOST:? ?)10\.200\.4\.(18|19|20)/);
    expect(text).not.toContain("10.200.4.20");
    expect(text).not.toMatch(/SERVER_(WEB_8|WEB_9|JOB_8)|HCLOUD|controller-token|POOL_TOKEN/);
  });
});
