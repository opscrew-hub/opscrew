// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_SERVER, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { standbyStart } from "../catalog/replica";
import { localhostHostname, localhostTlsUpload, renderEdgeCompose } from "../edge";
import { localhostPlan } from "../edge/__fixtures__/localhost";
import { FAILED_DEPLOY_DIR } from "../index";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { runtimeDir } from "../runtime-dir";
import { NIGHTLY, splitPlan, withPlan, withProcesses } from "./__fixtures__/plans";
import { COMPOSE_PROLOGUE, fakeBin, runSh, runShLost, shWorks, write } from "./__fixtures__/sh";
import {
  CONTROLLER_PAUSED_FILE,
  copyServerRollbackCommands,
  copyServerSwitchCommands,
  type EdgeFiles,
  MOVE_COPIED,
  MOVE_COPIED_NOTICE,
  MOVE_WAITING,
  MOVE_WAITING_NOTICE,
  RESTORE_HELD,
  rollbackCommands,
  STOPPED_MARKER,
  switchCommands,
  wakeStoppedLines,
  writeEnvKeepingExisting,
} from "./switch";

const ROOTS = [
  'APPS_DIR="${OPSCREW_APPS_DIR:-/srv/apps}"',
  'EDGE_DIR="${OPSCREW_EDGE_DIR:-/srv/edge}"',
];

/** A server app's scripts in every shape the deploy takes. */
function serverScripts(): string[][] {
  const plan = testPlan({ domain: "example.com", www: true });
  const nginx = DeployPlanSchema.parse({ ...plan, target: { ...plan.target, edge: "nginx" } });
  const busy = withProcesses(withPlan(plan, { releaseCommand: "npm run migrate" }), {
    workers: [{ name: "worker", command: "node worker.js" }],
    cron: [NIGHTLY],
  });
  const recreate = withPlan(plan, { deploy: { strategy: "recreate" } });
  const init = [{ service: "db", check: ["test", "-f", "/done"], run: ["touch", "/done"] }];
  return [
    switchCommands(plan, []),
    switchCommands(plan, init, { originTls: true, additions: true }),
    switchCommands(nginx, [], {
      originTls: false,
      additions: true,
      certbot: { hosts: ["example.com", "www.example.com"], email: "ops@example.com" },
    }),
    switchCommands(busy, init),
    switchCommands(recreate, []),
    rollbackCommands(busy),
    rollbackCommands(recreate),
  ];
}

describe("the scripts' root folders", () => {
  it("start every switch, edge and rollback script, with a server's folders as the defaults", () => {
    for (const script of serverScripts()) expect(script.slice(0, 2)).toEqual(ROOTS);
    const local = localhostPlan();
    const site = { hostname: "shop.localhost" };
    expect(
      switchCommands(local, [], { originTls: false, additions: false, localhost: site }).slice(
        0,
        2,
      ),
    ).toEqual(ROOTS);
    expect(rollbackCommands(local, site).slice(0, 2)).toEqual(ROOTS);
  });

  it("build every path: no other line names a server folder", () => {
    for (const script of serverScripts()) {
      expect(script.filter((line) => line.includes("/srv"))).toEqual(ROOTS);
    }
  });

  it("keep the server's paths, built from the roots, in the commands and the messages", () => {
    const [plain = [], , nginx = [], busy = []] = serverScripts();
    expect(plain).toContain('cd "$APPS_DIR"/shop');
    expect(plain).toContain('export DOCKER_CONFIG="$APPS_DIR"/shop/.docker');
    expect(plain).toContain(
      'edge() { docker compose -p opscrew-edge -f "$EDGE_DIR"/compose.yaml "$@"; }',
    );
    expect(plain).toContain(') 9> "$EDGE_DIR"/.lock');
    expect(nginx).toContain(
      `  printf 'OPSCREW_DEPLOY_UID=%s\\nOPSCREW_DEPLOY_GID=%s\\n' "$(id -u)" "$(id -g)" > "$EDGE_DIR"/.env.new`,
    );
    // A message names the folder through the root: the single-quoted text opens around it.
    expect(busy.join("\n")).toContain(
      "Its output stays on the server in '\"$APPS_DIR\"'/shop/release.log (it can quote data",
    );
  });
});

describe.skipIf(!shWorks())("the image's line in .env", () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-env-line-")).replaceAll("\\", "/");
    fakeBin(work, { docker: "#!/bin/sh" });
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it.each([{}, { withIds: true }, { withPrivateIpv4: true }])(
    "keeps the other lines, or the whole file when it can't be written (%j)",
    (options) => {
      const line = writeEnvKeepingExisting(options);
      const run = (env = {}) =>
        runSh(['cd "$WORK"', line], [], { WORK: work, APP_IMAGE: "new", ...env });
      // Without a .env yet.
      expect(run()).toMatchObject({ status: 0, output: "" });
      expect(readFileSync(`${work}/.env`, "utf8")).toContain("APP_IMAGE=new\n");
      const before = "APP_IMAGE=old\nOPSCREW_PRIVATE_IPV4=10.0.0.2\nOTHER=1\n";
      write(`${work}/.env`, before);
      expect(run()).toMatchObject({ status: 0, output: "" });
      const after = readFileSync(`${work}/.env`, "utf8").split("\n");
      expect(after).toEqual(
        expect.arrayContaining(["APP_IMAGE=new", "OPSCREW_PRIVATE_IPV4=10.0.0.2", "OTHER=1"]),
      );
      expect(after).not.toContain("APP_IMAGE=old");
      write(`${work}/.env`, before);
      fakeBin(work, { sed: "#!/bin/sh\necho OTHER=part; exit 4" });
      expect(run().status).not.toBe(0);
      expect(readFileSync(`${work}/.env`, "utf8")).toBe(before);
    },
  );
});

describe("the failed copy's folder", () => {
  it("is exported from the package, for opscrew logs --failed", () => {
    expect(FAILED_DEPLOY_DIR).toBe(".failed-deploy");
  });
});

