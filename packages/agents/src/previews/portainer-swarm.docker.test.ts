/**
 * The preview gate (feature 113, plan.md D7) on a real, throwaway Docker Swarm of two nodes
 * (`swarmNodes`) with the pinned Portainer CE on its manager, set up by `opscrew provision` through
 * Portainer's API. Everything asks the gate as GitHub does, through the gate's Caddy, which is where
 * the Cloudflare Tunnel's connector sends it; only Cloudflare and GitHub are played.
 *
 * It is refused beside another stack. It gets nothing it doesn't need and refuses what isn't its; a
 * preview starts from a private image and is served; the bounds hold; a stack the user adds later and
 * one with a preview's name stay as they are; idle previews go on their own; and `opscrew destroy`
 * leaves nothing of it.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { inspectCertificate, pinnedRequest } from "@opscrew/connector-portainer";
import { sha256Hex } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MINUTES,
  SEED,
  type SwarmNodes,
  swarmNodes,
  until,
} from "../provision/__fixtures__/swarm-nodes";
import { REGISTRY_TOKEN_VAR } from "../provision/portainer";
import { rotatePreviewToken } from "../rotate/previews";
import { gatePreviewTestPlan, PREVIEW_ZONE } from "../testing";
import {
  failure,
  GATE,
  type GateWorld,
  gateToken,
  gateWorld,
  mergeSetup,
  PACKAGE_TOKEN,
  PROD_STRIPE,
  readyToDestroy,
  STRIPE,
} from "./__fixtures__/gate";
import { listPreviews } from "./list";
import { previewLogs } from "./logs";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping the preview gate in a real Portainer: ${SKIP}.`);

const APP = "shop-preview";
const GATE_HOST = `gate.${PREVIEW_ZONE}`;
const STATE = `/srv/apps/${APP}/previews/state`;
const PORTAINER_PORT = 9443;
/** A stack of the user's own, which the gate must leave as it is. */
const OTHER = "blog";
const stackOf = (pr: number) => `opscrew-${APP}-pr-${pr}`;
const digestOf = (image: string) => image.slice(image.indexOf("@") + 1);

/** The previews' plan, with a private image, a release command and a seed. */
function gatePlan(environmentId: number): DeployPlan {
  const plan = gatePreviewTestPlan({
    deployed: false,
    environmentId,
    previews: { cap: 2, seed: SEED, privateImage: true },
  });
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, releaseCommand: "sh /app/migrate.sh" },
    services: plan.services.map((service) =>
      service.kind === "postgres"
        ? { ...service, options: { ...service.options, logins: "separate" } }
        : service,
    ),
  });
}

/** Starts Portainer on the manager, as its user would, and answers how OpsCrew reaches it. */
async function startPortainer(nodes: SwarmNodes) {
  const socket = "/var/run/docker.sock:/var/run/docker.sock";
  const port = `${PORTAINER_PORT}:${PORTAINER_PORT}`;
  nodes.onManager(
    ...["run", "--detach", "--name", "portainer", "--publish", port, "--volume", socket],
    ...["--volume", "portainer:/data", IMAGES.portainer.ref],
  );
  const url = `https://${nodes.addressOf(PORTAINER_PORT)}`;
  const deadline = Date.now() + 3 * MINUTES;
  /** What `probe` answers, tried again until it does. */
  const patient = async <T>(probe: () => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await probe();
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await sleep(1_000);
      }
    }
  };
  const { fingerprint } = await patient(() => inspectCertificate(url));
  const request = pinnedRequest({ url, certFingerprint: fingerprint });
  const api = async (
    path: string,
    type?: string,
    body?: string,
    headers: Record<string, string> = {},
  ) => {
    const answer = await request({
      method: body === undefined ? "GET" : "POST",
      path,
      headers: {
        Accept: "application/json",
        ...(type === undefined ? {} : { "Content-Type": type }),
        ...headers,
      },
      timeoutMs: MINUTES,
      ...(body === undefined ? {} : { body }),
    });
    if (answer.status < 200 || answer.status >= 300) {
      throw new Error(`Portainer refused ${path} (HTTP ${answer.status}).`);
    }
    return (answer.body === "" ? {} : JSON.parse(answer.body)) as Record<string, unknown>;
  };
  const json = (path: string, body: object, headers?: Record<string, string>) =>
    api(path, "application/json", JSON.stringify(body), headers);
  await patient(() => api("/api/system/status"));
  const logs = await nodes.manager.run("docker logs portainer 2>&1");
  const setup = /^\s*setup_token=([0-9a-f]{16,})\b/m.exec(logs.stdout)?.[1];
  const password = randomBytes(24).toString("base64url");
  await json(
    "/api/users/admin/init",
    { Username: "admin", Password: password },
    setup === undefined ? {} : { "X-Setup-Token": setup },
  );
  const { jwt } = await json("/api/auth", { Username: "admin", Password: password });
  const session = { Authorization: `Bearer ${String(jwt)}` };
  const boundary = `opscrew-${randomBytes(12).toString("hex")}`;
  const part = (name: string, value: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const environment = await api(
    "/api/endpoints",
    `multipart/form-data; boundary=${boundary}`,
    `${part("Name", "local")}${part("EndpointCreationType", "1")}--${boundary}--\r\n`,
    session,
  );
  const token = await json("/api/users/1/tokens", { description: "test", password }, session);
  return {
    url,
    certFingerprint: fingerprint,
    environmentId: Number(environment.Id),
    token: String(token.rawAPIKey),
  };
}

