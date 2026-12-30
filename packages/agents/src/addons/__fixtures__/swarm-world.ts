/**
 * What the container tests of the add-ons on a Docker Swarm share (feature 113, T11326): each add-on
 * is turned on with `opscrew addon enable`, deployed by what `opscrew provision` runs, and then used
 * as its user would. The Swarm is a real one of two nodes (`swarmNodes`), the user's own or one in a
 * real Portainer. Beside it: a server with HTTPS in front of Headscale, as the user puts one there,
 * which also plays Grafana Cloud and an HTTPS address of a Beszel hub elsewhere. Tests only.
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fakeSecret } from "@opscrew/core/testing";
import { HEADSCALE_HTTP_PORT, IMAGES, SWARM_GITEA_HTTP_PORT } from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { expect } from "vitest";
import { type DriftOptions, runDrift } from "../../drift";
import { readGiteaSecrets } from "../../gitea/secrets";
import { MINUTES, type SwarmNodes, TEST_DOMAIN } from "../../provision/__fixtures__/swarm-nodes";
import { monitoringPassword } from "../../provision/secrets";
import type { MemoryReporter, TestPhaseDeps } from "../../testing";
import { type AddonEnableOptions, addonEnable, addonStatus } from "../index";
import { BESZEL_EMAIL, readBeszelSecrets } from "../secrets";

export type AddonKind = Parameters<typeof addonEnable>[2];

/** Tailscale's own container, for the proof of Headscale's policy only. */
const TAILSCALE =
  "tailscale/tailscale:v1.106.6@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45";
/** Where Debian's and Alpine's images keep the certificates they trust. */
const TRUST = "/etc/ssl/certs/ca-certificates.crt";
const TRUST_MOUNT = `type=bind,source=${TRUST},target=${TRUST},readonly`;
const HUB_URL = `https://hub.${TEST_DOMAIN}`;
const GRAFANA_URL = `https://grafana.${TEST_DOMAIN}`;