describe("the networks for visitors over IPv6", () => {
  const on = (edge: "caddy" | "nginx" | "openlitespeed", o = {}) => {
    const plan = testPlan({ domain: "shop.example.com", ...o });
    return DeployPlanSchema.parse({ ...plan, target: { ...plan.target, edge } });
  };
  const text = (plan: DeployPlan) => switchCommands(plan, []).join("\n");

  it("makes the front proxy's before the edge starts, and looks at it after", () => {
    for (const edge of ["caddy", "nginx", "openlitespeed"] as const) {
      const script = text(on(edge));
      const make = script.indexOf("  public_network opscrew-edge-public opscrew-edge");
      const up = script.indexOf("edge up -d --wait");
      const check = script.indexOf("  public_network_check opscrew-edge-public opscrew-edge");
      expect(make, edge).toBeGreaterThan(0);
      expect(up, edge).toBeGreaterThan(make);
      expect(check, edge).toBeGreaterThan(up);
    }
  });

  it("leaves IPv6 out on nginx while another app's site has no listeners for it", () => {
    const nginx = text(on("nginx"));
    expect(nginx).toContain('case "$f" in */shop.conf) continue ;; esac');
    expect(nginx).toContain("grep -Fq /tmp/opscrew-ipv6/");
    expect(nginx).toContain("    public_network opscrew-edge-public opscrew-edge no\n");
    for (const edge of ["caddy", "openlitespeed"] as const) {
      expect(text(on(edge))).not.toContain("/tmp/opscrew-ipv6");
    }
  });

  it("makes none in tunnel mode, on this computer or behind the web filter over IPv4", () => {
    for (const plan of [
      on("caddy", { provider: "own", access: "tunnel" }),
      on("nginx", { provider: "own", access: "tunnel" }),
      on("openlitespeed", { provider: "own", access: "tunnel" }),
      on("caddy", { provider: "own" }),
      localhostPlan(),
    ]) {
      const script = switchCommands(plan, [], {
        originTls: false,
        additions: false,
        ...(plan.target.provider === "localhost"
          ? { localhost: { hostname: "shop.localhost" } }
          : {}),
      });
      expect(script.join("\n")).not.toContain("public_network");
    }
  });

  it("asks the server whether OpsCrew created it, or its host plan allows IPv6 forwarding", () => {
    const gate =
      "if [ ! -e /var/lib/opscrew-ipv6 ] && [ ! -e /usr/local/sbin/opscrew-install-docker ]; then";
    for (const plan of [on("caddy", { provider: "own", domain: null }), on("caddy")]) {
      expect(text(plan)).toContain(gate);
    }
  });

  it("makes the app's own for its public ports before any Compose command, when they take IPv6", () => {
    const plan = on("caddy");
    const publicPorts = [{ port: 2525, protocol: "tcp", purpose: "SMTP" }];
    const script = switchCommands(
      DeployPlanSchema.parse({
        ...plan,
        app: { ...plan.app, publicPorts, publicPortsIpv6: true },
        deploy: { ...plan.deploy, strategy: "recreate" },
      }),
      [],
    );
    const make = script.indexOf("public_network shop-public shop");
    expect(make).toBeGreaterThan(0);
    expect(make).toBeLessThan(script.findIndex((line) => line.trim() === "docker compose pull"));
    const check = script.indexOf("public_network_check shop-public shop");
    expect(check).toBeGreaterThan(make);
    expect(script[check + 1]).toBe("public_network_ports shop-public");
    const without = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, publicPorts },
      deploy: { ...plan.deploy, strategy: "recreate" },
    });
    for (const other of [plan, without]) expect(text(other)).not.toContain("shop-public");
  });
});

describe("the start script on this computer", () => {
  it("has no origin TLS and no certbot, whatever the edge files say", () => {
    const site = { hostname: "shop.localhost" };
    for (const edge of ["caddy", "nginx"] as const) {
      const plan = localhostPlan({ edge });
      const plain = switchCommands(plan, [], {
        originTls: false,
        additions: false,
        localhost: site,
      });
      const mixed = switchCommands(plan, [], {
        originTls: true,
        additions: false,
        certbot: { hosts: ["shop.localhost"], email: "ops@example.com" },
        localhost: site,
      });
      expect(mixed).toEqual(plain);
      // No certbot container, no Cloudflare origin files.
      expect(plain.join("\n")).not.toMatch(/edge run|pull\.pem|origin\.(pem|key)/);
    }
  });

  it("takes the edge's lock only where flock exists, which a server's script always does", () => {
    const local = switchCommands(localhostPlan(), [], {
      originTls: false,
      additions: false,
      localhost: { hostname: "shop.localhost" },
    });
    expect(local).toContain("  if command -v flock > /dev/null 2>&1; then flock 9; fi");
    expect(local).not.toContain("  flock 9");
    for (const script of serverScripts().slice(0, 5)) {
      expect(script).toContain("  flock 9");
      expect(script.join("\n")).not.toContain("command -v flock");
    }
  });
});

const IMAGE = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const OLD = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;

/**
 * The fake `docker`: logs every call and refuses any argument under `/srv/`. An app project's
 * containers live in $WORK/containers-<folder>; the edge's `up` fails with EDGE_UP_FAIL, a one-off
 * container (certbot) always fails, and kamal-proxy's `deploy <service>` writes its target and
 * host to $WORK/routes/<service>, or fails with UNHEALTHY. `logs` prints LOG_LINE, or a line naming the
 * container.
 */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "docker $*" >> "$WORK/docker.log"',
  'case " $* " in *" /srv/"*) echo "docker was given a server folder: $*" >&2; exit 9 ;; esac',
  ...COMPOSE_PROLOGUE,
  'case "$1 $2" in',
  '  "network inspect") test -f "$WORK/network-$3" ;;',
  '  "network create") touch "$WORK/network-$3" ;;',
  '  "compose ps") cut -d " " -f 1 "$state" ;;',
  '  "compose up")',
  '    if [ "$project" = opscrew-edge ]; then test -z "${EDGE_UP_FAIL:-}"; exit; fi',
  '    if [ "$last" = app ]; then',
  '      n=$(( $(cat "$WORK/next" 2> /dev/null || echo 0) + 1 ))',
  '      echo "$n" > "$WORK/next"',
  '      echo "c$n $project-app-$n" >> "$state"',
  "    fi ;;",
  '  "compose run") echo "a one-off container ran: $*" >&2; exit 1 ;;',
  '  "compose exec")',
  '    if [ "$5 $6" = "kamal-proxy deploy" ]; then',
  '      if [ -n "${UNHEALTHY:-}" ]; then exit 1; fi',
  '      target=""; host=""; prev=""',
  '      for arg in "$@"; do',
  '        if [ "$prev" = --target ]; then target="$arg"; fi',
  '        if [ "$prev" = --host ]; then host="$arg"; fi',
  '        prev="$arg"',
  "      done",
  '      mkdir -p "$WORK/routes"',
  '      echo "$target $host" > "$WORK/routes/$7"',
  "    fi ;;",
  `  "inspect --format") cat "$WORK"/containers-* | awk -v id="$last" '$1 == id { print "/" $2 }' ;;`,
  '  "logs --timestamps") echo "${LOG_LINE:-copy-line of $last}" ;;',
  '  "rm "*) for f in "$WORK"/containers-*; do grep -v "^$last " "$f" > "$f.tmp" || true; mv "$f.tmp" "$f"; done ;;',
  "esac",
].join("\n");

/** The fake `flock`: the edge's lock, logged. */
const FAKE_FLOCK = ["#!/bin/sh", 'echo "flock $*" >> "$WORK/flock.log"'].join("\n");

let work = "";
/** The roots the local executor sets, under the test's folder. */
const appsDir = () => `${work}/local/srv/apps`;
const edgeDir = () => `${work}/local/srv/edge`;

const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);

/** The localhost edge's files for `hostname`. */
const localFiles = (hostname: string): EdgeFiles => ({
  originTls: false,
  additions: false,
  localhost: { hostname },
});

/**
 * What the local deploy leaves before the start script: the app's runtime files in its folder,
 * and the `leaf` certificate and key (placeholders) in the edge's TLS folder; no leaf with `false`
 * (a deploy on the local runner).
 */
function upload(plan: DeployPlan, hostname: string, leaf: string | false = hostname): void {
  const ctx = { ...testContext(), localhost: { hostname } };
  const files = [renderCompose(plan), ...renderRuntimeFiles(plan), ...renderEdgeSite(plan, ctx)];
  const dir = runtimeDir(plan);
  for (const file of files) {
    write(`${appsDir()}/${plan.app.name}/${file.path.slice(dir.length + 1)}`, file.content);
  }
  if (leaf === false) return;
  const tls = localhostTlsUpload(plan.app.name);
  write(`${edgeDir()}/${tls.certificate}`, `certificate for ${leaf}\n`);
  write(`${edgeDir()}/${tls.key}`, `key for ${leaf}\n`);
}

/**
 * Runs `script` as the local executor does: piped to `sh -s` with the image as `$1`, the roots in
 * OPSCREW_APPS_DIR and OPSCREW_EDGE_DIR, and the fakes first on PATH.
 */
