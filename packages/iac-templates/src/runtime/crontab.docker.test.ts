/**
 * The `cron` service with a real Compose: it starts, and the image's user reads the crontab, on
 * OpsCrew's own servers (a file beside compose.yaml) and in a Portainer stack (an inline config,
 * which Compose refuses beside a read-only root), for images with and without a read-only root. The
 * clouds' servers have their test in `@opscrew/agents` (`src/design/cloud-processes.docker.test.ts`).
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`. A stand-in prints the crontab instead of supercronic.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { docker } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target/stack";
import { withBuild } from "../workflow/__fixtures__/plans";
import { skipReason } from "../workflow/__fixtures__/sh";
import { renderCompose, renderRuntimeFiles } from "./index";

const SKIP = skipReason();
const ID = randomBytes(4).toString("hex");
const IMAGE = `opscrew-crontab-test:${ID}`;
const JOB = { name: "report", schedule: "0 3 * * *", command: "node r.js $HOME", enabled: true };

type Compose = { services: Record<string, Record<string, unknown>>; configs?: object };

function planFor(base: DeployPlan, image: string): DeployPlan {
  const language = image === "elixir" ? "elixir" : "node";
  const version = language === "elixir" ? "1.18" : "24";
  const plan = withBuild(base, "generated-dockerfile", { language, version });
  const build = { ...plan.app.build, ...(image === "jsRuntime" ? { jsRuntime: "node" } : {}) };
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, build },
    processes: { workers: [], cron: [JOB] },
  });
}

const PLACES = {
  "a server": (image: string) => {
    const plan = planFor(testPlan(), image);
    const file = renderRuntimeFiles(plan).find(({ path }) => path.endsWith("/crontab"));
    return { compose: renderCompose(plan).content, crontab: file?.content };
  },
  "a Portainer stack": (image: string) => ({
    compose: renderPortainerStack(planFor(portainerTestPlan(), image), testContext()).content,
    crontab: undefined,
  }),
};

describe.skipIf(SKIP !== undefined)("cron with a real Compose", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "opscrew-crontab-"));
    writeFileSync(join(dir, "supercronic"), '#!/bin/sh\ncat "$1"\nexec sleep 600\n', {
      mode: 0o755,
    });
    writeFileSync(
      join(dir, "Dockerfile"),
      `FROM ${IMAGES.nodeAlpine.ref}\nCOPY --chmod=755 supercronic /usr/local/bin/supercronic\nUSER 10001:10001\n`,
    );
    docker(["build", "--quiet", "--tag", IMAGE, dir]);
  }, 600_000);
  afterAll(() => {
    if (dir === "") return;
    docker(["image", "rm", "--force", IMAGE]);
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(
    Object.keys(PLACES).flatMap((place) =>
      ["plain", "elixir", "jsRuntime"].map((image) => [place, image] as const),
    ),
  )(
    "starts and reads its crontab on %s, for the image %s",
    (place, image) => {
      const { compose, crontab } = PLACES[place as keyof typeof PLACES](image);
      const { services, configs = {} } = parse(compose) as Compose;
      const {
        networks: _n,
        env_file: _e,
        environment: _v,
        depends_on: _d,
        ...cron
      } = services.cron ?? {};
      const project = `opscrew-crontab-${ID}`;
      const file = join(dir, "compose.yaml");
      if (crontab !== undefined) writeFileSync(join(dir, "crontab"), crontab, { mode: 0o644 });
      writeFileSync(
        file,
        stringify({
          services: { cron: { ...cron, image: IMAGE, pull_policy: "never", restart: "no" } },
          ...("crontab" in configs ? { configs: { crontab: configs.crontab } } : {}),
        }),
      );
      try {
        docker(["compose", "-p", project, "-f", file, "up", "--detach"]);
        let logs = "";
        for (let tries = 0; tries < 20 && !logs.includes("r.js"); tries++) {
          docker(["run", "--rm", "--entrypoint", "sleep", IMAGE, "0.5"]);
          logs = docker(["compose", "-p", project, "-f", file, "logs", "--no-log-prefix", "cron"]);
        }
        expect(logs).toContain("node r.js $HOME");
      } finally {
        docker(["compose", "-p", project, "-f", file, "down", "--volumes"]);
      }
    },
    120_000,
  );
});