/** Asks each second until `probe` answers something, at most `minutes`; `state` says why not. */
export async function waitFor<T>(
  what: string,
  probe: () => T | undefined | Promise<T | undefined>,
  minutes = 5,
  state: () => string = () => "",
): Promise<T> {
  const deadline = Date.now() + minutes * MINUTES;
  let last = "";
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}. ${last.slice(-600)}\n${state()}`);
    }
    await sleep(2_000);
  }
}

export interface SwarmWorldInput {
  nodes: SwarmNodes;
  deps: TestPhaseDeps;
  /** The app's stack. */
  stack: string;
  /** Runs what `opscrew provision` runs on the saved plan, each plan approved. */
  provision(): Promise<void>;
  /** The collaborators of `opscrew addon status` and `opscrew drift`. */
  services: NonNullable<DriftOptions["services"]>;
  /** The stack file `name` was deployed with, as the Swarm's side keeps it. */
  stackFile(name: string): Promise<string>;
}

export type SwarmWorld = Awaited<ReturnType<typeof swarmWorld>>;

/** The add-ons as their user has them, on the Swarm of `input`. */
export async function swarmWorld(input: SwarmWorldInput) {
  const { nodes, deps } = input;
  const [manager] = nodes.names;
  const given = {
    grafana: fakeSecret("generic-password", "grafana-cloud"),
    logged: fakeSecret("github-pat", "in a log line"),
  };
  const files = await mkdtemp(join(tmpdir(), "opscrew-swarm-world-"));
  const env = deps.env as Record<string, string | undefined>;
  const saved = () => readArtifact("plan", deps.paths.files.plan);

  await nodes.pullPublic(IMAGES.headscale.ref);
  // The nodes trust the test's certificate; what runs beside them takes the same file.
  const trust = join(files, "trust.crt");
  await writeFile(trust, nodes.shell(manager, `cat ${TRUST}`));
  const hash = nodes.onManager("run", "--rm", IMAGES.caddy.ref, "caddy", "hash-password", "-p", given.grafana);
  const site = (name: string, ...lines: string[]) =>
    [`https://${name}.${TEST_DOMAIN} {`, "tls /cert.pem /key.pem", ...lines, "}"].join("\n");
  const caddyfile = join(files, "Caddyfile");
  await writeFile(
    caddyfile,
    [
      "{\nadmin off\n}",
      site("hs", `reverse_proxy ${manager}:8081`),
      site("hub", `reverse_proxy ${nodes.network}-hub:8090`),
      site(
        "grafana",
        "log",
        `basic_auth {\n1000001 ${hash}\n1000002 ${hash}\n}`,
        "respond 204",
      ),
      "",
    ].join("\n"),
  );
  const front = nodes.beside(
    "front",
    ["hs", "hub", "grafana"].flatMap((name) => ["--network-alias", `${name}.${TEST_DOMAIN}`]),
    IMAGES.caddy.ref,
    ["caddy", "run", "--config", "/Caddyfile"],
    {
      "/Caddyfile": caddyfile,
      "/cert.pem": nodes.certificate.cert,
      "/key.pem": nodes.certificate.key,
    },
  );
  // Headscale listens on the data node alone: what the user puts in front of it runs there.
  nodes.onManager(
    ...["run", "--detach", "--name", "headscale-front", "--network", "host", IMAGES.caddy.ref],
    ...["caddy", "reverse-proxy", "--from", "http://:8081"],
    ...["--to", `127.0.0.1:${HEADSCALE_HTTP_PORT}`],
  );

  /** GETs or POSTs JSON from the manager itself, where the add-ons listen. */
  const ask = (url: string, headers: Record<string, string> = {}, body?: object) => {
    const options = Object.entries({
      ...headers,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    }).map(([name, value]) => `--header '${name}: ${value}'`);
    if (body !== undefined) options.push(`--post-data '${JSON.stringify(body)}'`);
    const text = nodes.shell(manager, `wget -qO- -T 15 ${options.join(" ")} '${url}'`);
    return text === "" ? undefined : JSON.parse(text);
  };
  const containerSpec = (service: string, field: "Args" | "Env") =>
    nodes.onManager(
      ...["service", "inspect", service, "--format"],
      `{{json .Spec.TaskTemplate.ContainerSpec.${field}}}`,
    );
  const basic = (user: string, password: string) => ({
    Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
  });

  /** What the stack's services do, with the last lines each printed. */
  const state = (stack: string) =>
    nodes.shell(
      manager,
      `for s in $(docker stack services --format '{{.Name}}' ${stack}); do echo "== $s"; docker service ps --no-trunc --format '{{.Name}} {{.Node}} {{.CurrentState}} {{.Error}}' $s | head -n 5; docker service logs --raw --tail 15 $s 2>&1 | cut -c1-400; done`,
    );
  /** Waits until every service of the stack runs in full, and then that none fails. */
  async function allUp(stack: string): Promise<void> {
    const full = () => {
      const lines = nodes
        .onManager("stack", "services", "--format", "{{.Name}} {{.Replicas}}", stack)
        .split("\n");
      return lines.every((line) => /(\d+)\/\1(?: |$)/.test(line)) ? true : undefined;
    };
    await waitFor(`all of ${stack}`, full, 6, () => state(stack));
    const failed = () =>
      nodes
        .onManager("stack", "ps", "--format", "{{.Name}} {{.CurrentState}} {{.Error}}", stack)
        .split("\n")
        .filter((line) => /failed|rejected/i.test(line)).length;
    const before = failed();
    await sleep(20_000);
    if (full() === undefined || failed() !== before) {
      throw new Error(`${stack} keeps failing:\n${state(stack)}`);
    }
  }

  const beszel = (hub: string) => {
    const login = (password: string, identity = BESZEL_EMAIL) => {
      const { token } = ask(`${hub}/api/collections/users/auth-with-password`, {}, {
        identity,
        password,
      }) as { token: string };
      return { Authorization: token };
    };
    return {
      login,
      /** Waits until the hub shows both nodes up, under their names, with figures of their own. */
      async nodesShown(session: Record<string, string>, stack: string): Promise<void> {
        const systems = () =>
          ask(`${hub}/api/collections/systems/records`, session).items as {
            id: string;
            name: string;
            status: string;
          }[];
        const found = await waitFor(
          "both nodes in Beszel",
          () => {
            const up = systems().filter(({ status }) => status === "up");
            return up.length === 2 ? up : undefined;
          },
          5,
          () => `${JSON.stringify(systems())}\n${state(stack)}`,
        );
        expect(found.map(({ name }) => name).sort()).toEqual([...nodes.names].sort());
        for (const { id, name } of found) {
          const last = (collection: string) =>
            ask(
              `${hub}/api/collections/${collection}/records?sort=-created&perPage=1&filter=system%3D%22${id}%22`,
              session,
            ).items[0]?.stats;
          const stats = await waitFor(`the figures of ${name}`, () => last("system_stats"));
          expect(stats.mp, name).toBeGreaterThan(0);
          expect(stats.dp, name).toBeGreaterThan(0);
          expect(stats.cpu, name).toBeGreaterThanOrEqual(0);
          const containers = (await waitFor(`the containers of ${name}`, () =>
            last("container_stats"),
          )) as { n: string }[];
          expect(containers.length, name).toBeGreaterThan(0);
        }
        // No node is there twice, or as another one.
        expect(systems()).toHaveLength(2);
      },
    };
  };

  return {
    given,
    saved,
    state,
    allUp,
    async enable(kind: AddonKind, options: AddonEnableOptions = {}) {
      if (kind === "grafana-cloud") env.OPSCREW_GRAFANA_CLOUD_TOKEN = given.grafana;
      return addonEnable(deps, await saved(), kind, {
        ...(kind === "grafana-cloud"
          ? {
              metricsUrl: `${GRAFANA_URL}/api/prom/push`,
              metricsUser: "1000001",
              logsUrl: `${GRAFANA_URL}/loki/api/v1/push`,
              logsUser: "1000002",
            }
          : {}),
        ...(kind === "gitea"
          ? { hostname: `git.${TEST_DOMAIN}`, adminEmail: "admin@example.com" }
          : {}),
        ...(kind === "headscale" ? { hostname: `hs.${TEST_DOMAIN}` } : {}),
        ...options,
      });
    },

    /** Grafana has each node's figures and logs, and no token that a container printed. */
    async monitoringWorks() {
      nodes.onManager(
        ...["service", "create", "--detach", "--name", "talker", IMAGES.caddy.ref],
        ...["sh", "-c", `while true; do echo "token ${given.logged}"; sleep 5; done`],
      );
      const auth = basic("admin", await monitoringPassword(deps, "grafanaAdminPassword"));
      const grafana = "http://127.0.0.1:3000/api";
      const uid = async (name: string) =>
        (await waitFor(
          `Grafana's ${name}`,
          () => ask(`${grafana}/datasources/name/${name}`, auth).uid,
        )) as string;
      const prometheus = `${grafana}/datasources/proxy/uid/${await uid("Prometheus")}/api/v1`;
      const loki = `${grafana}/datasources/proxy/uid/${await uid("Loki")}/loki/api/v1`;
      const values = async (what: string, url: string, wanted: readonly string[]) =>
        waitFor(
          what,
          () => {
            const { data = [] } = ask(url, auth) as { data?: string[] };
            return wanted.every((one) => data.includes(one)) ? data : undefined;
          },
          5,
          () => `${JSON.stringify(ask(url, auth))}\n${state("opscrew-monitoring")}`,
        );
      await values("both nodes' figures", `${prometheus}/label/server/values`, nodes.names);
      for (const figure of [
        "node_cpu_seconds_total",
        "node_memory_MemTotal_bytes",
        "node_filesystem_size_bytes",
        "node_load1",
      ]) {
        const { data } = ask(`${prometheus}/query?query=count%20by(server)(${figure})`, auth);
        expect(data.result, figure).toHaveLength(2);
      }
      await values("both nodes' logs", `${loki}/label/server/values`, nodes.names);
      await values("the stacks' logs", `${loki}/label/stack/values`, [
        input.stack,
        "opscrew-monitoring",
      ]);
      const line = await waitFor("the line with a token", () => {
        const query = encodeURIComponent('{service="talker"}');
        const { data } = ask(`${loki}/query_range?query=${query}&limit=1`, auth);
        return data.result[0]?.values[0]?.[1] as string | undefined;
      });
      expect(line).toContain("token <opscrew:");
      expect(line.includes(given.logged)).toBe(false);
      nodes.onManager("service", "rm", "talker");
    },

    /** Grafana Cloud, played by the server beside the Swarm, takes both kinds with the token. */
    async grafanaCloudWorks() {
      // The image trusts only public certificates: the test's own is the one thing added.
      nodes.onManager(
        ...["service", "update", "--detach=true", "--mount-add", TRUST_MOUNT],
        "opscrew-grafana-cloud_alloy",
      );
      const logs = () => dockerLogs(front);
      for (const path of ["/api/prom/push", "/loki/api/v1/push"]) {
        await waitFor(
          `a push to ${path}`,
          () =>
            logs()
              .split("\n")
              .some((entry) => entry.includes(`"uri":"${path}"`) && entry.includes('"status":204'))
              ? true
              : undefined,
          5,
          () => `${logs().slice(-2_000)}\n${state("opscrew-grafana-cloud")}`,
        );
      }
    },

    /** Gitea lets its administrator in, and nobody else with that name. */
    async giteaWorks() {
      const secrets = await readGiteaSecrets(deps);
      const user = `http://127.0.0.1:${SWARM_GITEA_HTTP_PORT}/api/v1/user`;
      const me = await waitFor(
        "Gitea's administrator",
        () => ask(user, basic("gitea-admin", String(secrets?.adminPassword))),
        5,
        () => state("opscrew-gitea"),
      );
      expect(me).toMatchObject({ is_admin: true, email: "admin@example.com" });
      expect(() => ask(user, basic("gitea-admin", "wrong"))).toThrow(/401/);
      expect(nodes.nodesOf("opscrew-gitea_gitea")).toEqual(["manager"]);
    },

    async beszelHubWorks() {
      const hub = beszel("http://127.0.0.1:8090");
      const secrets = await readBeszelSecrets(deps);
      if (secrets?.mode !== "hub") throw new Error("OpsCrew keeps no secrets of Beszel's hub.");
      const session = await waitFor("Beszel's login", () => hub.login(secrets.password), 5, () =>
        state("opscrew-beszel"),
      );
      await hub.nodesShown(session, "opscrew-beszel");
    },

    /** From hub to agent mode as the refusal says, against a hub elsewhere. */
    async beszelAgentWorks() {
      // In use until the hub's container is gone.
      await waitFor("the hub's volume to go", () =>
        nodes.onManager("volume", "rm", "opscrew-beszel_beszel_data"),
      );
      await rm(deps.paths.files.beszelSecrets);
      nodes.beside("hub", [], IMAGES.beszel.ref, []);
      const url = `http://${nodes.network}-hub:8090`;
      const password = fakeSecret("generic-password", "the user's own hub");
      const email = "me@example.com";
      await waitFor("the hub elsewhere", () => {
        ask(`${url}/api/health`);
        return true;
      });
      ask(`${url}/api/beszel/create-user`, {}, { email, password });
      const hub = beszel(url);
      const session = hub.login(password, email);
      const { key } = ask(`${url}/api/beszel/info`, session) as { key: string };
      const { token } = ask(
        `${url}/api/beszel/universal-token?enable=1&permanent=1`,
        session,
      ) as { token: string };
      env.OPSCREW_BESZEL_TOKEN = token;
      await this.enable("beszel", { mode: "agent", hubUrl: HUB_URL, hubKey: key });
      await input.provision();
      // The image trusts only public certificates: the test's own is the one thing added.
      await waitFor("Beszel's agents to be on the Swarm", () =>
        nodes.onManager(
          ...["service", "update", "--detach=true", "--mount-add", TRUST_MOUNT],
          "opscrew-beszel_beszel-agent",
        ),
      );
      await hub.nodesShown(session, "opscrew-beszel");
      const shown = await this.shown();
      for (const [where, text] of Object.entries(shown)) {
        expect(text.includes(token), where).toBe(false);
      }
    },

    /** Joins a person's computer outside the Swarm and a gateway on the app's own network. */
    async joinVpn() {
      const server = await waitFor("Headscale", () =>
        nodes.onManager("ps", "--quiet", "--filter", "name=opscrew-headscale_headscale\\."),
      );
      const headscale = (...args: string[]) =>
        nodes.onManager("exec", server, "headscale", ...args);
      headscale("users", "create", "admin");
      const [user] = JSON.parse(headscale("users", "list", "--output", "json")) as { id: string }[];
      const key = (...args: string[]) =>
        headscale("preauthkeys", "create", "--user", String(user?.id), ...args);
      const settings = (hostname: string, authKey: string, state: string) =>
        Object.entries({
          TS_AUTHKEY: authKey,
          TS_STATE_DIR: state,
          TS_USERSPACE: "true",
          TS_HOSTNAME: hostname,
          TS_EXTRA_ARGS: `--login-server=https://hs.${TEST_DOMAIN}`,
        }).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
      // As the guide's gateway (docs/guide/docker-swarm.md), but it also hands on two ports that the
      // plan doesn't list, and trusts the test's certificate.
      const serve = {
        TCP: {
          5432: { TCPForward: "db:5432" },
          6379: { TCPForward: "box:6379" },
          3000: { TCPForward: "app:3000" },
        },
      };
      nodes.shell(manager, "docker config create vpn-gateway-serve -", JSON.stringify(serve));
      nodes.shell(
        manager,
        "docker secret create vpn-gateway-key -",
        `${key("--tags", "tag:opscrew-shop")}\n`,
      );
      const id = nodes.onManager("info", "--format", "{{.Swarm.NodeID}}");
      nodes.onManager(
        ...["service", "create", "--detach", "--name", "vpn-gateway"],
        ...["--constraint", `node.id==${id}`, "--mount", TRUST_MOUNT],
        ...["--network", `${input.stack}_internal`, "--network", `${input.stack}_edge`],
        ...["--secret", "vpn-gateway-key"],
        ...["--config", "source=vpn-gateway-serve,target=/serve.json"],
        ...["--mount", "type=volume,source=vpn-gateway,target=/var/lib/tailscale"],
        ...["--env", "TS_SERVE_CONFIG=/serve.json"],
        ...settings("gateway", "file:/run/secrets/vpn-gateway-key", "/var/lib/tailscale"),
        TAILSCALE,
      );
      const laptop = nodes.beside("laptop", settings("laptop", key(), "/tmp/state"), TAILSCALE, [], {
        [TRUST]: trust,
      });
      const gateway = () =>
        nodes.onManager("ps", "--quiet", "--filter", "name=vpn-gateway").split("\n")[0] ?? "";
      const said = () =>
        `${nodes.onManager("service", "logs", "--raw", "--tail", "40", "vpn-gateway")}\n${dockerLogs(laptop).slice(-3_000)}\n${state("opscrew-headscale")}`;
      const online = await waitFor(
        "both devices in the VPN",
        () => {
          const nodesSeen = JSON.parse(headscale("nodes", "list", "--output", "json")) as {
            given_name: string;
            ip_addresses: string[];
            online: boolean;
          }[];
          return nodesSeen.filter((node) => node.online).length === 2 ? nodesSeen : undefined;
        },
        5,
        said,
      );
      const address = online.find(({ given_name }) => given_name === "gateway")?.ip_addresses[0];
      const questions = {
        // PostgreSQL's request for TLS, which it answers with one letter.
        5432: "\\000\\000\\000\\010\\004\\322\\026\\057",
        6379: "PING\\r\\n",
        3000: "GET / HTTP/1.0\\r\\n\\r\\n",
      };
      /** What the person's computer gets from `port` of the gateway; empty when nothing. */
      const fromLaptop = (port: keyof typeof questions) =>
        nodes.shell(
          laptop,
          `(printf '${questions[port]}'; sleep 8) | timeout 20 tailscale --socket=/tmp/tailscaled.sock nc ${address} ${port} 2>/dev/null | head -c 40 | tr -d '\\000' || true`,
        );
      return {
        said,
        fromLaptop,
        /** What the gateway itself gets from the app's `service`, past the VPN. */
        fromGateway: (service: string, port: keyof typeof questions) =>
          nodes.onManager(
            ...["exec", gateway(), "sh", "-c"],
            `(printf '${questions[port]}'; sleep 3) | timeout 10 nc ${service} ${port} | head -c 400`,
          ),
        /** How many packets the gateway dropped because the policy says no. */
        refused: () => {
          const metrics = nodes.onManager("exec", gateway(), "tailscale", "--socket=/tmp/tailscaled.sock", "metrics", "print");
          const [, count = "0"] =
            /tailscaled_inbound_dropped_packets_total\{[^}]*reason="acl"[^}]*\} (\d+)/.exec(
              metrics,
            ) ?? [];
          return Number(count);
        },
      };
    },

    /** Every text OpsCrew or the Swarm shows, by where it is. */
    async shown(): Promise<Record<string, string>> {
      const services = nodes
        .onManager("service", "ls", "--format", "{{.Name}}")
        .split("\n")
        .filter((name) => /^opscrew-/.test(name));
      const stacks = [...new Set(services.map((name) => name.split("_")[0] ?? ""))];
      const requests = (deps.approvalHandler as { requests?: unknown[] }).requests ?? [];
      return {
        "what OpsCrew said": (deps.reporter as MemoryReporter).text(),
        "the audit log": JSON.stringify(deps.audit.entries),
        "the approvals": JSON.stringify(requests),
        "the plan": JSON.stringify(await saved()),
        ...Object.fromEntries(
          await Promise.all(
            stacks.map(async (name) => [`the stack file of ${name}`, await input.stackFile(name)]),
          ),
        ),
        ...Object.fromEntries(
          services.map((name) => [
            `the log of ${name}`,
            nodes.shell(manager, `docker service logs --raw ${name} 2>&1 || true`),
          ]),
        ),
      };
    },

    /** No secret of an add-on is in anything shown; what containers read as files, in no setting. */
    async secretsStaySecret() {
      const hub = await readBeszelSecrets(deps);
      const gitea = await readGiteaSecrets(deps);
      if (hub?.mode !== "hub" || gitea === undefined) throw new Error("Secrets are missing.");
      const asFiles = {
        "Beszel's password": hub.password,
        "Beszel's token": hub.token,
        "the Beszel hub's key": hub.hubKey.split("\n")[1] ?? hub.hubKey,
        "Gitea's password": gitea.adminPassword,
      };
      const all = {
        ...asFiles,
        "Gitea's key": gitea.secretKey,
        "Grafana's password": await monitoringPassword(deps, "grafanaAdminPassword"),
        "Grafana Cloud's token": given.grafana,
      };
      const settings = nodes.shell(manager, "docker service inspect $(docker service ls -q)");
      for (const [name, value] of Object.entries(asFiles)) {
        expect(settings.includes(value), `${name} in a service's settings`).toBe(false);
      }
      const shown = await this.shown();
      for (const [name, value] of Object.entries(all)) {
        for (const [where, text] of Object.entries(shown)) {
          expect(text.includes(value), `${name} in ${where}`).toBe(false);
        }
      }
    },

    /** `addon status` says that all of it runs, and `drift` finds nothing about the add-ons. */
    async statusAndDrift(): Promise<string[]> {
      const { swarm = [] } = await addonStatus(deps, await saved(), { services: input.services });
      for (const { addon, services = [] } of swarm) {
        expect(services.length, addon).toBeGreaterThan(0);
        for (const { name, running, wanted } of services) {
          expect(`${addon} ${name} ${running}`).toBe(`${addon} ${name} ${wanted}`);
        }
      }
      const report = await runDrift(deps, { services: input.services });
      return [...(report.host?.differences ?? []), ...(report.portainer?.differences ?? [])]
        .map(({ title }) => title)
        .filter((title) => /add-on/i.test(title));
    },

    /** A service's variables, and its command's arguments, as the Swarm has them. */
    serviceEnv: (service: string) => containerSpec(service, "Env"),
    serviceArgs: (service: string) => containerSpec(service, "Args"),

    /** The add-ons' stacks on the Swarm, their secrets and their volumes. */
    left() {
      const names = (...args: string[]) =>
        nodes
          .onManager(...args, "--format", "{{.Name}}")
          .split("\n")
          .filter((name) => name.startsWith("opscrew-") && !name.startsWith(input.stack))
          .sort();
      return {
        stacks: names("stack", "ls"),
        secrets: names("secret", "ls", "--filter", "label=dev.opscrew.addon-secret"),
        volumes: names("volume", "ls"),
      };
    },
    remove: () => rm(files, { recursive: true, force: true }),
  };
}

/** What the container `name` of this computer's Docker printed. */
function dockerLogs(name: string): string {
  const { stdout, stderr } = spawnSync("docker", ["logs", name], { encoding: "utf8" });
  return `${stdout}${stderr}`;
}

/** `plan` without its database, as before the app has one. */
export function withoutDatabase(plan: DeployPlan): DeployPlan {
  return {
    ...plan,
    services: [],
    app: { ...plan.app, env: plan.app.env.filter(({ name }) => name !== "DATABASE_URL") },
  };
}