function run(script: readonly string[], env: Record<string, string> = {}) {
  return runSh(script, [IMAGE], {
    WORK: work,
    OPSCREW_APPS_DIR: appsDir(),
    OPSCREW_EDGE_DIR: edgeDir(),
    ...env,
  });
}

/** Where kamal-proxy routes `service`: its target and host. */
const route = (service: string) => read(`${work}/routes/${service}`)?.trim();

// Each test runs sh several times; on Windows (Git Bash) under a parallel `pnpm check` that can
// take longer than the default 5 seconds.
describe.skipIf(!shWorks())(
  "the scripts on this computer, under the roots",
  { timeout: 180_000 },
  () => {
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-switch-")).replaceAll("\\", "/");
      fakeBin(work, { docker: FAKE_DOCKER, flock: FAKE_FLOCK });
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    it("deploys an app on Caddy into the edge's and the app's folders under the roots", () => {
      const plan = localhostPlan();
      upload(plan, "shop.localhost");
      const start = run(switchCommands(plan, [], localFiles("shop.localhost")));
      expect(start.status, start.output).toBe(0);
      expect(read(`${edgeDir()}/compose.yaml`)).toBe(renderEdgeCompose(plan).content);
      expect(read(`${edgeDir()}/sites/shop.caddy`)).toBe(
        read(`${appsDir()}/shop/edge/sites/shop.caddy`),
      );
      // The leaf went in place under the edge's lock, which is in the edge's folder.
      expect(read(`${edgeDir()}/tls/shop/local.pem`)).toBe("certificate for shop.localhost\n");
      expect(read(`${edgeDir()}/tls/shop/local.key`)).toBe("key for shop.localhost\n");
      expect(existsSync(`${edgeDir()}/tls/shop/local.pem.new`)).toBe(false);
      expect(existsSync(`${edgeDir()}/tls/shop/local.key.previous`)).toBe(false);
      // The start script's lock in the app's folder, then the edge's.
      expect(read(`${work}/flock.log`)).toBe("flock 7\nflock 9\n");
      expect(existsSync(`${edgeDir()}/.lock`)).toBe(true);
      const docker = read(`${work}/docker.log`) ?? "";
      expect(docker).toContain(
        `docker compose -p opscrew-edge -f ${edgeDir()}/compose.yaml up -d --wait --remove-orphans\n`,
      );
      expect(docker).not.toContain("certbot");
      // kamal-proxy routes the app's hostname to its new copy, and .env names the image.
      expect(route("shop")).toBe("shop-app-1:3000 shop.localhost");
      expect(read(`${appsDir()}/shop/.env`)).toBe(`APP_IMAGE=${IMAGE}\n`);
    });

    // The server OpsCrew created for a bot or a native game: its first boot made /srv/edge, and no
    // proxy ever ran there. A website that joins it starts the shared one with its own first deploy.
    it("starts the shared proxy with the first website's deploy, for a second app (108)", () => {
      const base = localhostPlan();
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, name: "landing" },
        target: {
          provider: "own",
          mode: "vps-compose",
          arch: "amd64",
          access: "public",
          shares: { app: "bot", provider: "hetzner" },
        },
        dns: { provider: "cloudflare", domain: "landing.example.com", proxied: false },
      });
      const dir = runtimeDir(plan);
      for (const file of [
        renderCompose(plan),
        ...renderRuntimeFiles(plan),
        ...renderEdgeSite(plan, testContext()),
      ]) {
        write(`${appsDir()}/landing/${file.path.slice(dir.length + 1)}`, file.content);
      }
      mkdirSync(edgeDir(), { recursive: true });
      const start = run(switchCommands(plan, []));
      expect(start.status, start.output).toBe(0);
      expect(read(`${edgeDir()}/compose.yaml`)).toBe(renderEdgeCompose(plan).content);
      expect(existsSync(`${edgeDir()}/sites/landing.caddy`)).toBe(true);
      const docker = read(`${work}/docker.log`) ?? "";
      expect(docker).toContain("docker network create opscrew-edge\n");
      expect(docker).toMatch(
        /^docker network create opscrew-edge-public .*--label com\.docker\.compose\.project=opscrew-edge/m,
      );
      expect(docker.indexOf("create opscrew-edge-public")).toBeLessThan(
        docker.indexOf("-p opscrew-edge"),
      );
      expect(docker).toContain(
        `docker compose -p opscrew-edge -f ${edgeDir()}/compose.yaml up -d --wait --remove-orphans\n`,
      );
      expect(route("landing")).toBe("landing-app-1:3000 landing.example.com");
      // Ports 80 and 443 are the proxy's, for every address: the firewalls decide who reaches them.
      expect(renderEdgeCompose(plan).content).toMatch(/80:80/);
    });

    it("deploys an app on nginx without certbot, nginx running as this computer's user", () => {
      const plan = localhostPlan({ edge: "nginx" });
      upload(plan, "shop.localhost");
      const start = run(switchCommands(plan, [], localFiles("shop.localhost")));
      expect(start.status, start.output).toBe(0);
      expect(read(`${edgeDir()}/.env`)).toMatch(
        /^OPSCREW_DEPLOY_UID=\d+\nOPSCREW_DEPLOY_GID=\d+\n$/,
      );
      expect(read(`${edgeDir()}/sites/shop.conf`)).toBe(
        read(`${appsDir()}/shop/edge/sites/shop.conf`),
      );
      expect(read(`${edgeDir()}/tls/shop/local.pem`)).toBe("certificate for shop.localhost\n");
      const docker = read(`${work}/docker.log`) ?? "";
      expect(docker).toContain(" exec -T nginx sh -c nginx -t -q && nginx -s reload\n");
      expect(docker).not.toMatch(/certbot| run /);
      expect(route("shop")).toBe("shop-app-1:3000 shop.localhost");
    });

    it("serves two localhost environments of the app on one edge, each at its own hostname", () => {
      const prod = localhostPlan();
      const staging = localhostPlan({ environment: "staging" });
      for (const plan of [prod, staging]) {
        const hostname = localhostHostname(plan, true);
        upload(plan, hostname);
        const start = run(switchCommands(plan, [], localFiles(hostname)));
        expect(start.status, start.output).toBe(0);
      }
      expect(read(`${edgeDir()}/sites/shop.caddy`)).toContain("\nprod.shop.localhost {\n");
      expect(read(`${edgeDir()}/sites/shop-staging.caddy`)).toContain(
        "\nstaging.shop.localhost {\n",
      );
      expect(read(`${edgeDir()}/tls/shop/local.pem`)).toBe("certificate for prod.shop.localhost\n");
      expect(read(`${edgeDir()}/tls/shop-staging/local.pem`)).toBe(
        "certificate for staging.shop.localhost\n",
      );
      expect(route("shop")).toBe("shop-app-1:3000 prod.shop.localhost");
      expect(route("shop-staging")).toBe("shop-staging-app-2:3000 staging.shop.localhost");
      expect(read(`${edgeDir()}/compose.yaml`)).toBe(renderEdgeCompose(prod).content);
    });

    it("puts the previous leaf certificate back when the edge refuses the new site", () => {
      const plan = localhostPlan();
      upload(plan, "shop.localhost", "the first");
      expect(run(switchCommands(plan, [], localFiles("shop.localhost"))).status).toBe(0);
      upload(plan, "shop.localhost", "the second");
      const failed = run(switchCommands(plan, [], localFiles("shop.localhost")), {
        EDGE_UP_FAIL: "1",
      });
      expect(failed.status).toBe(1);
      expect(failed.output).toContain(
        "::error::OpsCrew's shared edge on the server (Caddy and kamal-proxy, in",
      );
      expect(failed.output).toContain(`, in ${edgeDir()}) did not start`);
      expect(read(`${edgeDir()}/tls/shop/local.pem`)).toBe("certificate for the first\n");
      expect(read(`${edgeDir()}/tls/shop/local.key`)).toBe("key for the first\n");
    });

    it("deploys without the edge's lock where flock is missing (Git for Windows, macOS)", () => {
      rmSync(`${work}/bin/flock`);
      const plan = localhostPlan();
      upload(plan, "shop.localhost");
      const start = run(switchCommands(plan, [], localFiles("shop.localhost")));
      expect(start.status, start.output).toBe(0);
      expect(existsSync(`${work}/flock.log`)).toBe(false);
      expect(read(`${edgeDir()}/tls/shop/local.pem`)).toBe("certificate for shop.localhost\n");
      expect(route("shop")).toBe("shop-app-1:3000 shop.localhost");
    });

    it("keeps the leaf certificate the edge has when the deploy brings none", () => {
      const plan = localhostPlan();
      upload(plan, "shop.localhost", "the first");
      expect(run(switchCommands(plan, [], localFiles("shop.localhost"))).status).toBe(0);
      // A deploy on the local runner: the runtime files, and no new leaf.
      upload(plan, "shop.localhost", false);
      const again = run(switchCommands(plan, [], localFiles("shop.localhost")));
      expect(again.status, again.output).toBe(0);
      expect(read(`${edgeDir()}/tls/shop/local.pem`)).toBe("certificate for the first\n");
      expect(read(`${edgeDir()}/tls/shop/local.key`)).toBe("key for the first\n");
      expect(existsSync(`${edgeDir()}/tls/shop/local.pem.previous`)).toBe(false);
      // The edge refusing the site keeps it too.
      const failed = run(switchCommands(plan, [], localFiles("shop.localhost")), {
        EDGE_UP_FAIL: "1",
      });
      expect(failed.status).toBe(1);
      expect(read(`${edgeDir()}/tls/shop/local.pem`)).toBe("certificate for the first\n");
      expect(read(`${edgeDir()}/tls/shop/local.key`)).toBe("key for the first\n");
    });

    it("keeps a failed copy's lines in the app's folder under the apps' root", () => {
      const plan = localhostPlan();
      upload(plan, "shop.localhost");
      const start = run(switchCommands(plan, [], localFiles("shop.localhost")), {
        UNHEALTHY: "1",
      });
      expect(start.status).toBe(1);
      const kept = `${appsDir()}/shop/.failed-deploy`;
      expect(read(`${kept}/about`)).toMatch(
        new RegExp(`^image=${IMAGE.replace(/\./g, "\\.")}\ntime=\\S+Z\nfailed=health\n$`),
      );
      expect(read(`${kept}/app.log`)).toBe("copy-line of c1\n");
      expect(start.output).not.toContain("copy-line");
    });

    it("names a file capability when the failed copy could not start its program", () => {
      const plan = localhostPlan();
      upload(plan, "shop.localhost");
      const plain = run(switchCommands(plan, [], localFiles("shop.localhost")), { UNHEALTHY: "1" });
      expect(plain.output).not.toContain("file capability");
      upload(plan, "shop.localhost");
      const start = run(switchCommands(plan, [], localFiles("shop.localhost")), {
        UNHEALTHY: "1",
        LOG_LINE:
          "/usr/local/bin/docker-php-entrypoint: 9: exec: frankenphp: Operation not permitted",
      });
      expect(start.status).toBe(1);
      expect(start.stdout).toContain(
        '::error::The app container could not start its program ("operation not permitted" in its log)',
      );
      expect(start.stdout).toContain("cap_drop: ALL");
      expect(start.stdout).toContain("setcap -r");
      // The log itself stays on the server.
      expect(start.output).not.toContain("docker-php-entrypoint");
    });

    it("FR-3027: at a move's marker, brings up only the image, the edge and the services, then ends", () => {
      const plan = withPlan(localhostPlan(), { releaseCommand: "npm run migrate" });
      upload(plan, "shop.localhost");
      write(`${appsDir()}/shop/${MOVE_WAITING}`, "");
      const start = run(switchCommands(plan, [], localFiles("shop.localhost")));
      expect(start.status, start.output).toBe(0);
      expect(start.stdout.split("\n")).toContain(MOVE_WAITING_NOTICE);
      // .env names the image, for the move's commands and its window's deploy, and so does the outcome.
      expect(read(`${appsDir()}/shop/.env`)).toBe(`APP_IMAGE=${IMAGE}\n`);
      expect(read(`${appsDir()}/shop/.start.outcome`)).toBe(`waiting ${IMAGE}\n`);
      const docker = read(`${work}/docker.log`) ?? "";
      expect(docker).toContain("docker compose pull\n");
      expect(docker).toContain(`-f ${edgeDir()}/compose.yaml up -d --wait --remove-orphans\n`);
      // The app's container is created for its volumes, never started; no release command (the
      // fake fails any one-off container), no switch, workers or route.
      expect(docker).toContain("docker compose up -d --no-deps app-proxy\n");
      expect(docker).toContain("docker compose up --no-start --no-deps app\n");
      expect(docker).not.toMatch(/ run --rm|--scale|kamal-proxy deploy/);
      expect(route("shop")).toBeUndefined();
      expect(existsSync(`${appsDir()}/shop/.failed-deploy`)).toBe(false);

      // A rollback has no version here to go back to: it changes nothing.
      const rollback = runSh(
        switchCommands(plan, [], localFiles("shop.localhost")),
        [OLD, "rollback"],
        {
          WORK: work,
          OPSCREW_APPS_DIR: appsDir(),
          OPSCREW_EDGE_DIR: edgeDir(),
        },
      );
      expect(rollback.status).toBe(1);
      expect(rollback.output).toContain(
        "::error::A move to this server waits for the app's data (opscrew retarget), so the app never ran here",
      );
      expect(read(`${appsDir()}/shop/.env`)).toBe(`APP_IMAGE=${IMAGE}\n`);
      // Only the exit's registry logout ran, and the folder says what the deploy left.
      expect(read(`${work}/docker.log`)).toBe(`${docker}docker logout ghcr.io\n`);
      expect(read(`${appsDir()}/shop/.start.outcome`)).toBe(`waiting ${IMAGE}\n`);

      // Once the move copied the data, the deploy switches to a copy of the app beside the one
      // created for its volumes, which goes, and says the move checks it.
      write(`${appsDir()}/shop/${MOVE_WAITING}`, `${MOVE_COPIED}\n`);
      const plain = localhostPlan();
      const copied = run(switchCommands(plain, [], localFiles("shop.localhost")));
      expect(copied.status, copied.output).toBe(0);
      expect(copied.stdout.split("\n")).toContain(MOVE_COPIED_NOTICE);
      // The same notice for a move that copies no data (#509).
      expect(MOVE_COPIED_NOTICE).not.toMatch(/cop(y|ie)/);
      expect(copied.output).not.toContain(MOVE_WAITING_NOTICE);
      expect(route("shop")).toBe("shop-app-2:3000 shop.localhost");
      expect(read(`${work}/docker.log`)).toContain("docker rm c1\n");
      expect(read(`${appsDir()}/shop/.start.outcome`)).toBe("finished\n");

      // Without the marker (the move removed it), a deploy says nothing of a move.
      rmSync(`${appsDir()}/shop/${MOVE_WAITING}`);
      const after = run(switchCommands(plain, [], localFiles("shop.localhost")));
      expect(after.status, after.output).toBe(0);
      expect(after.output).not.toMatch(/A move to this server/);
    });

    it("rolls back to the previous image with the app's hostname", () => {
      const plan = localhostPlan();
      upload(plan, "shop.localhost");
      expect(run(switchCommands(plan, [], localFiles("shop.localhost"))).status).toBe(0);
      write(`${appsDir()}/shop/.env.previous`, `APP_IMAGE=${OLD}\n`);
      const rollback = run(rollbackCommands(plan, { hostname: "shop.localhost" }));
      expect(rollback.status, rollback.output).toBe(0);
      expect(rollback.output.trim().split("\n").at(-1)).toBe("restored");
      expect(read(`${appsDir()}/shop/.env`)).toBe(`APP_IMAGE=${OLD}\n`);
      expect(route("shop")).toBe("shop-app-2:3000 shop.localhost");
    });

    it("keeps /srv/edge/tls/<app>/origin-token.<ext> after a Bunny deploy and restores it on reload failure", () => {
      const base = testPlan({ domain: "shop.example.com" });
      const bunny = DeployPlanSchema.parse({
        ...base,
        dns: { ...base.dns, provider: "bunny", zone: "example.com", proxied: true },
        security: { ...base.security, httpAllowedFrom: "edge" },
      });
      const files = [
        renderCompose(bunny),
        ...renderRuntimeFiles(bunny),
        ...renderEdgeSite(bunny, testContext()),
      ];
      const dir = runtimeDir(bunny);
      for (const file of files) {
        write(`${appsDir()}/${bunny.app.name}/${file.path.slice(dir.length + 1)}`, file.content);
      }
      const edgeFiles: EdgeFiles = { originTls: false, additions: false, originToken: true };
      const tokenPath = `${edgeDir()}/tls/shop/origin-token.caddy`;

      // First deploy: uploaded .new snippet is swapped in and MUST survive after proxy reload.
      write(`${tokenPath}.new`, "respond @bad_origin_token 403 # token-v1\n");
      const first = run(switchCommands(bunny, [], edgeFiles));
      expect(first.status, first.output).toBe(0);
      expect(read(tokenPath)).toBe("respond @bad_origin_token 403 # token-v1\n");
      expect(existsSync(`${tokenPath}.new`)).toBe(false);
      expect(existsSync(`${tokenPath}.previous`)).toBe(false);

      // Second deploy with a new token: swaps in v2 and cleans up .previous.
      write(`${tokenPath}.new`, "respond @bad_origin_token 403 # token-v2\n");
      const second = run(switchCommands(bunny, [], edgeFiles));
      expect(second.status, second.output).toBe(0);
      expect(read(tokenPath)).toBe("respond @bad_origin_token 403 # token-v2\n");
      expect(existsSync(`${tokenPath}.previous`)).toBe(false);

      // Failed reload: restores token-v2 cleanly instead of leaving broken v3.
      write(`${tokenPath}.new`, "respond @bad_origin_token 403 # token-v3-broken\n");
      const failed = run(switchCommands(bunny, [], edgeFiles), { EDGE_UP_FAIL: "1" });
      expect(failed.status).toBe(1);
      expect(read(tokenPath)).toBe("respond @bad_origin_token 403 # token-v2\n");
    });

    it("makes the server's own certificate behind Gcore once, and again when the names change", () => {
      const base = testPlan({ domain: "shop.example.com" });
      const deploy = (www: boolean) => {
        const gcore = DeployPlanSchema.parse({
          ...base,
          dns: { ...base.dns, provider: "gcore", zone: "example.com", proxied: true, www },
          security: { ...base.security, httpAllowedFrom: "edge" },
        });
        const dir = runtimeDir(gcore);
        for (const file of [
          renderCompose(gcore),
          ...renderRuntimeFiles(gcore),
          ...renderEdgeSite(gcore, testContext()),
        ]) {
          write(`${appsDir()}/shop/${file.path.slice(dir.length + 1)}`, file.content);
        }
        const result = run(switchCommands(gcore, [], { originTls: false, additions: false }));
        expect(result.status, result.output).toBe(0);
        return read(`${edgeDir()}/tls/.self-shop/origin.pem`);
      };
      const first = deploy(false);
      expect(first).toContain("BEGIN CERTIFICATE");
      expect(read(`${edgeDir()}/tls/.self-shop/origin.key`)).toContain("PRIVATE KEY");
      expect(deploy(false)).toBe(first);
      expect(deploy(true)).not.toBe(first);
      // The marker of a certificate that Caddy didn't load yet goes with the reload.
      expect(existsSync(`${edgeDir()}/tls/.self-shop/.reload`)).toBe(false);
    });
  },
);

