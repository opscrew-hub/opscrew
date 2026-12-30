/**
 * Folders in memory on a real Swarm (feature 113, T11326; FR-11312, FR-11315): `docker stack deploy`
 * ignores a service's `tmpfs:`, and the long form OpsCrew writes instead really is memory, can be
 * written by a companion that isn't root, counts toward its limit, and holds what the web server
 * makes of the stack's secrets. The Swarm is a container of its own, never this computer's Docker.
 * Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { randomBytes } from "node:crypto";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { PORTAINER_STACK_VARIABLES } from "../portainer-target/stack";
import { skipReason } from "../workflow/__fixtures__/sh";
import { type DindSwarm, dindSwarm, leaks, MINUTES, until } from "./__fixtures__/dind";
import { SWARM_NGINX_AUTH_DIR } from "./edge";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping Swarm's folders in memory: ${reason}`);

const [, repository = "", tag = "", digest = ""] =
  /^([^:]+):([^@]+)@(.+)$/.exec(IMAGES.valkey.ref) ?? [];
const PORT = 8080;
const HOST = "shop.example.com";

describe.skipIf(Boolean(reason))("folders in memory on a real Swarm", () => {
  let swarm: DindSwarm;
  const password = randomBytes(12).toString("hex");
  /** The stack's values: the visitors' login, whose hash the stack holds. */
  let values: Record<string, string>;
  beforeAll(async () => {
    swarm = await dindSwarm();
    swarm.buildApp();
    const hash = swarm.manager
      .run(
        `docker run --rm --interactive ${IMAGES.caddy.ref} caddy hash-password`,
        `${password}\n${password}\n`,
      )
      .split("\n")
      .pop();
    values = { [PORTAINER_STACK_VARIABLES.basicAuth]: `ops:${hash}` };
  }, 10 * MINUTES);
  afterAll(() => swarm?.remove());

  /** Runs `command` in the service's one container. */
  const inside = (service: string, command: string, input?: string) => {
    const id = swarm.containers(service)[0]?.id;
    return swarm.manager.run(`docker exec --interactive ${id} sh -c '${command}'`, input);
  };
  /** The mounts of the service's container under `folders`: their type and options. */
  const mounted = (service: string, ...folders: string[]) =>
    inside(service, "cat /proc/mounts")
      .split("\n")
      .map((line) => line.split(" "))
      .filter(([, target = ""]) => folders.includes(target))
      .map(([, target, type, options]) => ({ target, type, options }));

  it(
    "ignores a service's `tmpfs:` without a word",
    async () => {
      const said = swarm.manager.run(
        "docker stack deploy --detach=true -c - old 2>&1",
        [
          'version: "3.8"',
          "services:",
          "  box:",
          `    image: ${IMAGES.busybox.ref}`,
          '    command: ["sleep", "3600"]',
          '    tmpfs: ["/memory"]',
          "",
        ].join("\n"),
      );
      await swarm.up("old_box");
      expect(mounted("old_box", "/memory")).toEqual([]);
      console.log(`[memory folders] docker stack deploy on \`tmpfs:\` said: ${said}`);
      expect(said).not.toMatch(/tmpfs/i);
    },
    5 * MINUTES,
  );

  it(
    "gives a companion its folders in memory, writable without root, within its memory limit",
    async () => {
      const service = "opscrew-shop_cache";
      swarm.deploy(plan(), values);
      await swarm.up(service);
      const memory = (target: string, options: RegExp) => ({
        target,
        type: "tmpfs",
        options: expect.stringMatching(options),
      });
      expect(mounted(service, "/tmp", "/scratch", "/var/cache", "/dev/shm")).toEqual(
        expect.arrayContaining([
          memory("/tmp", /^rw/),
          memory("/scratch", /^rw/),
          memory("/var/cache", /^rw/),
          memory("/dev/shm", /size=65536k/),
        ]),
      );
      expect(inside(service, "id -u")).toBe("999");
      // A folder in memory has the owner and rights of the image's folder of that name; one the
      // image has not is root's. Docker does the same outside a Swarm.
      const writable = (folder: string) =>
        inside(service, `touch ${folder}/file 2>/dev/null && echo yes || echo no`);
      const rights = inside(service, 'stat -c "%n %a %u" /tmp /scratch /var/cache');
      console.log(`[memory folders] rights: ${rights.replaceAll("\n", ", ")}`);
      expect(["/tmp", "/scratch", "/var/cache"].map(writable)).toEqual(["yes", "no", "no"]);
      const alone = swarm.manager.run(
        `docker run --rm --user 999 --tmpfs /tmp --tmpfs /scratch --tmpfs /var/cache ${IMAGES.valkey.ref} sh -c 'stat -c "%n %a %u" /tmp /scratch /var/cache'`,
      );
      expect(alone.slice(alone.indexOf("/tmp"))).toBe(rights);
      const used = () => Number(inside(service, "cat /sys/fs/cgroup/memory.current"));
      const before = used();
      inside(service, "dd if=/dev/zero of=/tmp/file bs=1M count=48 2>/dev/null");
      const grown = (used() - before) / 1024 ** 2;
      console.log(`[memory folders] 48 MiB written count as ${Math.round(grown)} MiB of memory.`);
      expect(grown).toBeGreaterThan(40);
      // Nothing of it is on the node's disk: a new container starts empty.
      const id = swarm.containers(service)[0]?.id;
      swarm.manager.run(`docker rm --force ${id}`);
      await until("the next container", () => swarm.containers(service)[0]?.id !== undefined);
      expect(inside(service, "ls /tmp | grep -c file || true")).toBe("0");
    },
    10 * MINUTES,
  );

  function plan(edge?: "nginx" | "openlitespeed"): DeployPlan {
    const base = portainerTestPlan({ web: { mode: "proxy", port: PORT } });
    return DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true, ...(edge === undefined ? {} : { edge }) },
      deploy: { ...base.deploy, snapshots: false },
      security: { basicAuth: { username: "ops", realm: "Restricted" } },
      companions: [
        {
          name: "cache",
          image: { repository, tag, digest },
          memoryMb: 128,
          user: "999:1000",
          readOnlyRoot: true,
          shmSizeMb: 64,
          // One the image has for everyone, one it hasn't, and one that is root's there.
          tmpfs: ["/tmp", "/scratch", "/var/cache"],
          healthCheck: { command: ["valkey-cli", "ping"] },
        },
      ],
    });
  }

  it.each([
    ["caddy", undefined, ["/data", "/config", "/run/opscrew-auth"]],
    [
      "nginx",
      "nginx" as const,
      ["/tmp"],
      { owner: "101", file: `${SWARM_NGINX_AUTH_DIR}/basic-auth.htpasswd` },
    ],
    ["openlitespeed", "openlitespeed" as const, ["/run/opscrew-auth"]],
  ])(
    "keeps the login's file of %s in memory, and asks for the login",
    async (name, edge, folders, owned?: { owner: string; file: string }) => {
      const service = `opscrew-shop_${name}`;
      swarm.deploy(plan(edge), values);
      await swarm.up(service);
      await swarm.up("opscrew-shop_app");
      expect(
        mounted(service, ...folders)
          .map(({ target, type }) => `${target} ${type}`)
          .sort(),
      ).toEqual(folders.map((folder) => `${folder} tmpfs`).sort());
      const status = (path: string, login = "") =>
        swarm.manager
          .run(
            `wget -SqO /dev/null -T 5 --header 'Host: ${HOST}' ${login} http://127.0.0.1:${PORT}${path} 2>&1 | grep -o 'HTTP/1.1 [0-9]*' | tail -n 1 || true`,
          )
          .slice(-3);
      await until("the site", () => status("/api/health") === "200");
      expect(status("/")).toBe("401");
      const basic = Buffer.from(`ops:${password}`).toString("base64");
      expect(status("/", `--header 'Authorization: Basic ${basic}'`)).toBe("200");
      // The login's hash is nowhere else: not in a config, a log or a file of the container.
      const hash = values[PORTAINER_STACK_VARIABLES.basicAuth]?.slice("ops:".length) ?? "";
      expect(hash).toMatch(/^\$2/);
      expect(leaks(swarm, service, hash)).toEqual([]);
      if (owned === undefined) return;
      const folder = owned.file.slice(0, owned.file.lastIndexOf("/"));
      expect(inside(service, "id -u")).toBe(owned.owner);
      expect(inside(service, `stat -c "%a %u" ${folder} ${owned.file}`)).toBe(
        `700 ${owned.owner}\n600 ${owned.owner}`,
      );
    },
    10 * MINUTES,
  );
});
