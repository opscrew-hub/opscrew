// Feature 100 (T10005): a deploy, a canary and a rollback keep a worker the controller stopped
// stopped, and on the right release. The scripts run in a real shell against a fake `docker`.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COPY_CONTROL_BUSY_EXIT, renderCopyControlScript } from "@opscrew/connector-ssh-host";
import { APP_SERVER, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it, onTestFinished } from "vitest";
import { renderEdgeSite } from "../runtime";
import {
  ACTIVE_WORKERS_DIR,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  copyServerRollbackCommands,
  copyServerSwitchCommands,
  renderWorkflowFiles,
  rollbackCommands,
  switchCommands,
} from "./index";
import { IDLE_WORKERS_DIR } from "./switch";

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const OLD = `ghcr.io/acme/shop@sha256:${"0".repeat(64)}`;
const NEW = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const key = () => randomBytes(32).toString("base64");

/** Worker `mailer` runs on app, w-2 and the web copy web-2 and scales; `reports` runs on app. */
function plan(o: { scaled?: boolean; canary?: boolean; web?: string[] } = {}): DeployPlan {
  const web = o.web ?? ["web-2"];
  const extra = (name: string) => ({
    name,
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cpx22",
      backups: false,
    },
  });
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-05T10:00:00.000Z",
    updatedAt: "2026-12-05T10:00:00.000Z",
    app: {
      name: "shop",
      port: 3000,
      healthPath: "/api/health",
      buildContext: ".",
      dockerfile: "Dockerfile",
      memoryMb: 512,
      maxBodyMb: 100,
      servers: web,
      env: [],
    },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cpx22",
      image: "ubuntu-24.04",
      backups: true,
      edge: "caddy",
    },
    servers: [...web, "w-2"].map(extra),
    network: {
      range: "10.200.4.0/24",
      members: [APP_SERVER, ...web, "w-2"].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: key(),
      })),
    },
    scaling: {
      loadBalancer: { kind: "edge" },
      ...(o.canary === true ? { canary: { enabled: true } } : {}),
      ...(o.scaled === false
        ? {}
        : {
            workerAutoscale: {
              monthlyBudgetCap: { amount: 60, currency: "EUR" },
              workers: [
                {
                  worker: "mailer",
                  copies: ["w-2", "web-2"],
                  maxCopies: 3,
                  backlog: {
                    command: "node backlog.js",
                    unit: "jobs",
                    scaleOutAbove: 100,
                    scaleInBelow: 5,
                  },
                  monthlyShare: { amount: 20, currency: "EUR" },
                },
              ],
            },
          }),
    },
    deploy: { strategy: "rolling", drainSeconds: 15 },
    processes: {
      workers: [
        { name: "mailer", command: "node mailer.js", source: "user", servers: ["w-2", "web-2"] },
        { name: "reports", command: "node reports.js", source: "user" },
      ],
      cron: [],
    },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 24, currency: "EUR" },
      breakdown: [{ item: "servers", monthly: { amount: 24, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-05T00:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "tofu", dir: "opscrew/infra/prod", stateEncryption: true },
    dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
    cicd: {
      provider: "github-actions",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      registry: "ghcr",
      branch: "main",
    },
    security: {
      sshAllowedCidrs: ["0.0.0.0/0", "::/0"],
      httpAllowedFrom: "edge",
      wafCustomRules: true,
      imageScan: true,
    },
    supplyChain: { sign: false },
    approvals: [],
    deployment: {},
  });
}

type Container = { state: "running" | "created" | "exited"; image: string };

/**
 * A folder of the app and a `docker` that keeps one container per service in files. `up -d` and
 * `up --no-start` create it again on `$APP_IMAGE`; a one-off container of `mailer` (a backlog
 * reading, so only where it scales: `withoutReading`) exists, which only a list that leaves one-offs
 * out may miss.
 */
class Host {
  readonly root = mkdtempSync(
    join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-active-workers-"),
  );
  readonly app = join(this.root, "apps", "shop");
  private readonly containers = join(this.root, "containers");