describe("the app's server start with a PostgreSQL standby there (057, T5711)", () => {
  /**
   * {@link splitPlan} with PgBouncer beside `db` and its standby on `server` (none without):
   * `app` after a promotion, where the old primary is the standby.
   */
  const withStandby = (server?: string) => {
    const plan = splitPlan();
    return DeployPlanSchema.parse({
      ...plan,
      services: plan.services.map((s) =>
        s.name === "db"
          ? {
              ...s,
              options: { logins: "separate", pooler: "pgbouncer" },
              ...(server === undefined ? {} : { replica: { server } }),
            }
          : s,
      ),
      ...(server === "app"
        ? {
            // The app's server holds a standby only after a promotion: the old primary, fenced.
            deployment: {
              ...plan.deployment,
              replicas: { db: { server: "app", major: 17, fencedAt: "2026-12-02T10:00:00.000Z" } },
            },
          }
        : {}),
    });
  };

  /** `lines` without what they say while a promotion or a move holds an app with a standby. */
  const withoutPromotion = (lines: readonly string[]) =>
    lines.map((line) => line.replace(/"held (?:promotion|move) "\*\) .*? ;; /g, ""));

  it("starts the standby by its own rule, after the pull and before the services' up", () => {
    const plan = withStandby("app");
    const script = switchCommands(plan, []);
    const rule = standbyStart(plan, APP_SERVER);
    expect(rule.length).toBeGreaterThan(0);
    const at = script.indexOf(rule[0] ?? "");
    expect(script.slice(at, at + rule.length)).toEqual(rule);
    expect(script[at - 2]?.trim()).toBe("docker compose pull");
    expect(script[at - 1]).toBe("fi");
    expect(
      script.slice(at + rule.length).find((line) => line.startsWith("docker compose up")),
    ).toMatch(/^docker compose up -d --no-deps --wait /);
    // Only the rule names the standby: the services' up, the port repair and the setup don't.
    const others = withoutPromotion([
      ...script.slice(0, at),
      ...script.slice(at + rule.length),
    ]).join("\n");
    expect(others).not.toMatch(/\bdb\b|db-pooler|standby\.signal/);
  });

  it("has no rule on the app's server while the standby is elsewhere, nor without one", () => {
    for (const plan of [withStandby("box-2"), withStandby()]) {
      const script = switchCommands(plan, []).join("\n");
      expect(script).not.toContain("standby.signal");
    }
    expect(withoutPromotion(switchCommands(withStandby("box-2"), []))).toEqual(
      switchCommands(withStandby(), []),
    );
  });
});