/**
 * One HTTP request to the gate's Caddy, for the gate's front to run with its Node.js, the only
 * one here on Caddy's network: what to ask comes on standard input.
 */
const REQUEST = [
  'const { host, path, method, headers, body } = JSON.parse(require("fs").readFileSync(0, "utf8"));',
  `const to = { host: "${GATE}_caddy", port: 80, path, method, headers: { ...headers, host } };`,
  "const say = (status, text) => console.log(JSON.stringify({ status, text }));",
  'const req = require("http").request(to, (res) => {',
  '  let text = "";',
  '  res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => say(res.statusCode, text));',
  "});",
  'req.on("error", (error) => say(0, String(error.code)));',
  "req.end(body);",
].join("\n");

interface Ask {
  host?: string;
  path?: string;
  method?: string;
  token?: string;
  headers?: Record<string, string>;
}

describe.skipIf(SKIP !== undefined)("the preview gate in a real Portainer", () => {
  let nodes: SwarmNodes;
  let w: GateWorld;
  let plan: DeployPlan;
  let token = "";
  /** What a stack of the user's own runs, which came after the gate. */
  let otherTasks = "";
  let v1 = "";

  const lines = (text: string) => text.split("\n").filter((line) => line !== "");
  const servicesOf = (stack: string) =>
    lines(
      nodes.onManager(
        ...["service", "ls", "--filter", `label=com.docker.stack.namespace=${stack}`],
        ...["--format", "{{.Name}} {{.Replicas}}"],
      ),
    );
  const volumesOf = (pr: number) => {
    const label = `label=com.docker.stack.namespace=${stackOf(pr)}`;
    return lines(nodes.onManager("volume", "ls", "--quiet", "--filter", label));
  };
  /** The running container of the gate's `service`. */
  const container = (service: string) =>
    until(`the gate's ${service}`, () => {
      const filter = `label=com.docker.swarm.service.name=${GATE}_${service}`;
      const running = ["--filter", "status=running", "--filter", filter];
      return lines(nodes.onManager("ps", "--quiet", "--no-trunc", ...running))[0];
    });
  /** Runs `script` in Node.js in the gate's front, as whoever breaks into it could. */
  const inFront = async (script: string, input = "", timeoutMs = 10 * MINUTES) => {
    const id = await container("gate");
    const ran = await nodes.manager.run(`docker exec --interactive ${id} node -e '${script}'`, {
      input,
      timeoutMs,
    });
    if (ran.exitCode !== 0)
      throw new Error(`Node.js in the front failed: ${ran.stderr.slice(-500)}`);
    return ran.stdout.trim();
  };
  const http = async (body: string, ask: Ask = {}) => {
    const { host = GATE_HOST, path = "/v1/previews", method = "POST", headers = {} } = ask;
    const authorization = ask.token === undefined ? {} : { authorization: `Bearer ${ask.token}` };
    const input = { host, path, method, body, headers: { ...authorization, ...headers } };
    return JSON.parse(await inFront(REQUEST, JSON.stringify(input))) as {
      status: number;
      text: string;
    };
  };
  /** Asks the gate as GitHub does: its answer's last line before the exit code, and that code. */
  const ask = async (request: string) => {
    const { status, text } = await http(request, { token });
    expect(status, text).toBe(200);
    const said = lines(text);
    const exitCode = Number(/^exit (\d+)$/.exec(said.at(-1) ?? "")?.[1]);
    return { exitCode, answer: said.at(-2) ?? "", all: said };
  };
  /** What the preview `pr` serves at the address `answer` names. */
  const served = (answer: string) =>
    http("", { host: answer.split(" ").at(-1) ?? "", path: "/", method: "GET" });
  const starts = (pr: number) =>
    lines(nodes.query(stackOf(pr), "select kind, version, login from starts order by at"));
  const tasksOf = (stack: string) =>
    nodes.onManager("stack", "ps", "--no-trunc", "--format", "{{.ID}} {{.CurrentState}}", stack);
  /** How the preview `pr` stands, for a failure's message. */
  const about = (pr: number, answer: string) => {
    const said = [answer];
    for (const look of [() => tasksOf(stackOf(pr)), runnerLog]) {
      try {
        said.push(look());
      } catch (error) {
        said.push(String(error));
      }
    }
    return said.join("\n");
  };
  /** The stack's tasks by id alone: they stay the same while nothing touches it. */
  const taskIds = (stack: string) =>
    lines(tasksOf(stack))
      .map((line) => line.split(" ")[0])
      .join(" ");
  const deployByHand = async (stack: string) => {
    const file = `services:\\n  web:\\n    image: ${IMAGES.alpine.ref}\\n    command: ["sleep", "3600"]\\n    volumes: ["data:/data"]\\nvolumes:\\n  data: {}\\n`;
    const deploy = `printf '${file}' > /tmp/${stack}.yaml && docker stack deploy --detach=true -c /tmp/${stack}.yaml ${stack}`;
    const { exitCode, stderr } = await nodes.manager.run(deploy);
    expect(exitCode, stderr).toBe(0);
    await until(`the stack ${stack}`, () => tasksOf(stack).includes("Running") || undefined);
  };
  const removeByHand = async (stack: string) => {
    nodes.onManager("stack", "rm", stack);
    await until(`the end of ${stack}`, () =>
      nodes.onManager("network", "ls", "--quiet", "--filter", `name=${stack}`) === ""
        ? true
        : undefined,
    );
  };
  const runnerLog = () => nodes.onManager("service", "logs", "--raw", `${GATE}_runner`);

  /** How the gate's tasks stand, for a failure's message. */
  const gateTasks = () => {
    const format = "{{.Name}} {{.CurrentState}} {{.Error}}";
    return nodes.onManager("stack", "ps", "--no-trunc", "--format", format, GATE);
  };

  beforeAll(async () => {
    nodes = await swarmNodes({
      publish: [PORTAINER_PORT],
      // The gate signs in as the image's owner, with the token of `previews.privateImage`.
      reader: { user: "acme", password: PACKAGE_TOKEN },
    });
    const real = await startPortainer(nodes);
    w = await gateWorld({
      plan: gatePlan(real.environmentId),
      real,
      publicImage: false,
      env: { [REGISTRY_TOKEN_VAR]: PACKAGE_TOKEN },
      scopes: "read:packages",
    });
    // Not beside anything else: whoever breaks into the gate would control that too.
    await deployByHand(OTHER);
    const refused = await failure(w.run());
    expect(refused.message).toContain(`This Docker Swarm also has "${OTHER}"`);
    expect(nodes.onManager("stack", "ls", "--format", "{{.Name}}")).toBe(OTHER);
    expect(nodes.onManager("config", "ls", "--quiet")).toBe("");
    await removeByHand(OTHER);

    // The gate's connector starts, but reaches no Cloudflare from here: it only tries.
    for (const protocol of ["tcp", "udp"]) {
      const drop = `iptables -I DOCKER-USER -p ${protocol} --dport 7844 -j DROP`;
      const { exitCode, stderr } = await nodes.manager.run(drop);
      expect(exitCode, stderr).toBe(0);
    }
    const { result, requests } = await w.run().catch((error: Error) => {
      throw new Error(`${error.message}\n${gateTasks()}`);
    });
    expect(result).toMatchObject({ stackApplied: true });
    // It would give up after some minutes, and Portainer calls the stack failed until it is back.
    nodes.onManager("pause", await container("cloudflared"));
    const approval = requests.find(({ kind }) => kind === "stack-apply");
    expect(approval).toMatchObject({ allowDestroy: true, confirmPhrase: APP });
    expect(approval?.details).toContain("controls the whole Swarm, every other stack included");
    token = await gateToken(w);
    plan = await readArtifact("plan", w.first.deps.paths.files.plan);
    await until(
      "the gate's services",
      () => {
        const up = servicesOf(GATE);
        return ["caddy", "gate", "runner"].every((name) => up.includes(`${GATE}_${name} 1/1`))
          ? true
          : undefined;
      },
      5,
    ).catch((error: Error) => {
      throw new Error(`${error.message}\n${gateTasks()}`);
    });
  }, 25 * MINUTES);
  afterAll(async () => nodes?.remove(), 5 * MINUTES);

  it("gives the half GitHub reaches no Docker, and the half with Docker no way in or out", {
    timeout: 5 * MINUTES,
  }, async () => {
    const inspected = async (service: string) =>
      JSON.parse(nodes.onManager("inspect", await container(service)))[0] as {
        HostConfig: { ReadonlyRootfs: boolean; CapDrop: string[]; Privileged: boolean };
        Mounts: { Source: string }[];
        NetworkSettings: {
          Networks: Record<string, { IPAddress: string }>;
          Ports: Record<string, unknown>;
        };
      };
    for (const service of ["caddy", "gate", "runner"]) {
      const { HostConfig, Mounts, NetworkSettings } = await inspected(service);
      expect(HostConfig).toMatchObject({ ReadonlyRootfs: true, Privileged: false });
      expect(HostConfig.CapDrop).toEqual(["ALL"]);
      expect(Object.values(NetworkSettings.Ports).filter((port) => port !== null)).toEqual([]);
      const socket = Mounts.some(({ Source }) => Source.endsWith("docker.sock"));
      expect(socket, service).toBe(service === "runner");
      const networks = Object.keys(NetworkSettings.Networks).sort();
      if (service === "runner") expect(networks).toEqual([`${GATE}_alone`]);
      else expect(networks).not.toContain(`${GATE}_alone`);
    }
    const runner = await container("runner");
    const inside = (command: string) =>
      nodes.onManager("exec", runner, "sh", "-c", `${command} 2>&1 || true`);
    expect(inside("grep CapEff /proc/1/status")).toMatch(/^CapEff:\s+0{16}$/);
    expect(inside("touch /x")).toContain("Read-only file system");
    // Its one network leads nowhere: no route out, not to the manager itself and not to the front.
    expect(inside("ip route")).not.toContain("default");
    const manager = (await nodes.manager.run("hostname -i")).stdout.trim().split(/\s+/)[0] ?? "";
    expect(inside("command -v nc")).toContain("/nc");
    const open = await nodes.manager.run(`nc -z -w 3 ${manager} 2377 && echo reached`);
    expect(open.stdout).toContain("reached");
    const front = Object.values((await inspected("gate")).NetworkSettings.Networks);
    const addresses = front.map(({ IPAddress }) => IPAddress).filter((address) => address !== "");
    for (const address of [
      "1.1.1.1:443",
      `${manager}:2377`,
      ...addresses.map((ip) => `${ip}:8080`),
    ]) {
      const [host, port] = address.split(":");
      expect(inside(`nc -z -w 3 ${host} ${port} && echo reached`), address).not.toContain(
        "reached",
      );
    }
    const half = await inFront(
      'const { existsSync, writeFileSync } = require("fs"); let wrote = "wrote"; try { writeFileSync("/run/opscrew/answers/x", "") } catch (error) { wrote = error.code } console.log(existsSync("/var/run/docker.sock"), wrote, process.getuid())',
    );
    expect(half).toMatch(/^false (?:EROFS|EACCES) 1000$/);

    // The gate knows the token's hash only, and nothing of it knows Portainer's.
    const all = nodes.onManager(
      "service",
      "inspect",
      ...["cloudflared", "caddy", "gate", "runner"].map((name) => `${GATE}_${name}`),
    );
    expect(all).toContain(sha256Hex(token));
    expect(all).not.toContain(token);
    expect(all).not.toContain("PORTAINER");
  });

  it("stays as approved, and refuses the old token once it is rotated", {
    timeout: 10 * MINUTES,
  }, async () => {
    await mergeSetup(w);
    w.engine.scenario.changes = [];
    const { result } = await w.run({ planOnly: true });
    expect(result.typedNames).toBeUndefined();

    const { deps } = await w.deps();
    const old = token;
    await rotatePreviewToken(deps, plan, { services: w.services });
    token = await gateToken(w);
    expect(token).not.toBe(old);
    await until("the gate's new front", () => {
      const spec = nodes.onManager("service", "inspect", `${GATE}_gate`);
      return spec.includes(sha256Hex(token)) && spec.includes('"State": "completed"')
        ? true
        : undefined;
    });
    expect((await http("list", { token: old })).status).toBe(401);
    expect((await ask("list")).exitCode).toBe(0);
  });

  it("refuses every request that isn't GitHub's, over HTTP", {
    timeout: 10 * MINUTES,
  }, async () => {
    await deployByHand(OTHER);
    otherTasks = taskIds(OTHER);
    const digest = `sha256:${"ab".repeat(32)}`;
    expect((await http("list")).status).toBe(401);
    expect((await http("list", { token: `${token}x` })).status).toBe(401);
    expect((await http("list", { token: sha256Hex(token) })).status).toBe(401);
    expect((await http("list", { token, path: "/v1/previews/../../etc/passwd" })).status).toBe(404);
    expect((await http("", { token, method: "GET" })).status).toBe(405);
    expect((await http("x".repeat(129), { token })).status).toBe(413);
    expect([0, 413]).toContain((await http("x".repeat(4096), { token })).status);
    for (const request of [
      "",
      "up 7",
      `up 0 ${digest}`,
      `up 7 ${digest};id`,
      `up 7 ${digest} --privileged`,
      `up 7\n${digest}`,
      "up 7 ghcr.io/evil/image:latest",
      "down ../7",
      "down blog",
      "logs 7",
      "gc",
      "close",
      "version: '3.8'",
    ]) {
      expect((await http(request, { token })).status, request).toBe(400);
    }
    // Any other name under the domain leads nowhere.
    const { status, text } = await http("list", {
      token,
      host: `pr-7-abcdefghij.${PREVIEW_ZONE}`,
    });
    expect([status, text]).toEqual([200, ""]);
    expect(await ask("list")).toMatchObject({
      exitCode: 0,
      answer: "opscrew-swarm-preview: listed 0/2",
    });
    expect(taskIds(OTHER)).toBe(otherTasks);
  });

  it("does no more for the half GitHub reaches when someone broke into it", {
    timeout: 10 * MINUTES,
  }, async () => {
    const digest = `sha256:${"ab".repeat(32)}`;
    /** Hands the runner `text` as the front does, whatever it is, and reads the answer. */
    const hand = (text: string, name = `1791590400000-${randomBytes(16).toString("hex")}`) =>
      inFront(
        `const fs = require("fs"); const { name, text } = JSON.parse(fs.readFileSync(0, "utf8")); const dir = "/run/opscrew/"; fs.writeFileSync(dir + "requests/" + name, text); const end = Date.now() + 60000; const look = setInterval(() => { const there = fs.existsSync(dir + "requests/" + name); let said; try { said = fs.readFileSync(dir + "answers/" + name, "utf8") } catch {} if (said === undefined && there && Date.now() < end) return; clearInterval(look); console.log(said ?? "no answer") }, 200)`,
        JSON.stringify({ name, text }),
      );
    for (const [text, answer] of [
      ["logs 7", "refused command"],
      ["gc", "refused command"],
      [`up 7 ${digest} evil`, "refused request"],
      [`up 7 ${digest}\n--privileged`, "refused request"],
      ["down 7;docker ps", "refused request"],
      ["down ../../blog", "refused path"],
      ["up 7 sha256:abc", "refused digest"],
      ["x".repeat(5_000), "refused command"],
    ] as const) {
      expect(await hand(text), text).toBe(`opscrew-swarm-preview: ${answer}\nexit 2`);
    }
    expect(await hand("list", "evil")).toBe("no answer");
    // A link leads the runner to no file of its own.
    const linked = await inFront(
      `const fs = require("fs"); const at = "/run/opscrew/requests/1791590400000-${"0".repeat(32)}"; fs.symlinkSync("/srv/apps/${APP}/previews/values.env", at); const end = Date.now() + 60000; const look = setInterval(() => { let there = true; try { fs.lstatSync(at) } catch { there = false } if (there && Date.now() < end) return; clearInterval(look); console.log(there, fs.readdirSync("/run/opscrew/answers").some((name) => name.endsWith("${"0".repeat(32)}"))) }, 200)`,
    );
    expect(linked).toBe("false false");
    expect(servicesOf(stackOf(7))).toEqual([]);
    expect(taskIds(OTHER)).toBe(otherTasks);
  });

  it("starts two previews at once from the private image, each with its own data", {
    timeout: 25 * MINUTES,
  }, async () => {
    v1 = digestOf(nodes.build("v1"));
    const [seven, eight] = await Promise.all([ask(`up 7 ${v1}`), ask(`up 8 ${v1}`)]);
    for (const [pr, { exitCode, answer }] of [
      [7, seven],
      [8, eight],
    ] as const) {
      expect(exitCode, about(pr, answer)).toBe(0);
      expect(answer).toMatch(
        new RegExp(`^opscrew-swarm-preview: running pr-${pr}-[a-z0-9]{10}\\.${PREVIEW_ZONE}$`),
      );
      expect(await served(answer)).toEqual({ status: 200, text: "v1" });
      expect(starts(pr)).toEqual(
        expect.arrayContaining([
          "release|v1|app_owner",
          "web|v1|app_runtime",
          "seed|v1|app_runtime",
        ]),
      );
    }
    // The preview environment's own value, and nothing of the gate's, of prod's or of GitHub's.
    const names = servicesOf(stackOf(7)).map((line) => line.split(" ")[0] ?? "");
    const preview = nodes.onManager("service", "inspect", ...names);
    expect(preview).toContain(STRIPE);
    for (const secret of [PROD_STRIPE, PACKAGE_TOKEN, token]) expect(preview).not.toContain(secret);
    expect(preview).not.toContain("docker.sock");
  });

  it("keeps to its bounds, and to its own previews", { timeout: 15 * MINUTES }, async () => {
    expect(await ask(`up 9 ${v1}`)).toMatchObject({
      exitCode: 3,
      answer: "opscrew-swarm-preview: cap 2/2",
    });
    expect(servicesOf(stackOf(9))).toEqual([]);
    // No image of this repository has this digest.
    expect(await ask(`up 8 sha256:${"ab".repeat(32)}`)).toMatchObject({
      exitCode: 4,
      answer: "opscrew-swarm-preview: failed pull",
    });
    // Someone else's stack under a preview's name.
    await deployByHand(stackOf(5));
    const before = taskIds(stackOf(5));
    for (const request of ["down 5", `up 5 ${v1}`]) {
      expect(await ask(request)).toMatchObject({
        exitCode: 2,
        answer: "opscrew-swarm-preview: refused label",
      });
    }
    expect(taskIds(stackOf(5))).toBe(before);
    expect(taskIds(OTHER)).toBe(otherTasks);
  });

  it("removes an idle preview itself, also after a restart, and keeps the others", {
    timeout: 15 * MINUTES,
  }, async () => {
    const runner = await container("runner");
    const idle = `sed -i "s/^updated=.*/updated=1/" ${STATE}/pr-8/.preview`;
    nodes.onManager("exec", runner, "sh", "-c", idle);
    // Something still uses its data: it isn't said to be removed then, and is tried again.
    const [volume = ""] = volumesOf(8);
    expect(volume).not.toBe("");
    const sleeper = [IMAGES.alpine.ref, "sleep", "3600"];
    nodes.onManager("run", "--detach", "--name", "holder", "--volume", `${volume}:/d`, ...sleeper);
    // The runner cleans up when it starts, then every hour.
    nodes.onManager("kill", runner);
    await until("the failed cleanup", () =>
      /^\S+ gc 8 .*failed remove$/m.test(runnerLog()) ? true : undefined,
    );
    expect(servicesOf(stackOf(8))).toEqual([]);
    expect(volumesOf(8)).toEqual([volume]);
    expect((await ask("list")).all.find((line) => line.startsWith("8 "))).toMatch(/^8 removing /);
    expect(await ask("down 8")).toMatchObject({
      exitCode: 4,
      answer: "opscrew-swarm-preview: failed remove",
    });
    nodes.onManager("rm", "--force", "holder");
    nodes.onManager("kill", await container("runner"));
    await until("the idle preview's end", () =>
      /^\S+ gc 8 .*removed$/m.test(runnerLog()) ? true : undefined,
    );
    expect(volumesOf(8)).toEqual([]);
    // The one that stays gets its next version, at the same address.
    const before = (await ask("list")).all
      .find((line) => line.startsWith("7 "))
      ?.split(" ")
      .at(-1);
    const { exitCode, answer } = await ask(`up 7 ${digestOf(nodes.build("v2"))}`);
    expect(exitCode, about(7, answer)).toBe(0);
    expect(answer.split(" ").at(-1)).toBe(before);
    expect(await served(answer)).toEqual({ status: 200, text: "v2" });
    expect(starts(7).filter((line) => line.startsWith("seed|"))).toEqual(["seed|v1|app_runtime"]);
  });

  it("removes a preview whose pull request is closed while it starts", {
    timeout: 15 * MINUTES,
  }, async () => {
    // The stack someone gave a preview's name takes one of the two places, until it is gone.
    expect((await ask("list")).answer).toBe("opscrew-swarm-preview: listed 2/2");
    await removeByHand(stackOf(5));
    expect((await ask("list")).answer).toBe("opscrew-swarm-preview: listed 1/2");
    const up = ask(`up 8 ${v1}`);
    let ended = false;
    const end = () => {
      ended = true;
    };
    up.then(end, end);
    await until("the preview's release command", () =>
      ended || servicesOf(stackOf(8)).some((line) => line.includes("_release ")) ? true : undefined,
    );
    expect(await ask("down 8")).toMatchObject({
      exitCode: 0,
      answer: "opscrew-swarm-preview: removed 8",
    });
    expect(await up).toMatchObject({ exitCode: 6, answer: "opscrew-swarm-preview: busy 0" });
    expect(servicesOf(stackOf(8))).toEqual([]);
    expect(volumesOf(8)).toEqual([]);
    expect((await ask("list")).answer).toBe("opscrew-swarm-preview: listed 1/2");
    await deployByHand(stackOf(5));
  });

  it("answers the user through Portainer", {
    timeout: 10 * MINUTES,
  }, async () => {
    const { deps } = await w.deps();
    const services = { portainer: {} };
    expect(await listPreviews(deps, plan, { services })).toMatchObject({
      cap: 2,
      previews: expect.arrayContaining([expect.objectContaining({ number: 7, state: "running" })]),
    });
    expect((await previewLogs(deps, plan, "7", { services })).join("\n")).toContain("== ");
    // What each request came to, in the runner's log; no value and no address.
    const log = runnerLog();
    expect(log).toMatch(/^\S+ up 7 .*running$/m);
    expect(log).toMatch(/^\S+ up 9 .*cap/m);
    for (const secret of [token, PACKAGE_TOKEN, STRIPE, PREVIEW_ZONE]) {
      expect(log).not.toContain(secret);
    }
  });

  it("goes with every preview and its data, and leaves the rest of the Swarm", {
    timeout: 20 * MINUTES,
  }, async () => {
    const foreign = taskIds(stackOf(5));
    const destroy = await readyToDestroy(w, () => servicesOf(GATE).length > 0);
    const { promise } = await destroy();
    const { remaining } = await promise;
    expect(remaining.join("\n")).toContain(`The stack ${stackOf(5)}, which only has a preview's`);

    for (const stack of [GATE, stackOf(7)]) {
      const label = `label=com.docker.stack.namespace=${stack}`;
      for (const kind of ["service", "network", "volume", "config"]) {
        expect(nodes.onManager(kind, "ls", "--quiet", "--filter", label), `${stack} ${kind}`).toBe(
          "",
        );
      }
    }
    expect(nodes.onManager("config", "ls", "--format", "{{.Name}}")).not.toContain("opscrew-");
    expect(taskIds(stackOf(5))).toBe(foreign);
    expect(taskIds(OTHER)).toBe(otherTasks);
    expect(nodes.onManager("ps", "--filter", "name=^portainer$", "--format", "{{.State}}")).toBe(
      "running",
    );
  });
});