  constructor(containers: Record<string, Container>) {
    onTestFinished(() => rmSync(this.root, { recursive: true, force: true }));
    const bin = join(this.root, "bin");
    for (const dir of [bin, this.app, join(this.root, "edge", "sites"), this.containers]) {
      mkdirSync(dir, { recursive: true });
    }
    for (const [name, c] of Object.entries(containers)) {
      writeFileSync(join(this.containers, name), `${c.state} ${c.image}\n`);
    }
    this.write(".env", `APP_IMAGE=${OLD}\n`);
    this.write("edge/compose.yaml", "x-opscrew-edge-version: 10\nservices: {}\n");
    for (const file of renderEdgeSite(plan(), { originTls: { hostnames: ["shop.example.com"] } })) {
      this.write(`edge/sites/${file.path.split("/").at(-1)}`, file.content);
    }
    const shims: Record<string, string> = {
      flock: "exit 0",
      sleep: "exit 0",
      curl: "exit 0",
      docker: `
D="$FAKE_CONTAINERS"
printf '%s\\n' "$*" >> "$D/../docker.log"
running() { [ -f "$D/$1" ] && grep -q '^running ' "$D/$1"; }
if [ "$1" = ps ]; then
  for word in "$@"; do case "$word" in label=com.docker.compose.service=*) s="\${word##*=}" ;; esac; done
  case "$*" in *label=com.docker.compose.oneoff=False*) ;; *) echo "$s-oneoff" ;; esac
  if [ -f "$D/$s" ]; then echo "$s"; fi
  exit 0
fi
if [ "$1" = inspect ]; then
  for id in "$@"; do :; done
  st=exited
  if running "$id"; then st=running; fi
  case "$3" in
    *State.Status*) echo "$st:0" ;;
    *RestartCount*) echo 0 ;;
    *Name*) echo "/shop-$id-1" ;;
    *) echo running ;;
  esac
  exit 0
fi
[ "$1" = compose ] || exit 0
shift
while [ $# -gt 0 ]; do case "$1" in -p | -f | --profile) shift 2 ;; *) break ;; esac; done
cmd="$1"; shift
case "$cmd" in
  ps)
    flag="$1"; s="$2"
    [ "$flag" = -aq ] && [ "$s" = mailer ] && [ ! -f "$D/../no-oneoff" ] && echo mailer-oneoff
    if [ "$flag" = -aq ]; then [ -f "$D/$s" ] && echo "$s"; exit 0; fi
    if running "$s"; then echo "$s"; fi ;;
  up)
    st=running
    for s in "$@"; do
      case "$s" in
        --no-start) st=created ;;
        -* | *=* | [0-9]*) ;;
        *) echo "$st $APP_IMAGE" > "$D/$s" ;;
      esac
    done ;;
  stop)
    for s in "$@"; do if running "$s"; then sed -i 's/^running /exited /' "$D/$s"; fi; done ;;
  exec) case "$*" in *"kamal-proxy list"*) echo "shop shop-app-1:3000 running" ;; esac ;;
  port) echo "$FAKE_COPY_ADDRESS" ;;
esac
exit 0`,
    };
    for (const [name, body] of Object.entries(shims)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
  }

  write(path: string, text: string): void {
    const file = join(this.app, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  read(path: string): string {
    return readFileSync(join(this.app, path), "utf8");
  }

  container(name: string): string {
    const file = join(this.containers, name);
    if (!existsSync(file)) return "none";
    const [state, image] = readFileSync(file, "utf8").trim().split(" ");
    return `${state} ${image === NEW ? "new" : image === OLD ? "old" : image}`;
  }

  setContainer(name: string, c: Container): void {
    writeFileSync(join(this.containers, name), `${c.state} ${c.image}\n`);
  }

  withoutReading(): void {
    writeFileSync(join(this.root, "no-oneoff"), "");
  }

  /** Has every check that a started worker keeps running send `commands` to the copy command. */
  controlDuringWatch(commands: readonly string[]): void {
    const at = (path: string) => join(this.root, path).replaceAll("\\", "/");
    writeFileSync(
      at("copy-control.sh"),
      renderCopyControlScript({ workers: true }).replaceAll("/srv/apps", at("apps")),
    );
    this.write("compose.yaml", "services: {}\n");
    // The deploy takes the lock first and keeps it.
    writeFileSync(at("bin/flock"), `#!/bin/sh\n[ ! -f "${at("lock")}" ] && : > "${at("lock")}"\n`);
    const asked = commands.map(
      (command) =>
        `SSH_ORIGINAL_COMMAND="${command}" sh "${at("copy-control.sh")}" shop --workers mailer; echo "exit $?"`,
    );
    writeFileSync(
      at("bin/sleep"),
      `#!/bin/sh\n[ "$1" = 30 ] || exit 0\n{ ${asked.join("\n")}\n} > "${at("asked.log")}" 2>&1\n`,
    );
  }

  asked(): string[] {
    return readFileSync(join(this.root, "asked.log"), "utf8").trim().split("\n");
  }

  run(lines: readonly string[], args: readonly string[]) {
    const posix = (path: string) => path.replaceAll("\\", "/");
    const res = spawnSync("sh", ["-s", "--", ...args], {
      input: lines.join("\n"),
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${join(this.root, "bin")}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        OPSCREW_APPS_DIR: posix(join(this.root, "apps")),
        OPSCREW_EDGE_DIR: posix(join(this.root, "edge")),
        FAKE_CONTAINERS: posix(this.containers),
        FAKE_COPY_ADDRESS: "10.200.4.2:18090",
      },
    });
    return { ...res, notice: res.stdout.split("\n").find((l) => l.startsWith("opscrew-active-w")) };
  }
}

const running = (image = OLD): Container => ({ state: "running", image });
const exited = (image = OLD): Container => ({ state: "exited", image });

describe.skipIf(!SH_OK)("deploys and the workers the controller stopped", () => {
  const appList = `${ACTIVE_WORKERS_DIR}/mailer`;
  /** The app's deploy without its web switch, which another test covers. */
  const deployApp = (p: DeployPlan) => switchCommands(p, []);

  describe("on the app's server", () => {
    it("creates the stopped worker on the new release without starting it", () => {
      const host = new Host({ app: running(), mailer: exited(), reports: running() });
      host.write(appList, "w-2\n");
      const res = host.run(deployApp(plan()), [NEW, "deploy"]);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(host.container("mailer")).toBe("created new");
      expect(host.container("reports")).toBe("running new");
      expect(res.notice).toBe(`${ACTIVE_WORKERS_NOTICE_PREFIX}mailer:w-2`);
    });

    it("updates a running one, and leaves a reading's container out of its check", () => {
      const host = new Host({ app: running(), mailer: running(), reports: running() });
      host.write(appList, "app\nw-2\nweb-2\n");
      const res = host.run(deployApp(plan()), [NEW, "deploy"]);
      expect(res.status).toBe(0);
      expect(host.container("mailer")).toBe("running new");
      expect(res.notice).toBe(`${ACTIVE_WORKERS_NOTICE_PREFIX}mailer:app,w-2,web-2`);
    });

    it("never waits for one that is finishing its job, and says so", () => {
      const host = new Host({ app: running(), mailer: running(), reports: running() });
      host.write(appList, "");
      const res = host.run(deployApp(plan()), [NEW, "deploy"]);
      expect(res.status).toBe(0);
      expect(host.container("mailer")).toBe("running old");
      expect(res.stdout).toContain("The mailer worker is finishing its job here");
      expect(res.notice).toBe(`${ACTIVE_WORKERS_NOTICE_PREFIX}mailer:`);
    });

    it("starts every worker while the controller has no list, and prints no notice", () => {
      const host = new Host({ app: running() });
      const res = host.run(deployApp(plan()), [NEW, "deploy"]);
      expect(res.status).toBe(0);
      expect(host.container("mailer")).toBe("running new");
      expect(res.notice).toBeUndefined();
    });

    it("a rollback puts the stopped worker back on the version before, still stopped", () => {
      const host = new Host({ app: running(), mailer: exited(), reports: running() });
      host.write(appList, "w-2\n");
      host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
      expect(host.run(deployApp(plan()), [NEW, "deploy"]).status).toBe(0);
      host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
      const back = host.run(rollbackCommands(plan()), [NEW]);
      expect(back.stdout.trim().split("\n").at(-1)).toBe("restored");
      expect(host.container("mailer")).toBe("created old");
      expect(host.container("reports")).toBe("running old");
    });

    it("a rollback keeps a worker running that the controller started after the deploy", () => {
      const host = new Host({ app: running(), mailer: exited(), reports: running() });
      host.write(appList, "w-2\n");
      expect(host.run(deployApp(plan()), [NEW, "deploy"]).status).toBe(0);
      host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
      host.write(appList, "app\nw-2\n");
      host.setContainer("mailer", running(NEW));
      expect(host.run(rollbackCommands(plan()), [NEW]).stdout).toContain("restored");
      expect(host.container("mailer")).toBe("running old");
    });

    it("a canary leaves the workers and their lists as they are", () => {
      const host = new Host({
        app: running(),
        mailer: exited(),
        reports: running(),
        "app-proxy": running(),
      });
      host.write(appList, "w-2\n");
      const res = host.run(deployApp(plan({ canary: true })), [NEW, "canary", "10"]);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(host.container("canary")).toBe("running new");
      expect(host.container("mailer")).toBe("exited old");
      expect(host.container("reports")).toBe("running old");
    });
  });

  describe("on a copy server", () => {
    const deploy = (host: Host, list: string, server = "w-2", p = plan()) =>
      host.run(
        copyServerSwitchCommands(p, server),
        server === "w-2" ? [NEW, list] : [NEW, "deploy", list],
      );

    it("creates a stopped worker on the new release without starting it", () => {
      for (const [list, mark] of [
        ["mailer:app", true],
        // The copy's own mark is newer than the app server's list.
        ["mailer:app,w-2", true],
        // A server made anew has no mark; the list says its worker doesn't run.
        ["mailer:app", false],
      ] as const) {
        const host = new Host({ mailer: exited() });
        if (mark) host.write(`${IDLE_WORKERS_DIR}/mailer`, "");
        const res = deploy(host, list);
        expect(res.stderr).toBe("");
        expect(res.status).toBe(0);
        expect(host.container("mailer")).toBe("created new");
        expect(host.read(".env")).toContain(NEW);
      }
    });

    it.each([["mailer:app,w-2"], ["reports:app/mailer:app,w-2"], ["reports:app"], ["none"], [""]])(
      "starts a worker the list %j doesn't stop",
      (list) => {
        const host = new Host({});
        expect(deploy(host, list).status).toBe(0);
        expect(host.container("mailer")).toBe("running new");
      },
    );

    it("updates one the controller started after it wrote the list", () => {
      const host = new Host({ mailer: running() });
      expect(deploy(host, "mailer:app").status).toBe(0);
      expect(host.container("mailer")).toBe("running new");
    });

    it("leaves one that is finishing its job, and a rollback doesn't start it again", () => {
      const host = new Host({ mailer: running() });
      host.write(`${IDLE_WORKERS_DIR}/mailer`, "");
      expect(deploy(host, "mailer:app").status).toBe(0);
      expect(host.container("mailer")).toBe("running old");
      host.setContainer("mailer", exited());
      expect(host.run(copyServerRollbackCommands(plan(), "w-2"), [NEW]).stdout).toContain(
        "restored",
      );
      expect(host.container("mailer")).toBe("created old");
    });

    it("rolls a stopped one back stopped, and a running one back running", () => {
      for (const [stopped, after] of [
        [true, "created old"],
        [false, "running old"],
      ] as const) {
        const host = new Host({ mailer: stopped ? exited() : running() });
        if (stopped) host.write(`${IDLE_WORKERS_DIR}/mailer`, "");
        expect(deploy(host, stopped ? "mailer:app" : "mailer:app,w-2").status).toBe(0);
        const back = host.run(copyServerRollbackCommands(plan(), "w-2"), [NEW]);
        expect(back.stdout.trim()).toBe("restored");
        expect(host.container("mailer")).toBe(after);
      }
    });

    it("isn't disturbed by the controller while it watches the workers it started", () => {
      const host = new Host({ mailer: running() });
      host.controlDuringWatch(["worker-stop mailer", "worker-start mailer"]);
      const res = deploy(host, "mailer:app,w-2");
      expect({ status: res.status, stderr: res.stderr }).toEqual({ status: 0, stderr: "" });
      const busy = [
        '{"app":"shop","worker":"mailer","action":"busy"}',
        `exit ${COPY_CONTROL_BUSY_EXIT}`,
      ];
      expect(host.asked()).toEqual([...busy, ...busy]);
      expect(host.container("mailer")).toBe("running new");
      expect(existsSync(join(host.app, IDLE_WORKERS_DIR, "mailer"))).toBe(false);
    });

    it("keeps a worker running beside a stopped web copy, through a rollback too", () => {
      const p = plan({ scaled: false });
      const host = new Host({ app: exited(), mailer: running(), "app-proxy": running() });
      host.withoutReading();
      expect(host.run(copyServerSwitchCommands(p, "web-2"), [NEW, "inactive"]).status).toBe(0);
      expect(host.container("mailer")).toBe("running new");
      const back = host.run(copyServerRollbackCommands(p, "web-2"), [NEW]);
      expect(back.stdout).toContain("restored");
      expect(host.container("mailer")).toBe("running old");
      expect(host.container("app")).toBe("created old");
    });

    it("reads the list beside the web copy's mode, also with a canary's percent", () => {
      for (const canary of [false, true]) {
        const host = new Host({ app: running(), mailer: exited(), "app-proxy": running() });
        const res = deploy(host, "mailer:app", "web-2", plan({ canary }));
        expect(res.stderr).toBe("");
        expect(res.status).toBe(0);
        expect(host.container("mailer")).toBe("created new");
      }
      const host = new Host({ app: running(), mailer: exited(), "app-proxy": running() });
      const res = host.run(copyServerSwitchCommands(plan({ canary: true }), "web-2"), [
        NEW,
        "canary",
        "mailer:app",
        "10",
      ]);
      expect(res.status).toBe(0);
      expect(host.container("canary")).toBe("running new");
      expect(host.container("mailer")).toBe("exited old");
    });
  });
});

describe("the workflow", () => {
  const files = (p: DeployPlan) =>
    renderWorkflowFiles(p, {
      opscrewVersion: "0.2.15",
      github: { owner: "acme", repo: "shop" },
      deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew-deploy",
    });
  const text = (p: DeployPlan) =>
    files(p)
      .map((file) => file.content)
      .join("\n");

  it("passes the app server's lists to each copy server with a scaled worker", () => {
    const all = text(plan());
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell text, not a template
    expect(all).toContain('echo "active_workers=${_aw_line#opscrew-active-workers:}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
    expect(all).toContain("COPY_WORKERS: ${{ steps.start.outputs.active_workers }}");
    expect(all).toContain(`sh -s -- "$IMAGE" "$COPY_WORKERS" <<'REMOTE'`);
    expect(all).toContain(`sh -s -- "$IMAGE" "$COPY_MODE" "$COPY_WORKERS" <<'REMOTE'`);
    expect(text(plan({ canary: true }))).toContain(
      `sh -s -- "$IMAGE" "$COPY_MODE" "$COPY_WORKERS" "$CANARY_PERCENT" <<'REMOTE'`,
    );
  });

  it("keeps a canary's long rollback script free of GitHub expressions", () => {
    const all = text(plan({ canary: true, web: ["web-2", "web-3"] }));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
    expect(all).toContain("COPY_OUTCOME_WEB_2: ${{ steps.copy_web_2.outcome }}");
    expect(all).toContain('if [[ "$COPY_OUTCOME_WEB_2" != skipped ]]; then');
  });

  it("renders a canary with more copies than its rollback script has room for inline", () => {
    for (const web of [
      ["web-2", "web-3"],
      ["web-2", "web-3", "web-4"],
    ]) {
      const all = text(plan({ scaled: false, canary: true, web }));
      for (const server of web) {
        const id = server.replace("-", "_");
        const name = `COPY_OUTCOME_${id.toUpperCase()}`;
        expect(all).toContain(`${name}: \${{ steps.copy_${id}.outcome }}`);
        expect(all).toContain(`if [[ "$${name}" != skipped ]]; then`);
      }
    }
  });

  it("keeps the outcome in a canary's rollback script while that has room", () => {
    const all = text(plan({ scaled: false, canary: true }));
    expect(all).not.toContain("COPY_OUTCOME_");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
    expect(all).toContain('if [[ "${{ steps.copy_web_2.outcome }}" != skipped ]]; then');
  });

  it("has none of it without scaled workers", () => {
    for (const canary of [false, true]) {
      expect(text(plan({ scaled: false, canary }))).not.toMatch(
        /active.workers|idle.workers|COPY_WORKERS|idle_worker|worker_ids|processes\.idle/,
      );
    }
  });
});