describe("a rollback that restores the snapshot on a game server (#259)", () => {
  const base = testPlan();
  const GAME = DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: { agent: { enabled: true, allowedActions: ["status", "restart"] } },
  });
  const START =
    'if [ -n "$(docker compose ps -aq opscrew-game-agent 2> /dev/null)" ]; then docker compose start opscrew-game-agent; fi';
  const stopsAgent = (line: string) =>
    line.trim().startsWith("docker compose stop app") && line.endsWith(" opscrew-game-agent");

  it("stops the game agent with the app before the snapshot is restored, and starts it with the app", () => {
    const start = switchCommands(GAME, []);
    const stop = start.findIndex(stopsAgent);
    const restore = start.findIndex((line) => line.includes('snapshot_restore "$target"'));
    expect(stop).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(stop);
    // Giving up starts the running version again, the agent with it.
    const giveUps = start.filter((line) => line.includes("docker compose start app"));
    expect(giveUps.length).toBeGreaterThan(0);
    for (const line of giveUps) expect(line).toContain(START);
    // A plan without the agent is as it was.
    expect(switchCommands(base, []).join("\n")).not.toContain("opscrew-game-agent");
  });

  it("puts the data back with the agent stopped in the rollback script, and starts it with the version that ran", () => {
    const back = rollbackCommands(GAME);
    const stop = back.findIndex(stopsAgent);
    const putBack = back.findIndex((line) => line.includes('snapshot_restore "$saved"'));
    expect(stop).toBeGreaterThan(-1);
    expect(putBack).toBeGreaterThan(stop);
    expect(back.slice(putBack).some((line) => line.trim() === START)).toBe(true);
    expect(rollbackCommands(base).join("\n")).not.toContain("opscrew-game-agent");
  });
});

