import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { testContext } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import {
  API_IMAGES,
  apiAnswer,
  runStamp,
  type StampShell,
  stampLoop,
  stampPlan,
  versionOf,
} from "./__fixtures__/stamp";
import { renderSwarmStack } from "./index";

/*
 * The Swarm stack's status reader and stamp in their pinned images: `caddy validate` on the
 * Caddyfile of swarm-status, the proxy in front of a fake Docker answering requests, and the
 * stamp's loop in the curl image's own shell. Runs only with OPSCREW_DOCKER_TESTS=1; each
 * container is named, limited and removed.
 */

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const version = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
  });
  return version.status === 0 ? undefined : "Docker is not available";
}

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the Swarm status reader: ${reason}`);

const LIMITS = ["--memory", "4g", "--cpus", "4"];
const started: string[] = [];

/** A container name of this run, removed after the tests. */
function containerName(role: string): string {
  const name = `opscrew-swarm-status-${role}-${randomBytes(4).toString("hex")}`;
  started.push(name);
  return name;
}

function docker(args: string[], input?: string) {
  const run = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: 240_000,
    ...(input === undefined ? {} : { input }),
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}`, stdout: run.stdout };
}

/** Lines that write `content` to `path` in a container's shell. */
const writeFile = (path: string, content: string) => [
  `mkdir -p "$(dirname ${path})"`,
  `cat > ${path} <<'OPSCREW_EOF'`,
  content.replace(/\n$/, ""),
  "OPSCREW_EOF",
];

/** swarm-status's Caddyfile and the stamp's two reads (path and query), from `shop`'s stack. */
function rendered() {
  const plan = stampPlan();
  const { configs } = renderSwarmStack(plan, testContext(), {
    configs: "external",
    dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a",
  });
  const caddyfile = configs.find((config) => config.path === "configs/swarm-status")?.content;
  if (caddyfile === undefined) throw new Error("no swarm-status Caddyfile");
  const reads = [...stampLoop(plan).matchAll(/"\$api([^"]*)"/g)].map((match) => match[1] ?? "");
  return { caddyfile, reads };
}

/** A fake Docker on the socket swarm-status passes to: it answers `<method> <request URI>`. */
const FAKE_DOCKER = [
  "{",
  "\tadmin off",
  "\tauto_https off",
  "\tpersist_config off",
  "}",
  "",
  "http:// {",
  "\tbind unix//var/run/docker.sock",
  '\trespond "docker saw {method} {uri}" 200',
  "}",
  "",
].join("\n");

