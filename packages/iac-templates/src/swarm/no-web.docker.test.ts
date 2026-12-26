/**
 * An app without a web process on a real Docker Swarm (#619): with `kind: process` its image's own
 * `HEALTHCHECK` counts for nothing, as on a server; with `kind: command` a version that fails the
 * command is stopped, and the one before runs again by itself. The Swarm is one container of its
 * own, never this computer's Docker. Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { PORTAINER_IMAGE_PLACEHOLDER } from "../portainer-target";
import { skipReason } from "../workflow/__fixtures__/sh";
import { renderSwarmStack } from "./index";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping an app without a web process: ${reason}`);

const NAME = `opscrew-619-${randomBytes(4).toString("hex")}`;
const MINUTES = 60_000;

/** Runs `command` in the Swarm's container. */
const manager = (command: string, input = "") =>
  docker(["exec", "--interactive", NAME, "sh", "-c", command], { input });

function plan(name: string, healthCheck: DeployPlan["app"]["healthCheck"]): DeployPlan {
  const base = testPlan();
  const { port: _port, healthPath: _path, ...app } = base.app;
  return DeployPlanSchema.parse({
    ...base,
    app: { ...app, name, env: [], healthCheck },
    services: [],
    deploy: { ...base.deploy, strategy: "recreate", snapshots: false },
    dns: { provider: "none", proxied: false },
  });
}

/** Builds `image` in the Swarm's own Docker: it sleeps, with the Dockerfile `lines` on top. */
const build = (image: string, ...lines: string[]) =>
  manager(
    `docker build -q -t ${image} -`,
    [`FROM ${IMAGES.alpine.ref}`, ...lines, 'CMD ["sleep", "3600"]', ""].join("\n"),
  );

function deploy(app: DeployPlan, image: string): void {
  const { stack } = renderSwarmStack(app, testContext(), {
    configs: "file",
    dataNodeId: manager("docker info --format '{{.Swarm.NodeID}}'"),
    web: { mode: "none" },
  });
  manager(
    `docker stack deploy --detach=true --resolve-image never -c - opscrew-${app.app.name}`,
    stack.content.replaceAll(PORTAINER_IMAGE_PLACEHOLDER, image),
  );
}

/** The one running container of the app, as `<image>|<its health, if it has any>|<id>`. */
const running = (app: string) =>
  manager(
    `for c in $(docker ps -q --filter label=com.docker.swarm.service.name=opscrew-${app}_app); do docker inspect --format '{{.Config.Image}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.Id}}' $c; done`,
  );
const update = (app: string) =>
  manager(
    `docker service inspect --format '{{if .UpdateStatus}}{{.UpdateStatus.State}}{{end}}' opscrew-${app}_app`,
  );

async function until(what: string, app: string, ready: () => boolean): Promise<void> {
  for (let look = 0; look < 180; look += 1) {
    if (ready()) return;
    await sleep(2_000);
  }
  throw new Error(`Not in time: ${what}\n${manager(`docker service ps opscrew-${app}_app`)}`);
}

describe.skipIf(Boolean(reason))("an app without a web process on a real Swarm (#619)", () => {
  beforeAll(async () => {
    docker([
      ...["run", "--detach", "--name", NAME, "--privileged", "--memory", "2g"],
      ...["--env", "DOCKER_TLS_CERTDIR=", IMAGES.dockerDind.ref],
    ]);
    for (let look = 0; ; look += 1) {
      try {
        manager("docker info");
        break;
      } catch (error) {
        if (look > 60) throw error;
        await sleep(1_000);
      }
    }
    manager("docker swarm init --advertise-addr 127.0.0.1");
  }, 5 * MINUTES);
  afterAll(() => {
    docker(["rm", "--force", "--volumes", NAME]);
  });

  it(
    "with `process`, runs on whatever the image's own HEALTHCHECK says",
    async () => {
      build("bot:1", "HEALTHCHECK --interval=1s --retries=1 CMD false");
      deploy(plan("bot", { kind: "process" }), "bot:1");
      await until("the bot runs", "bot", () => running("bot").startsWith("bot:1||"));
      const first = running("bot");
      await sleep(15_000);
      expect(running("bot")).toBe(first);
    },
    10 * MINUTES,
  );

  it(
    "with `command`, goes back by itself from a version that fails it",
    async () => {
      const app = plan("job", {
        kind: "command",
        command: "test -f /ready",
        startPeriodSeconds: 0,
      });
      build("job:1", "RUN touch /ready");
      build("job:2");
      deploy(app, "job:1");
      await until("the first version is healthy", "job", () =>
        running("job").startsWith("job:1|healthy|"),
      );
      deploy(app, "job:2");
      await until("Swarm went back", "job", () => update("job") === "rollback_completed");
      expect(running("job")).toMatch(/^job:1\|healthy\|\S+$/);
    },
    15 * MINUTES,
  );
});