describe.skipIf(!shWorks())(
  "the rollback of a web copy the autoscaler keeps stopped (ADR 0042, T7717)",
  { timeout: 120_000 },
  () => {
    const RUNNING = `ghcr.io/acme/shop@sha256:${"c".repeat(64)}`;
    const BEFORE = "GREETING=hello-from-before";
    const NOW = "GREETING=hello-from-the-new-run";
    const base = testPlan({ domain: "shop.example.com" });
    const key = (n: number) => `${String(n).repeat(42)}A=`;
    /** web-2, a web copy behind the app's own edge (no managed load balancer). */
    const copyPlan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
        },
      ],
      network: {
        range: "10.200.0.0/24",
        members: [
          { name: APP_SERVER, address: "10.200.0.1", port: 51820, publicKey: key(1) },
          { name: "web-2", address: "10.200.0.2", port: 51820, publicKey: key(2) },
        ],
      },
    });
    /**
     * The fake `docker`: logs every call; web-2's app-proxy is up on its private address. `up` says
     * what it does first, and a write that fails ends it, as Compose's does.
     */
    const docker = [
      "#!/bin/sh",
      'case "$*" in "compose up"*) echo " Container shop-app-1" >&2 || exit 1 ;; esac',
      'echo "docker $*" >> "$WORK/docker.log"',
      'case "$*" in',
      '  "compose port app-proxy 80") echo 10.200.0.2:18090 ;;',
      '  "compose ps -aq app") echo c1 ;;',
      '  "inspect --format {{.Name}} "*) echo /shop-app-1 ;;',
      "esac",
    ].join("\n");

    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-copy-inactive-")).replaceAll("\\", "/");
      fakeBin(work, { docker, flock: FAKE_FLOCK });
      write(`${appsDir()}/shop/compose.yaml`, "services: {}\n");
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    const file = (name: string) => `${appsDir()}/shop/${name}`;
    const env = () => ({ WORK: work, OPSCREW_APPS_DIR: appsDir(), OPSCREW_EDGE_DIR: edgeDir() });
    const calls = () => read(`${work}/docker.log`) ?? "";
    const switchCopy = (image: string, mode: string) =>
      runSh(copyServerSwitchCommands(copyPlan, "web-2"), [image, mode], env());
    const rollBack = (image: string) =>
      runSh(copyServerRollbackCommands(copyPlan, "web-2"), [image], env());

    it("after a full rollback, the inactive copy is created on the version before and not started", () => {
      write(file(".env"), `APP_IMAGE=${OLD}\n`);
      write(file("app.env"), `${BEFORE}\n`);
      const start = switchCopy(IMAGE, "inactive");
      expect(start.status, start.output).toBe(0);
      expect(read(file(".start.switched"))?.trim()).toBe("inactive");

      rmSync(`${work}/docker.log`);
      const back = rollBack(IMAGE);
      expect(back.stdout, back.output).toBe("restored");
      expect(read(file(".env"))).toBe(`APP_IMAGE=${OLD}\n`);
      expect(calls()).toContain("docker compose up --no-start --no-deps app");
      expect(calls()).not.toContain("compose up -d");
      expect(calls()).not.toContain("kamal-proxy");
    });

    it("after a values-only rollback, the inactive copy is created on the values before and not started", () => {
      // The prepull step of this run wrote the new values; the image stays the one it runs.
      write(file(".env"), `APP_IMAGE=${RUNNING}\n`);
      write(file("app.env.previous"), `${BEFORE}\n`);
      write(file("app.env"), `${NOW}\n`);
      const start = switchCopy(RUNNING, "inactive");
      expect(start.status, start.output).toBe(0);

      rmSync(`${work}/docker.log`);
      const back = rollBack(RUNNING);
      expect(back.stdout, back.output).toBe("restored");
      expect(read(file(".env"))).toBe(`APP_IMAGE=${RUNNING}\n`);
      expect(read(file("app.env"))).toBe(`${BEFORE}\n`);
      expect(calls()).toContain("docker compose up --no-start --no-deps app");
      expect(calls()).not.toContain("compose up -d");
    });

    it("a switch removes the values a step before the start kept there, the copy active or not (T7718)", () => {
      fakeBin(work, {
        // web-2's app-proxy serves the app, and answers the health check.
        docker: [
          "#!/bin/sh",
          'case "$*" in',
          '  "compose port app-proxy 80") echo 10.200.0.2:18090 ;;',
          '  "compose ps -aq app") echo c1 ;;',
          '  "inspect --format {{.Name}} "*) echo /shop-app-1 ;;',
          '  *"kamal-proxy list"*) echo shop ;;',
          "esac",
        ].join("\n"),
        curl: "#!/bin/sh\nexit 0",
      });
      for (const mode of ["deploy", "inactive"]) {
        rmSync(file(".start.switched"), { force: true });
        write(file(".env"), `APP_IMAGE=${OLD}\n`);
        write(file(".values.before/app.env"), `${BEFORE}\n`);
        write(file(".values.before/run"), "4242.1\n");
        const start = switchCopy(IMAGE, mode);
        expect(start.status, start.output).toBe(0);
        expect(read(file(".env"))).toBe(`APP_IMAGE=${IMAGE}\n`);
        expect(existsSync(file(".start.switched")), mode).toBe(true);
        expect(existsSync(file(".values.before")), mode).toBe(false);
      }
    });

    it("an active copy starts again on the version before, through its app-proxy", () => {
      // What the switch of an active copy leaves: its marker, empty.
      write(file(".env"), `APP_IMAGE=${IMAGE}\n`);
      write(file(".env.previous"), `APP_IMAGE=${OLD}\n`);
      write(file("app.env"), `${BEFORE}\n`);
      write(file(".start.switched"), "");

      const back = rollBack(IMAGE);
      expect(back.stdout, back.output).toBe("restored");
      expect(read(file(".env"))).toBe(`APP_IMAGE=${OLD}\n`);
      expect(calls()).toContain("docker compose up -d --no-deps --no-recreate --scale");
      expect(calls()).toContain("kamal-proxy deploy shop");
      expect(calls()).not.toContain("--no-start");
    });

    it("an active copy goes back to the end when the connection is lost (#671)", () => {
      write(file(".env"), `APP_IMAGE=${IMAGE}\n`);
      write(file(".env.previous"), `APP_IMAGE=${OLD}\n`);
      write(file("app.env"), `${BEFORE}\n`);
      write(file(".start.switched"), "");

      // Nobody reads its last word, `restored`, so its exit code says nothing here.
      runShLost(copyServerRollbackCommands(copyPlan, "web-2"), [IMAGE], env());
      expect(read(file(".env"))).toBe(`APP_IMAGE=${OLD}\n`);
      expect(calls()).toContain("docker compose up -d --no-deps --no-recreate --scale");
      expect(calls()).toContain("kamal-proxy deploy shop");
      expect(existsSync(file(".env.previous"))).toBe(false);
    });

    it("removes .stopped on a copy server during switch, and keeps it when held (T7908)", () => {
      write(file(".env"), `APP_IMAGE=${OLD}\n`);
      write(file(STOPPED_MARKER), '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');
      // Held refusal leaves .stopped intact.
      write(file(RESTORE_HELD), "restore\n");
      const held = switchCopy(IMAGE, "inactive");
      expect(held.status).not.toBe(0);
      expect(existsSync(file(STOPPED_MARKER))).toBe(true);

      // Once unheld, switch removes .stopped.
      rmSync(file(RESTORE_HELD));
      const start = switchCopy(IMAGE, "inactive");
      expect(start.status, start.output).toBe(0);
      expect(existsSync(file(STOPPED_MARKER))).toBe(false);
    });
  },
);