describe.skipIf(reason !== undefined)("the Swarm status reader (OPSCREW_DOCKER_TESTS=1)", () => {
  afterAll(() => {
    for (const name of started) spawnSync("docker", ["rm", "-f", "-v", name], { encoding: "utf8" });
  });

  it("caddy validate accepts swarm-status's Caddyfile", () => {
    const { caddyfile } = rendered();
    const script = [
      "set -e",
      ...writeFile("/etc/caddy/Caddyfile", caddyfile),
      "caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile",
    ].join("\n");
    const run = docker(
      [
        "run",
        "--rm",
        "-i",
        "--name",
        containerName("validate"),
        ...LIMITS,
        IMAGES.caddy.ref,
        "sh",
        "-s",
      ],
      script,
    );
    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain("Valid configuration");
  }, 300_000);

  it("passes the stamp's two reads to Docker and answers 403 to anything else", () => {
    const { caddyfile, reads } = rendered();
    const [service, tasks] = reads;
    expect(service).toBe("/services/opscrew-shop_app");
    const query = (tasks ?? "").slice("/tasks?".length);
    const other = encodeURIComponent(
      JSON.stringify({
        service: { "opscrew-shop_stamp": true },
        "desired-state": { running: true },
      }),
    );

    // swarm-status as the stack runs it (read-only root, only Caddy's own capability), with a
    // fake Docker on its socket.
    const proxy = containerName("proxy");
    const start = docker([
      "run",
      "-d",
      "--name",
      proxy,
      ...LIMITS,
      "--read-only",
      "--tmpfs",
      "/data",
      "--tmpfs",
      "/config",
      "--tmpfs",
      "/var/run",
      "--tmpfs",
      "/etc/caddy",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "NET_BIND_SERVICE",
      "--entrypoint",
      "/bin/sh",
      IMAGES.caddy.ref,
      "-c",
      [
        "set -e",
        ...writeFile("/etc/caddy/Caddyfile", caddyfile),
        ...writeFile("/etc/caddy/Docker", FAKE_DOCKER),
        "caddy run --config /etc/caddy/Docker --adapter caddyfile &",
        "exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile",
      ].join("\n"),
    ]);
    expect(start.status, start.output).toBe(0);

    const requests: [string, string, string][] = [
      ["GET", `${service}`, "200 docker saw GET /services/opscrew-shop_app"],
      ["HEAD", `${service}`, "200 "],
      ["GET", `${tasks}`, `200 docker saw GET /tasks?${query}`],
      // Any change.
      ["POST", `${service}/update`, "403 "],
      ["POST", `${service}`, "403 "],
      ["DELETE", `${service}`, "403 "],
      ["POST", `${tasks}`, "403 "],
      ["PUT", `${tasks}`, "403 "],
      // Every task, or another service's, or the filter with more beside it.
      ["GET", "/tasks", "403 "],
      ["GET", `/tasks?filters=${other}`, "403 "],
      ["GET", `${tasks}&filters=${other}`, "403 "],
      ["GET", `/tasks?filters=${other}&${query}`, "403 "],
      ["GET", `${tasks}&limit=1`, "403 "],
      // Other paths.
      ["GET", "/services", "403 "],
      ["GET", "/services/opscrew-shop_stamp", "403 "],
      ["GET", `${service}/logs`, "403 "],
      ["GET", "/containers/json", "403 "],
      ["GET", "/secrets", "403 "],
      ["GET", "/info", "403 "],
      ["GET", "/v1.47/services/opscrew-shop_app", "403 "],
      ["GET", `${service}/../../containers/json`, "403 "],
    ];
    const script = [
      `for i in $(seq 1 100); do [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080${service})" = 200 ] && break; sleep 0.2; done`,
      ...requests.map(
        ([method, path]) =>
          `printf '%s\\n' "$(curl -s --path-as-is -X ${method} ${method === "HEAD" ? "-I -o /dev/null " : ""}-w '%{http_code} ' '${`http://127.0.0.1:8080${path}`}')"`,
      ),
    ].join("\n");
    const run = docker([
      "run",
      "--rm",
      "--name",
      containerName("client"),
      ...LIMITS,
      "--network",
      `container:${proxy}`,
      "--entrypoint",
      "/bin/sh",
      IMAGES.curl.ref,
      "-c",
      script,
    ]);
    expect(run.status, run.output).toBe(0);
    const answers = run.stdout.trimEnd().split("\n");
    expect(answers).toHaveLength(requests.length);
    requests.forEach(([method, path, expected], n) => {
      // curl prints the body, then the status code after it.
      const answer = answers[n] ?? "";
      const code = answer.slice(-4).trim();
      const body = answer.slice(0, -4);
      expect(`${code} ${body}`, `${method} ${path}`).toBe(expected);
    });
  }, 300_000);

  it("runs the stamp's loop in the stamp's own image", () => {
    const busybox: StampShell = {
      at: () => "/work",
      run: (script, env, work) => {
        const run = docker([
          "run",
          "--rm",
          "--name",
          containerName("stamp"),
          ...LIMITS,
          "-u",
          "0:0",
          "-v",
          `${work}:/work`,
          ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
          "--entrypoint",
          "/bin/sh",
          IMAGES.curl.ref,
          "-c",
          script,
        ]);
        return { status: run.status, output: run.output };
      },
    };
    const { v1, v2, v3 } = API_IMAGES;
    const look = (service: string, tasks: string) => ({
      service: apiAnswer(service),
      tasks: apiAnswer(tasks),
    });
    const rollback = runStamp(busybox, {
      image: v2,
      looks: [
        look("updating.service.json", "mixed.tasks.json"),
        look("rollback-started.service.json", "v1.tasks.json"),
      ],
      before: `${versionOf(v1)}\n`,
    });
    expect(rollback.status, rollback.output).toBe(0);
    expect(rollback.written).toEqual([versionOf(v1), `failed rollback_started ${versionOf(v2)}`]);

    const completed = runStamp(busybox, {
      image: v3,
      looks: [{}, look("completed.service.json", "v3.tasks.json")],
      before: `failed rollback_completed ${versionOf(v2)}\n`,
    });
    expect(completed.status, completed.output).toBe(0);
    expect(completed.written).toEqual(["-", versionOf(v3)]);
    expect(completed.files).toEqual(["version"]);

    const stale = runStamp(busybox, {
      image: v3,
      looks: [look("rollback-completed.service.json", "v1.tasks.json")],
    });
    expect(stale.written).toEqual(["-"]);
  }, 300_000);
});