describe.skipIf(!shWorks())(
  "waking a stopped app on deploy, rollback and promote (T7908)",
  { timeout: 180_000 },
  () => {
    const WAKE_DOCKER = FAKE_DOCKER.replace(
      '  "compose ps") cut -d " " -f 1 "$state" ;;',
      [
        '  "compose ps")',
        '    if [ "$3" = -aq ] && [ -n "${4:-}" ]; then',
        '      case " ${EXISTING_SERVICES:-db} " in *" $4 "*) echo "c-$4" ;; esac',
        "    else",
        '      cut -d " " -f 1 "$state"',
        "    fi ;;",
        '  "compose start")',
        "    shift 2",
        '    if [ -n "${START_FAIL:-}" ]; then echo "is unhealthy" >&2; exit 1; fi',
        '    for _a in "$@"; do',
        '      case "$_a" in -*) continue ;; esac',
        '      case " ${EXISTING_SERVICES:-db} " in *" $_a "*) ;; *) echo "no such service container: $_a" >&2; exit 1 ;; esac',
        "    done ;;",
      ].join("\n"),
    ).replace(
      '  "compose run") echo "a one-off container ran: $*" >&2; exit 1 ;;',
      '  "compose run") exit 0 ;;',
    );
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-wake-")).replaceAll("\\", "/");
      fakeBin(work, { docker: WAKE_DOCKER, flock: FAKE_FLOCK });
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    function dbAndCachePlan(extra: Record<string, unknown> = {}): DeployPlan {
      const base = localhostPlan();
      return DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, releaseCommand: "npm run migrate" },
        services: [
          {
            name: "db",
            kind: "postgres",
            version: "17",
            enabled: true,
            memoryMb: 256,
            reason: "test",
            licence: "PostgreSQL",
            options: {},
          },
          {
            name: "cache",
            kind: "valkey",
            version: "8",
            enabled: true,
            memoryMb: 64,
            reason: "test",
            licence: "BSD-3-Clause",
            options: { mode: "cache" },
          },
        ],
        ...extra,
      });
    }

    /**
     * The fake Docker with a release container: `compose run` leaves it (`run` says how that ends),
     * `ps` finds it only by the project in the app's `compose.yaml`, its service and as a one-off,
     * and `rm` removes it, unless STUCK.
     */
    function withRelease(run: string): void {
      const file = `${work}/bin/docker`;
      const one = [
        '  "ps -aq"|"ps -q")',
        '    named="$(sed -n "s/^name: //p" compose.yaml)"',
        '    for label in "project=$named" service=release oneoff=True; do',
        '      case " $* " in *" label=com.docker.compose.$label "*) ;; *) exit 0 ;; esac',
        "    done",
        '    if [ -f "$WORK/release-runs" ]; then echo c-release; fi ;;',
        '  "rm --force")',
        '    if [ -n "${STUCK:-}" ]; then exit 1; fi',
        '    if [ "$3" = c-release ]; then rm -f "$WORK/release-runs"; fi ;;',
        `  "compose run") touch "$WORK/release-runs"; ${run} ;;`,
      ].join("\n");
      const docker = readFileSync(file, "utf8").replace('  "compose run") exit 0 ;;', () => one);
      expect(docker).toContain(one);
      fakeBin(work, { docker });
    }
    const releaseRuns = () => existsSync(`${work}/release-runs`);
    const calls = () => (read(`${work}/docker.log`) ?? "").split("\n");
    /** The start script with the release command's limit at `seconds`. */
    function limitedTo(seconds: number): string[] {
      const plan = dbAndCachePlan();
      upload(plan, "shop.localhost");
      const script = switchCommands(plan, [], localFiles("shop.localhost"));
      const short = script.map((line) =>
        line
          .replace("-s KILL 3600", `-s KILL ${seconds}`)
          .replace("-ge 3600 ]", `-ge ${seconds} ]`),
      );
      expect(short.filter((line, i) => line !== script[i])).toHaveLength(2);
      return short;
    }

    it("stops a release command that never ends, removes its container and keeps the app (#622)", () => {
      withRelease("echo migrated; exec sleep 30");
      const began = Date.now();
      const res = run(limitedTo(1));
      expect(Date.now() - began).toBeLessThan(25_000);
      expect(res.status, res.output).toBe(1);
      expect(res.output).toContain(
        "::error::The release command (app.releaseCommand in opscrew/plan.yaml) didn't finish within 60 minutes, so it was stopped. Check that it exits when its work is done. The new version was not started and the previous version keeps serving.",
      );
      expect(read(`${appsDir()}/shop/release.log`)).toContain("migrated");
      expect(releaseRuns()).toBe(false);
      const at = calls().indexOf("docker rm --force c-release");
      expect(at).toBeGreaterThan(
        calls().findIndex((line) => line.startsWith("docker compose run")),
      );
      expect(calls().slice(at).join("\n")).not.toContain("compose up");
    });

    it("says that a release command it couldn't stop may still run (#622)", () => {
      withRelease("exec sleep 30");
      const res = run(limitedTo(1), { STUCK: "1" });
      expect(res.status, res.output).toBe(1);
      expect(res.output).toContain(
        "didn't finish within 60 minutes, and OpsCrew couldn't stop it, so it may still run.",
      );
      expect(res.output).not.toContain("so it was stopped");
    });

    it("removes a release container an earlier deploy left before it runs its own (#622)", () => {
      withRelease('rm -f "$WORK/release-runs"');
      write(`${work}/release-runs`, "");
      const res = run(limitedTo(60));
      expect(res.status, res.output).toBe(0);
      const removed = calls().indexOf("docker rm --force c-release");
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(removed).toBeLessThan(
        calls().findIndex((line) => line.startsWith("docker compose run")),
      );
    });

    it("runs no second release command beside one it couldn't stop (#622)", () => {
      withRelease("exit 0");
      write(`${work}/release-runs`, "");
      const res = run(limitedTo(60), { STUCK: "1" });
      expect(res.status, res.output).toBe(1);
      expect(res.output).toContain(
        "::error::The release command (app.releaseCommand in opscrew/plan.yaml) of an earlier deploy may still run, and OpsCrew couldn't stop it",
      );
      expect(calls().some((line) => line.startsWith("docker compose run"))).toBe(false);
    });

    it("says a slow command failed, not that it was stopped, where it has no limit (#622)", () => {
      withRelease("sleep 2; exit 3");
      const script = limitedTo(1).map((line) =>
        line.replace("command -v timeout", "command -v no-such-timeout"),
      );
      const res = run(script);
      expect(res.status, res.output).toBe(1);
      expect(res.output).toContain("(app.releaseCommand in opscrew/plan.yaml) failed, so the");
      expect(res.output).not.toContain("didn't finish");
    });

    it("starts data services with docker compose start --wait before release and removes .stopped", () => {
      const plan = dbAndCachePlan();
      upload(plan, "shop.localhost");
      const marker = `${appsDir()}/shop/${STOPPED_MARKER}`;
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');

      const res = run(switchCommands(plan, [], localFiles("shop.localhost")));
      expect(res.status, res.output).toBe(0);
      expect(existsSync(marker)).toBe(false);

      const docker = (read(`${work}/docker.log`) ?? "").split("\n");
      const startIdx = docker.indexOf("docker compose start --wait db");
      const upIdx = docker.findIndex((l) => l.startsWith("docker compose up -d --no-deps --wait"));
      const releaseIdx = docker.findIndex((l) => l.startsWith("docker compose run --rm --no-deps"));
      expect(startIdx).toBeGreaterThanOrEqual(0);
      expect(upIdx).toBeGreaterThan(startIdx);
      expect(releaseIdx).toBeGreaterThan(startIdx);
      // Cache-mode Valkey is not a data service and is not named in `compose start --wait`.
      expect(docker[startIdx]).not.toContain("cache");
    });

    it("keeps .stopped when a data service can't start, until the deploy has started it (#773)", () => {
      const plan = dbAndCachePlan();
      upload(plan, "shop.localhost");
      const marker = `${appsDir()}/shop/${STOPPED_MARKER}`;
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');
      const script = switchCommands(plan, [], localFiles("shop.localhost"));
      const upFails = script.map((line) =>
        line.startsWith("docker compose up -d --no-deps --wait") ? "exit 1" : line,
      );
      expect(upFails).not.toEqual(script);
      expect(run(upFails, { START_FAIL: "1" }).status).toBe(1);
      expect(existsSync(marker)).toBe(true);

      const repaired = run(script, { START_FAIL: "1" });
      expect(repaired.status, repaired.output).toBe(0);
      expect(existsSync(marker)).toBe(false);
    });

    it("fails with .stopped in place when a caller needs the data services (#773)", () => {
      const plan = dbAndCachePlan();
      upload(plan, "shop.localhost");
      const marker = `${appsDir()}/shop/${STOPPED_MARKER}`;
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');
      const lines = [
        "set -eu",
        'cd "$OPSCREW_APPS_DIR/shop"',
        ...wakeStoppedLines(plan, undefined, { required: true }),
      ];
      expect(run(lines, { START_FAIL: "1" }).status).toBe(1);
      expect(existsSync(marker)).toBe(true);
      expect(run(lines).status).toBe(0);
      expect(existsSync(marker)).toBe(false);
    });

    it("skips a newly added data service with no container yet instead of failing compose start", () => {
      const plan = dbAndCachePlan({
        services: [
          ...dbAndCachePlan().services,
          {
            name: "queue",
            kind: "valkey",
            version: "8",
            enabled: true,
            memoryMb: 64,
            reason: "test",
            licence: "BSD-3-Clause",
            options: { mode: "queue" },
          },
        ],
      });
      upload(plan, "shop.localhost");
      const marker = `${appsDir()}/shop/${STOPPED_MARKER}`;
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');

      // Only `db` already has a container; `queue` is newly added (compose start fails if called for it).
      const res = run(switchCommands(plan, [], localFiles("shop.localhost")), {
        EXISTING_SERVICES: "db",
      });
      expect(res.status, res.output).toBe(0);
      expect(existsSync(marker)).toBe(false);
      const docker = (read(`${work}/docker.log`) ?? "").split("\n");
      expect(docker).toContain("docker compose start --wait db");
      expect(
        docker.some((l) => l.startsWith("docker compose start --wait") && l.includes("queue")),
      ).toBe(false);
    });

    it("refuses a canary deploy while the app is stopped and leaves .stopped intact", () => {
      const base = testPlan({ domain: "example.com" });
      const canaryPlan = DeployPlanSchema.parse({
        ...base,
        scaling: { canary: { enabled: true } },
      });
      upload(canaryPlan, "example.com", false);
      const marker = `${appsDir()}/shop/${STOPPED_MARKER}`;
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');

      const res = runSh(switchCommands(canaryPlan, []), [IMAGE, "canary", "10"], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(res.status).not.toBe(0);
      expect(res.output).toContain("opscrew start");
      expect(existsSync(marker)).toBe(true);
      expect(read(`${work}/docker.log`) ?? "").not.toContain("docker compose start --wait");
    });

    it("does not run docker compose start --wait when .stopped is absent", () => {
      const plan = dbAndCachePlan();
      upload(plan, "shop.localhost");

      const res = run(switchCommands(plan, [], localFiles("shop.localhost")));
      expect(res.status, res.output).toBe(0);
      expect(read(`${work}/docker.log`) ?? "").not.toContain("docker compose start --wait");
    });

    it("leaves .stopped untouched when refused by paused or held check", () => {
      const plan = dbAndCachePlan();
      upload(plan, "shop.localhost");
      const marker = `${appsDir()}/shop/${STOPPED_MARKER}`;
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');

      const paused = `${appsDir()}/shop/${CONTROLLER_PAUSED_FILE}`;
      write(paused, '{"pausedAt":"2026-12-12T09:00:00Z"}\n');
      const refusedPaused = run(switchCommands(plan, [], localFiles("shop.localhost")));
      expect(refusedPaused.status).not.toBe(0);
      expect(existsSync(marker)).toBe(true);
      rmSync(paused);

      const held = `${appsDir()}/shop/${RESTORE_HELD}`;
      write(held, "restore\n");
      const refusedHeld = run(switchCommands(plan, [], localFiles("shop.localhost")));
      expect(refusedHeld.status).not.toBe(0);
      expect(existsSync(marker)).toBe(true);
    });

    it("wakes a stopped app on rollback dispatch and on a promoted environment (same script)", () => {
      const plan = dbAndCachePlan();
      upload(plan, "shop.localhost");
      const marker = `${appsDir()}/shop/${STOPPED_MARKER}`;
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');

      const rb = runSh(
        switchCommands(plan, [], localFiles("shop.localhost")),
        [IMAGE, "rollback"],
        {
          WORK: work,
          OPSCREW_APPS_DIR: appsDir(),
          OPSCREW_EDGE_DIR: edgeDir(),
        },
      );
      expect(rb.status, rb.output).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(read(`${work}/docker.log`) ?? "").toContain("docker compose start --wait db");

      // Promoted environment uses the exact same switchCommands wake logic.
      const stagingBase = localhostPlan({ environment: "staging" });
      const promotedPlan = DeployPlanSchema.parse({
        ...stagingBase,
        app: { ...stagingBase.app, releaseCommand: "npm run migrate" },
        environment: { name: "staging", deploySource: { from: "promote", source: "dev" } },
        services: plan.services,
      });
      upload(promotedPlan, "shop-staging.localhost");
      const promotedMarker = `${appsDir()}/shop-staging/${STOPPED_MARKER}`;
      write(promotedMarker, '{"version":1,"stoppedAt":"2026-12-12T10:05:00Z"}\n');
      rmSync(`${work}/docker.log`);
      const prom = run(switchCommands(promotedPlan, [], localFiles("shop-staging.localhost")));
      expect(prom.status, prom.output).toBe(0);
      expect(existsSync(promotedMarker)).toBe(false);
      expect(read(`${work}/docker.log`) ?? "").toContain("docker compose start --wait db");
    });
  },
);
